// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Logger, ProcessContext, TransactionalConnection } from '@vendure/core';
import {
    adapterFor, composeDigest, describeLicence, DigestMail, DigestStat, DigestTip, formatStat, licenceLifecycleNotice, LicenceStore,
    PluginPrefs, PurchaseClaimClient, WeeklyDigest, WeeklyDigestSettings,
} from '@huloglobal/vendure-licence-sdk';

import { ConfigService } from './accounts/config.service';
import { MailerService } from './dunning/mailer.service';
import { effectiveTier, getPluginOptions, getRuntime, hasPremium, premiumFeatureLabels, SHORT_ID } from './runtime';
import { ensureBusinessCreditSchema, T } from './schema';
import { toSqlDateTime } from './settlements/settlements.service';
import { findMethodsByHandler } from './stripe-key';

export const PLUGIN_ID = SHORT_ID;
const PLUGIN_NAME = 'Business Credit';
const loggerCtx = 'BusinessCredit';
const DAY_MS = 86_400_000;

/** The 30-day usage figures (numbers only, no personal data) — the same
 *  keys go to the licence server with the heartbeat / evaluation ping. */
export type UsageStats = {
    applicationsReceived: number;
    accountsApproved: number;
    invoicesIssued: number;
    invoicedPence: number;
    collectedPence: number;
    remindersSent: number;
    overdueRecoveredPence: number;
    pointsIssued: number;
};

export const STAT_LABELS: Record<keyof UsageStats, { label: string; format: 'count' | 'pence' }> = {
    applicationsReceived: { label: 'credit applications received', format: 'count' },
    accountsApproved: { label: 'credit accounts approved', format: 'count' },
    invoicesIssued: { label: 'invoices issued on account', format: 'count' },
    invoicedPence: { label: 'invoiced on account', format: 'pence' },
    collectedPence: { label: 'collected from credit customers', format: 'pence' },
    remindersSent: { label: 'payment reminders sent', format: 'count' },
    overdueRecoveredPence: { label: 'recovered on overdue invoices', format: 'pence' },
    pointsIssued: { label: 'reward points issued', format: 'count' },
};

export interface SetupItem {
    key: string;
    label: string;
    done: boolean;
    hint: string;
    tab?: string;
    url?: string;
}

/**
 * Plugin-level service: licence persistence, buy-from-admin auto-install,
 * and (0.4.0) the merchant engagement pieces — usage stats for the
 * heartbeat and evaluation pings, the set-up checklist, the weekly report
 * and the dashboard widget figures. The feature modules never touch this.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class BusinessCreditService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
    constructor(
        private connection: TransactionalConnection,
        private config: ConfigService,
        private mailer: MailerService,
        private processContext: ProcessContext,
    ) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    private licenceStore = new LicenceStore((sql, params, opts) => this.db.query(sql, params, opts));

    /** Shared `hulo_plugin_prefs` rows for this plugin (digest settings, trial lead email). */
    readonly prefs = new PluginPrefs((sql, params, opts) => this.db.query(sql, params, opts), PLUGIN_ID);

    private purchaseClaim: PurchaseClaimClient | null = null;

    private digest: WeeklyDigest | null = null;
    private digestTimer: NodeJS.Timeout | null = null;
    private digestKick: NodeJS.Timeout | null = null;

    async onModuleInit() {
        try { await ensureBusinessCreditSchema(this.db); } catch { /* the dunning service logs schema failures */ }
        await this.prefs.ensureTable();
    }

    onApplicationBootstrap() {
        const o = getPluginOptions();
        if (o.crons?.enabled === true || this.processContext.isWorker) this.startDigestSchedule();
    }

    onModuleDestroy() {
        if (this.digestTimer) clearInterval(this.digestTimer);
        if (this.digestKick) clearTimeout(this.digestKick);
        this.digestTimer = null;
        this.digestKick = null;
        this.digest?.stop();
    }

    /**
     * The weekly report is premium (0.5.0): this process's own hourly
     * scheduler calls the SDK digest's `tick()` only while a licence or the
     * evaluation is active, so a lapsed licence stops the e-mail on the next
     * tick and a renewed one resumes it (the settings and send history are
     * kept). The SDK's built-in timer is not used.
     */
    private startDigestSchedule(): void {
        if (this.digestTimer) return;
        const tick = () => { void this.gatedDigestTick(); };
        this.digestKick = setTimeout(tick, 90_000);
        if (typeof this.digestKick.unref === 'function') this.digestKick.unref();
        this.digestTimer = setInterval(tick, 60 * 60_000);
        if (typeof this.digestTimer.unref === 'function') this.digestTimer.unref();
    }

    /** One scheduler pass: sends the weekly report when it is due AND premium is active. Returns whether it sent. */
    async gatedDigestTick(now: Date = new Date()): Promise<boolean> {
        if (!hasPremium()) return false;
        try { return await this.weeklyDigest().tick(now); }
        catch (e: any) { Logger.warn(`weekly report tick failed: ${e?.message || e}`, loggerCtx); return false; }
    }

    /** Hooks are supplied by the controller so this file never imports the plugin class. */
    initPurchaseClaim(hooks: { packageName: string; instanceId: () => string | null; onLicence: (key: string) => Promise<boolean> }): PurchaseClaimClient {
        if (!this.purchaseClaim) {
            this.purchaseClaim = new PurchaseClaimClient({ ...hooks, query: (sql, params, opts) => this.db.query(sql, params, opts) });
        }
        return this.purchaseClaim;
    }

    async loadStoredLicenceKey(): Promise<string | null> {
        await this.licenceStore.ensureTable();
        return this.licenceStore.load(PLUGIN_ID);
    }

    async saveStoredLicenceKey(key: string): Promise<void> {
        await this.licenceStore.ensureTable();
        await this.licenceStore.save(PLUGIN_ID, key);
    }

    async clearStoredLicenceKey(): Promise<void> {
        await this.licenceStore.clear(PLUGIN_ID);
    }

    // ── Usage stats ─────────────────────────────────────────────────────

    /** Last 30 days, numbers only — the heartbeat / evaluation stats provider. */
    async evalStats(): Promise<Record<string, number>> {
        const now = new Date();
        return this.statsBetween(new Date(now.getTime() - 30 * DAY_MS), now);
    }

    /** Figures for `[from, to)`. Every query is independent and fail-soft (a
     *  missing table or a dialect slip reads as 0, never as an error). */
    async statsBetween(from: Date, to: Date): Promise<UsageStats> {
        const f = toSqlDateTime(from);
        const t = toSqlDateTime(to);
        const one = async (sql: string, params: unknown[]): Promise<number> => {
            try {
                const rows: any[] = await this.db.query(sql, params);
                const n = Number(rows?.[0]?.n ?? 0);
                return Number.isFinite(n) ? Math.round(n) : 0;
            } catch (e: any) {
                Logger.debug(`usage stat failed: ${e?.message || e}`, loggerCtx);
                return 0;
            }
        };
        const [applicationsReceived, accountsApproved, invoicesIssued, invoicedPence, collectedPence, remindersSent, overdueRecoveredPence, pointsIssued] =
            await Promise.all([
                one(`SELECT COUNT(*) AS n FROM ${T.application} WHERE createdAt >= ? AND createdAt < ?`, [f, t]),
                one(`SELECT COUNT(*) AS n FROM ${T.account} WHERE approvedAt IS NOT NULL AND approvedAt >= ? AND approvedAt < ?`, [f, t]),
                one(`SELECT COUNT(*) AS n FROM ${T.invoice} WHERE status <> 'void' AND issuedAt >= ? AND issuedAt < ?`, [f, t]),
                one(`SELECT COALESCE(SUM(amountMinor), 0) AS n FROM ${T.invoice} WHERE status <> 'void' AND issuedAt >= ? AND issuedAt < ?`, [f, t]),
                one(`SELECT COALESCE(SUM(amountMinor), 0) AS n FROM ${T.settlement}
                     WHERE status = 'completed' AND method NOT IN ('credit_note', 'write_off') AND receivedAt >= ? AND receivedAt < ?`, [f, t]),
                one(`SELECT COALESCE(SUM(remindersSent), 0) AS n FROM ${T.dunningRun} WHERE ranAt >= ? AND ranAt < ?`, [f, t]),
                // Money that landed on an invoice after its due date: payment ledger
                // rows (always negative) against invoices whose dueAt had passed when
                // the settlement was received (the ledger row's time when there is no settlement).
                one(`SELECT COALESCE(SUM(-l.amountMinor), 0) AS n
                     FROM ${T.ledger} l
                     JOIN ${T.invoice} i ON i.id = l.invoiceId
                     LEFT JOIN ${T.settlement} s ON s.id = l.settlementId
                     WHERE l.kind = 'payment' AND l.amountMinor < 0 AND l.createdAt >= ? AND l.createdAt < ?
                       AND COALESCE(s.receivedAt, l.createdAt) > i.dueAt`, [f, t]),
                one(`SELECT COALESCE(SUM(points), 0) AS n FROM ${T.loyaltyTx}
                     WHERE kind IN ('earn', 'bonus') AND status = 'final' AND points > 0 AND createdAt >= ? AND createdAt < ?`, [f, t]),
            ]);
        return { applicationsReceived, accountsApproved, invoicesIssued, invoicedPence, collectedPence, remindersSent, overdueRecoveredPence, pointsIssued };
    }

    /** `DigestStat` rows for a period, optionally with the previous period's values. */
    static digestStats(current: UsageStats, previous?: UsageStats | null): DigestStat[] {
        return (Object.keys(STAT_LABELS) as Array<keyof UsageStats>).map(key => ({
            key,
            label: STAT_LABELS[key].label,
            format: STAT_LABELS[key].format,
            value: current[key] || 0,
            previous: previous ? previous[key] || 0 : null,
        }));
    }

    /** Top `n` non-zero 30-day figures, formatted for the licence banner. */
    static headline(stats: UsageStats, n = 3): Array<{ key: string; label: string; value: string }> {
        return BusinessCreditService.digestStats(stats)
            .filter(s => s.value > 0)
            .slice(0, n)
            .map(s => ({ key: s.key, label: s.label, value: formatStat(s) }));
    }

    // ── Set-up checklist ────────────────────────────────────────────────

    async setup(): Promise<{ items: SetupItem[]; complete: boolean }> {
        const o = getPluginOptions();
        const q = async (sql: string, params: unknown[] = []): Promise<number | null> => {
            try {
                const rows: any[] = await this.db.query(sql, params);
                return Number(rows?.[0]?.n ?? 0);
            } catch { return null; }
        };
        const webhookRoute = `${(o.publicBaseUrl || '').replace(/\/$/, '')}/business-credit/stripe-webhook`;
        const envWebhook = Object.keys(process.env).some(k => k.startsWith('BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_') && !!process.env[k]);

        let paymentMethod: boolean | null = null;
        try {
            const methods = await findMethodsByHandler(this.connection, 'business-credit');
            paymentMethod = methods.some(m => m.enabled);
        } catch { paymentMethod = null; }
        const [notify, terms, approved, invited] = await Promise.all([
            q(`SELECT COUNT(*) AS n FROM ${T.config} WHERE notifyEmail IS NOT NULL AND notifyEmail <> ''`),
            q(`SELECT COUNT(*) AS n FROM ${T.config} WHERE updatedAt > createdAt OR defaultLimitMinor > 0 OR autoApproveEnabled = 1`),
            q(`SELECT COUNT(*) AS n FROM ${T.account} WHERE approvedAt IS NOT NULL OR status = 'active'`),
            q(`SELECT COUNT(*) AS n FROM ${T.invitation}`),
        ]);

        const items: SetupItem[] = [];
        if (paymentMethod !== null) {
            items.push({
                key: 'payment-method', done: paymentMethod,
                label: 'Pay-on-Account payment method enabled',
                hint: 'Settings → Payment methods: add a method with the business-credit handler and the business-credit-eligibility checker on each channel that trades on account.',
                url: '/settings/payment-methods',
            });
        }
        items.push({
            key: 'credit-terms', done: (terms ?? 0) > 0,
            label: 'Credit terms and approval rules saved',
            hint: 'Set the default terms, credit limit, grace days and (with a licence) the auto-approval rules in Settings → Channel configuration.',
            tab: 'settings',
        });
        items.push({
            key: 'notify-email', done: (notify ?? 0) > 0,
            label: 'Notification email set for the channel',
            hint: 'Settings → Channel configuration → Emails: the address that receives new applications, plan requests and review reminders.',
            tab: 'settings',
        });
        items.push({
            key: 'smtp', done: this.mailer.isConfigured(),
            label: 'SMTP configured',
            hint: 'Set the plugin\'s smtp option or the SMTP_SERVER / SMTP_PORT / SMTP_USER / SMTP_PASSWORD / SMTP_FROM environment variables so reminders, statements, decisions and the weekly report can go out.',
            tab: 'settings',
        });
        items.push({
            key: 'stripe-webhook', done: !!(o.stripeWebhookSecret || '').trim() || envWebhook,
            label: 'Stripe webhook secret configured',
            hint: `Point a Stripe webhook for checkout.session.completed at ${webhookRoute} and set its signing secret as the stripeWebhookSecret option (or BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>) so card pay links and top-ups settle automatically.`,
            tab: 'settings',
        });
        items.push({
            key: 'first-account', done: (approved ?? 0) > 0 || (invited ?? 0) > 0,
            label: 'First credit account approved or invited',
            hint: 'Approve a pending application, open an account for an existing customer from Accounts, or invite a business from Invitations.',
            tab: 'accounts',
        });
        return { items, complete: items.every(i => i.done) };
    }

    // ── Weekly report ───────────────────────────────────────────────────

    weeklyDigest(): WeeklyDigest {
        if (this.digest) return this.digest;
        this.digest = new WeeklyDigest({
            pluginId: PLUGIN_ID,
            pluginName: PLUGIN_NAME,
            prefs: this.prefs,
            collect: (from, to) => this.collectDigest(from, to),
            send: (to, mail) => this.sendDigest(to, mail),
            defaultRecipient: () => this.defaultRecipient(),
        });
        return this.digest;
    }

    async digestSettings(): Promise<WeeklyDigestSettings> {
        return this.weeklyDigest().settings();
    }

    /** This week's report as the Monday email would render it (admin "Preview"). */
    async previewDigest(now: Date = new Date()): Promise<DigestMail> {
        const start = new Date(now.getTime() - 7 * DAY_MS);
        const partial = await this.collectDigest(start, now);
        return composeDigest({ ...partial, pluginName: PLUGIN_NAME, shortId: PLUGIN_ID, periodStart: start, periodEnd: now });
    }

    private async collectDigest(from: Date, to: Date) {
        const [current, previous, setup] = await Promise.all([
            this.statsBetween(from, to),
            this.statsBetween(new Date(from.getTime() - (to.getTime() - from.getTime())), from),
            this.setup(),
        ]);
        const status = getRuntime().getLicenceStatus();
        const evalState = getRuntime().getEvalState();
        const adminUrl = this.adminUrl();
        const tips: DigestTip[] = setup.items.filter(i => !i.done).slice(0, 3).map(i => ({
            title: i.label,
            body: i.hint,
            url: i.url && adminUrl ? adminUrl.replace(/\/extensions\/business-credit$/, i.url) : adminUrl || undefined,
        }));
        return {
            stats: BusinessCreditService.digestStats(current, previous),
            tips,
            tier: effectiveTier(),
            licence: describeLicence(status),
            evalState,
            adminUrl,
            premiumFeatures: premiumFeatureLabels(5),
            settingsHint: `Change the recipient or stop this weekly report in Admin → ${PLUGIN_NAME} → Settings → Weekly report.`,
        };
    }

    private async sendDigest(to: string, mail: DigestMail): Promise<void> {
        const r = await this.mailer.send({ to, subject: mail.subject, text: mail.text, html: mail.html, fromName: 'HULO Business Credit' });
        if (!r.ok) throw new Error(r.reason || 'send-failed');
    }

    /** The merchant's own notify address first, then the licence holder, then the trial lead. */
    private async defaultRecipient(): Promise<string | null> {
        try {
            const rows: any[] = await this.db.query(
                `SELECT notifyEmail FROM ${T.config} WHERE notifyEmail IS NOT NULL AND notifyEmail <> '' ORDER BY channelId LIMIT 1`);
            const e = String(rows?.[0]?.notifyEmail || '').trim();
            if (e) return e;
        } catch { /* fall through */ }
        const customer = describeLicence(getRuntime().getLicenceStatus())?.customer;
        if (customer) return customer;
        return (await this.prefs.get('eval.leadEmail')) || null;
    }

    adminUrl(): string | null {
        const base = (getPluginOptions().publicBaseUrl || '').replace(/\/$/, '');
        return base ? `${base}/admin/extensions/business-credit` : null;
    }

    // ── Licence banner / dashboard widget ───────────────────────────────

    /** The lifecycle sentence for the banner and the widget (null when nothing needs saying). */
    notice() {
        return licenceLifecycleNotice(describeLicence(getRuntime().getLicenceStatus()), getRuntime().getEvalState(), PLUGIN_ID);
    }

    async widget(): Promise<{ tier: string; notice: { kind: string; message: string; daysLeft: number } | null; stats: Array<{ label: string; value: string }>; route: string }> {
        const now = new Date();
        const week = await this.statsBetween(new Date(now.getTime() - 7 * DAY_MS), now);
        const pick = (key: keyof UsageStats, label: string) => ({
            label,
            value: formatStat({ key, label, value: week[key] || 0, format: STAT_LABELS[key].format }),
        });
        const n = this.notice();
        return {
            tier: effectiveTier(),
            notice: n ? { kind: n.kind, message: n.message, daysLeft: n.daysLeft } : null,
            stats: [pick('collectedPence', 'Collected (7d)'), pick('invoicedPence', 'Invoiced (7d)'), pick('remindersSent', 'Reminders sent (7d)')],
            route: '/extensions/business-credit',
        };
    }
}
