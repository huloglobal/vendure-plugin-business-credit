import { adapterFor, DbAdapter } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventBus, Logger, TransactionalConnection } from '@vendure/core';

import { AccountsService, BusinessCreditEvent, ConfigService } from '../accounts';
import { SettlementsService, StatementsService } from '../settlements';
import { formatMinor } from '../money';
import { getPluginOptions, hasPremium, noteLocked } from '../runtime';
import { ensureBusinessCreditSchema, T } from '../schema';
import { MailerService } from './mailer.service';
import {
    daysSinceDue, isOverdue, isStatementDay, lastMonthPeriod, lateFeeForPeriod, parseSchedule, parseSentDays,
    pickReminder, reminderDaysDue, reminderKindForDay, StatementPeriod, toDate,
} from './schedule';
import { renderHtml, renderKind, sampleVars } from './templates';
import { DunningConfig, DunningReport, EmailKind, EmailVars, RenderedEmail, SendMailResult } from './types';

const loggerCtx = 'BusinessCredit';
const ACTOR = 'dunning';
const UNPAID = `('open','part_paid','overdue')`;

/** Storefront routes the emails link to (relative to the channel's storefront base URL). */
export const STOREFRONT_PATHS = {
    account: '/account/credit',
    invoice: (invoiceId: number | string) => `/account/credit/invoices/${invoiceId}`,
};

interface Contact {
    id: number;
    channelId: number;
    customerId: number;
    status: string;
    currencyCode: string;
    creditLimitMinor: number;
    tempLimitMinor: number | null;
    tempLimitExpiresAt: Date | null;
    termsDays: number;
    companyName: string | null;
    billingEmail: string | null;
    holdReason: string | null;
    firstName: string | null;
    lastName: string | null;
    emailAddress: string | null;
    /** billingEmail || the customer's email */
    email: string | null;
    name: string;
}

interface InvoiceRow {
    id: number;
    accountId: number;
    channelId: number;
    customerId: number;
    invoiceNumber: string;
    currencyCode: string;
    amountMinor: number;
    paidMinor: number;
    lateFeeMinor: number;
    status: string;
    issuedAt: Date | null;
    dueAt: Date;
    remindersSent: unknown;
    lastFeeAppliedAt: Date | null;
    orderCode: string | null;
    purchaseOrder: string | null;
    accountStatus: string;
    accountGraceDays: number;
}

/**
 * Reminders, late fees, auto-suspend, statement emails and the customer
 * transactional emails.
 *
 * ── How other modules trigger emails ──────────────────────────────────
 * Modules A and B never import this module (it would create an import
 * cycle through the payment handler). Instead they publish a
 * `BusinessCreditEvent` (`src/accounts/events.ts`: `type`, `channelId`,
 * `accountId`, `payload`) on Vendure's `EventBus`; `onModuleInit` here
 * subscribes and sends the matching email:
 *
 *   application.submitted | .created | .received → application_received (+ merchant notify)
 *   application.approved | application.rejected  → application_approved / _rejected
 *   invoice.issued                                → invoice_issued
 *   settlement.recorded                           → settlement_received
 *   account.suspended (manual, payload.auto≠true) → suspended
 *
 * The `notify*` methods are public so a host (or a test) can call them
 * directly with an id. Every email path returns `{ok, reason}` and never
 * throws.
 */
@Injectable()
export class DunningService implements OnModuleInit {
    private db: DbAdapter;
    private lastReport: DunningReport | null = null;

    constructor(
        private connection: TransactionalConnection,
        private eventBus: EventBus,
        private accounts: AccountsService,
        private config: ConfigService,
        private settlements: SettlementsService,
        private statements: StatementsService,
        private mailer: MailerService,
    ) {
        this.db = adapterFor(this.connection.rawConnection);
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e.message}`, loggerCtx);
        }
        try {
            this.eventBus.ofType(BusinessCreditEvent).subscribe((event: any) => {
                this.handleEvent(event).catch((e: any) =>
                    Logger.error(`business-credit email for ${event?.type} failed: ${e?.message}`, loggerCtx));
            });
        } catch (e: any) {
            Logger.error(`business-credit event subscription failed: ${e.message}`, loggerCtx);
        }
    }

    getLastReport(): DunningReport | null {
        return this.lastReport;
    }

    // ── Daily run ───────────────────────────────────────────────────────
    /**
     * The daily pass. Free tier: temporary limits expire, invoices are
     * marked overdue and credit balances are applied; reminders, fees,
     * suspensions and statement emails are counted under `skipped`.
     */
    async runDaily(now: Date = new Date()): Promise<DunningReport> {
        const started = Date.now();
        const premium = hasPremium();
        const report: DunningReport = {
            ranAt: now.toISOString(), durationMs: 0, premium, channels: 0,
            scanned: 0, markedOverdue: 0, remindersSent: 0, feesApplied: 0, suspended: 0,
            tempLimitsExpired: 0, statementsSent: 0, creditApplied: 0,
            errors: 0, errorDetails: [],
            skipped: { reminders: 0, fees: 0, suspensions: 0, statements: 0 },
        };
        const fail = (what: string, e: any) => {
            report.errors++;
            if (report.errorDetails.length < 50) report.errorDetails.push(`${what}: ${e?.message || e}`);
            Logger.error(`dunning ${what}: ${e?.message || e}`, loggerCtx);
        };

        // (1) temporary limit increases past their expiry
        try {
            report.tempLimitsExpired = countOf(await this.accounts.expireTemporaryLimits());
        } catch (e) { fail('expireTemporaryLimits', e); }

        let channelIds: number[] = [];
        try {
            const rows: any[] = await this.db.query(`SELECT DISTINCT channelId FROM ${T.account} ORDER BY channelId`);
            channelIds = (rows ?? []).map(r => Number(r.channelId)).filter(n => Number.isFinite(n));
        } catch (e) { fail('channels', e); }
        report.channels = channelIds.length;

        for (const channelId of channelIds) {
            let cfg: DunningConfig;
            let rawConfig: any;
            try {
                rawConfig = await this.config.getConfig(channelId);
                cfg = toDunningConfig(rawConfig, channelId);
            } catch (e) { fail(`config channel ${channelId}`, e); continue; }

            let invoices: InvoiceRow[] = [];
            try {
                invoices = await this.unpaidInvoices(channelId);
            } catch (e) { fail(`invoices channel ${channelId}`, e); continue; }
            report.scanned += invoices.length;
            const contacts = new Map<number, Contact | null>();
            const contactFor = async (accountId: number) => {
                if (!contacts.has(accountId)) contacts.set(accountId, await this.loadContact(accountId));
                return contacts.get(accountId) ?? null;
            };

            // (2) overdue marking (free)
            for (const inv of invoices) {
                if (inv.status !== 'open' && inv.status !== 'part_paid') continue;
                const grace = inv.accountGraceDays > 0 ? inv.accountGraceDays : cfg.graceDays;
                if (!isOverdue(inv.dueAt, grace, now)) continue;
                try {
                    await this.db.query(
                        `UPDATE ${T.invoice} SET status = 'overdue', updatedAt = NOW(3) WHERE id = ? AND status IN ('open','part_paid')`,
                        [inv.id],
                    );
                    inv.status = 'overdue';
                    report.markedOverdue++;
                    await this.accounts.logEvent(channelId, inv.accountId, 'invoice.overdue', {
                        invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, dueAt: inv.dueAt.toISOString(),
                        daysOverdue: daysSinceDue(inv.dueAt, now), graceDays: grace, balanceMinor: balanceOf(inv),
                    }, ACTOR);
                } catch (e) { fail(`mark overdue ${inv.invoiceNumber}`, e); }
            }

            // (3) reminders (premium `dunning`)
            if (cfg.reminderSchedule.length) {
                const candidates: Array<{ inv: InvoiceRow; day: number; catchUp: number[] }> = [];
                for (const inv of invoices) {
                    if (inv.accountStatus === 'closed') continue;
                    const due = reminderDaysDue(cfg.reminderSchedule, inv.dueAt, parseSentDays(inv.remindersSent), now, inv.issuedAt);
                    const pick = pickReminder(due);
                    if (pick.day === null) continue;
                    candidates.push({ inv, day: pick.day, catchUp: pick.catchUp });
                }
                if (!premium) {
                    if (candidates.length) noteLocked('dunning');
                    report.skipped.reminders += candidates.length;
                } else if (candidates.length && !this.mailer.isConfigured()) {
                    fail('reminders', new Error(`SMTP is not configured — ${candidates.length} reminder(s) not sent`));
                } else {
                    for (const c of candidates) {
                        try {
                            const contact = await contactFor(c.inv.accountId);
                            if (!contact?.email) { fail(`reminder ${c.inv.invoiceNumber}`, new Error('no email address on the account or customer')); continue; }
                            const kind = reminderKindForDay(c.day);
                            const vars = await this.invoiceVars(c.inv, contact, cfg, now);
                            const sent = await this.deliver(kind, contact.email, vars, cfg, contact.channelId, {
                                ctaUrl: vars.payUrl, ctaLabel: 'View & pay invoice',
                            });
                            if (!sent.ok) { fail(`reminder ${c.inv.invoiceNumber}`, new Error(sent.reason)); continue; }
                            const sentDays = [...new Set([...parseSentDays(c.inv.remindersSent), ...c.catchUp, c.day])].sort((a, b) => a - b);
                            await this.db.query(
                                `UPDATE ${T.invoice} SET remindersSent = ?, lastReminderAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`,
                                [JSON.stringify(sentDays), c.inv.id],
                            );
                            c.inv.remindersSent = sentDays;
                            report.remindersSent++;
                            await this.accounts.logEvent(channelId, c.inv.accountId, 'reminder.sent', {
                                invoiceId: c.inv.id, invoiceNumber: c.inv.invoiceNumber, kind, day: c.day, to: contact.email,
                                catchUp: c.catchUp, daysOverdue: daysSinceDue(c.inv.dueAt, now), balanceMinor: balanceOf(c.inv),
                            }, ACTOR);
                        } catch (e) { fail(`reminder ${c.inv.invoiceNumber}`, e); }
                    }
                }
            }

            // (4) late fees (premium `late_fees`)
            if (cfg.lateFeePercentMonthly && cfg.lateFeePercentMonthly > 0) {
                for (const inv of invoices) {
                    if (inv.status !== 'overdue') continue;
                    const fee = lateFeeForPeriod({
                        balanceMinor: balanceOf(inv), percentMonthly: cfg.lateFeePercentMonthly, dueAt: inv.dueAt,
                        lastFeeAppliedAt: inv.lastFeeAppliedAt, graceDays: cfg.lateFeeGraceDays, now,
                    });
                    if (!fee) continue;
                    if (!premium) { noteLocked('late_fees'); report.skipped.fees++; continue; }
                    try {
                        const note = `Late payment fee: ${cfg.lateFeePercentMonthly}% per month on ${formatMinor(balanceOf(inv), inv.currencyCode)} for ${fee.days} day(s) (${fee.from.toISOString().slice(0, 10)} → ${fee.to.toISOString().slice(0, 10)})`;
                        await this.settlements.addFee(inv.id, fee.feeMinor, note, ACTOR);
                        await this.db.query(
                            `UPDATE ${T.invoice} SET lastFeeAppliedAt = ?, updatedAt = NOW(3) WHERE id = ?`,
                            [toSqlDateTime(now), inv.id],
                        );
                        inv.lateFeeMinor += fee.feeMinor;
                        inv.lastFeeAppliedAt = now;
                        report.feesApplied++;
                    } catch (e) { fail(`late fee ${inv.invoiceNumber}`, e); }
                }
            }

            // (5) auto-suspend (premium `auto_suspend`)
            if (cfg.autoSuspendAfterDays && cfg.autoSuspendAfterDays > 0) {
                const worst = new Map<number, { days: number; inv: InvoiceRow }>();
                for (const inv of invoices) {
                    if (inv.status !== 'overdue' || inv.accountStatus !== 'active') continue;
                    const days = daysSinceDue(inv.dueAt, now);
                    if (days < cfg.autoSuspendAfterDays) continue;
                    const cur = worst.get(inv.accountId);
                    if (!cur || days > cur.days) worst.set(inv.accountId, { days, inv });
                }
                if (!premium) {
                    if (worst.size) noteLocked('auto_suspend');
                    report.skipped.suspensions += worst.size;
                } else {
                    for (const [accountId, w] of worst) {
                        const reason = `Auto-suspended: invoice ${w.inv.invoiceNumber} is ${w.days} days overdue (limit ${cfg.autoSuspendAfterDays})`;
                        try {
                            const r: any = await this.db.query(
                                `UPDATE ${T.account} SET status = 'suspended', holdReason = ?, suspendedAt = NOW(3), updatedAt = NOW(3)
                                 WHERE id = ? AND status = 'active'`,
                                [reason.slice(0, 255), accountId],
                            );
                            if (r && typeof r.affectedRows === 'number' && r.affectedRows === 0) continue;
                            for (const inv of invoices) if (inv.accountId === accountId) inv.accountStatus = 'suspended';
                            report.suspended++;
                            await this.accounts.logEvent(channelId, accountId, 'account.suspended', {
                                reason, auto: true, invoiceId: w.inv.id, invoiceNumber: w.inv.invoiceNumber, daysOverdue: w.days,
                            }, ACTOR);
                            contacts.delete(accountId);
                            const sent = await this.sendSuspendedEmail(accountId, reason, cfg);
                            if (!sent.ok && sent.reason !== 'no_recipient') fail(`suspended email account ${accountId}`, new Error(sent.reason));
                        } catch (e) { fail(`suspend account ${accountId}`, e); }
                    }
                }
            }

            // (7) statement emails (premium `statement_emails`) — on the statement day, for last month
            if (cfg.statementEmails && isStatementDay(cfg.statementDay, now)) {
                const period = lastMonthPeriod(now);
                let accountIds: number[] = [];
                try {
                    const rows: any[] = await this.db.query(
                        `SELECT id FROM ${T.account} WHERE channelId = ? AND status IN ('active','suspended') ORDER BY id`, [channelId],
                    );
                    accountIds = (rows ?? []).map(r => Number(r.id));
                } catch (e) { fail(`statement accounts channel ${channelId}`, e); }
                if (!premium) {
                    if (accountIds.length) noteLocked('statement_emails');
                    report.skipped.statements += accountIds.length;
                } else {
                    for (const accountId of accountIds) {
                        try {
                            if (await this.statementAlreadySent(accountId, period.label)) continue;
                            const r = await this.sendStatement(accountId, period, cfg, rawConfig);
                            if (r.ok) report.statementsSent++;
                            else if (r.reason !== 'empty_statement' && r.reason !== 'no_recipient') fail(`statement account ${accountId}`, new Error(r.reason));
                        } catch (e) { fail(`statement account ${accountId}`, e); }
                    }
                }
            }
        }

        // (6) unallocated credit → open invoices, oldest first (free)
        try {
            const rows: any[] = await this.db.query(
                `SELECT a.id FROM ${T.account} a
                 WHERE EXISTS (SELECT 1 FROM ${T.settlement} s WHERE s.accountId = a.id AND s.status = 'completed' AND s.unallocatedMinor > 0)
                   AND EXISTS (SELECT 1 FROM ${T.invoice} i WHERE i.accountId = a.id AND i.status IN ${UNPAID})
                 ORDER BY a.id`,
            );
            for (const r of rows ?? []) {
                const accountId = Number(r.id);
                try {
                    await this.settlements.applyCreditBalance(accountId, ACTOR);
                    report.creditApplied++;
                } catch (e) { fail(`apply credit account ${accountId}`, e); }
            }
        } catch (e) { fail('applyCreditBalance', e); }

        report.durationMs = Date.now() - started;
        this.lastReport = report;
        return report;
    }

    // ── Transactional emails (also reachable via BusinessCreditEvent) ───
    private async handleEvent(event: any): Promise<void> {
        const type = String(event?.type || '');
        const payload = parsePayload(event?.payload);
        const accountId = event?.accountId != null ? Number(event.accountId) : null;
        const channelId = event?.channelId != null ? Number(event.channelId) : null;
        switch (type) {
            case 'application.submitted':
            case 'application.created':
            case 'application.received': {
                const id = await this.resolveApplicationId(payload, accountId, channelId);
                if (id) await this.notifyApplicationReceived(id);
                return;
            }
            case 'application.approved':
            case 'application.rejected': {
                const id = await this.resolveApplicationId(payload, accountId, channelId);
                if (id) await this.notifyApplicationDecision(id);
                return;
            }
            case 'invoice.issued': {
                const id = idFrom(payload, ['invoiceId', 'id']) ?? (accountId ? await this.latestId(T.invoice, 'accountId', accountId) : null);
                if (id) await this.notifyInvoiceIssued(id);
                return;
            }
            case 'settlement.recorded': {
                const id = idFrom(payload, ['settlementId', 'id']) ?? (accountId ? await this.latestId(T.settlement, 'accountId', accountId) : null);
                if (id) await this.notifySettlementReceived(id);
                return;
            }
            case 'account.suspended': {
                // Auto-suspensions from runDaily email directly (payload.auto); a manual
                // admin suspension arrives here and gets the same notice.
                if (payload?.auto === true || !accountId) return;
                await this.sendSuspendedEmail(accountId, String(payload?.reason || ''));
                return;
            }
            default:
                return;
        }
    }

    /** Acknowledge the applicant and alert the merchant's notify address. */
    async notifyApplicationReceived(applicationId: number): Promise<SendMailResult> {
        const app = await this.loadApplication(applicationId);
        if (!app) return { ok: false, reason: 'application_not_found' };
        const cfg = await this.channelConfig(app.channelId);
        const vars = await this.baseVars(cfg, app.channelId, {
            customerName: app.contactName || app.companyName || 'there',
            creditLimit: formatMinor(app.requestedLimitMinor, app.currencyCode || cfg.currencyCode),
            termsDays: String(app.requestedTermsDays ?? ''),
        });
        const result = await this.deliver('application_received', app.email, vars, cfg, app.channelId, {});
        if (cfg.notifyEmail) {
            const lines = [
                'A new credit account application has been received.',
                '',
                `Company: ${app.companyName || '-'}`,
                `Contact: ${app.contactName || '-'} <${app.email}>`,
                `Phone: ${app.phone || '-'}`,
                `Requested limit: ${formatMinor(app.requestedLimitMinor, app.currencyCode || cfg.currencyCode)} on ${app.requestedTermsDays ?? '-'} day terms`,
                `Company number: ${app.companyNumber || '-'} · VAT: ${app.vatNumber || '-'}`,
            ];
            if (app.message) lines.push('', `Message:\n${app.message}`);
            lines.push('', 'Review it under Sales → Business credit → Applications.');
            const summary = lines.join('\n');
            await this.mailer.send({
                to: cfg.notifyEmail, subject: `New credit application: ${app.companyName || app.email}`,
                text: summary, html: renderHtml(summary, cfg), replyTo: app.email, fromName: cfg.businessName, channelId: app.channelId,
            });
        }
        return result;
    }

    /** Approved / rejected email, based on the application's current status. */
    async notifyApplicationDecision(applicationId: number): Promise<SendMailResult> {
        const app = await this.loadApplication(applicationId);
        if (!app) return { ok: false, reason: 'application_not_found' };
        if (app.status !== 'approved' && app.status !== 'rejected') return { ok: false, reason: `application_${app.status}` };
        const cfg = await this.channelConfig(app.channelId);
        const note = app.decisionNote ? String(app.decisionNote) : '';
        if (app.status === 'rejected') {
            const vars = await this.baseVars(cfg, app.channelId, { customerName: app.contactName || app.companyName || 'there', note });
            return this.deliver('application_rejected', app.email, vars, cfg, app.channelId, {});
        }
        const contact = app.accountId ? await this.loadContact(Number(app.accountId)) : null;
        const vars = contact
            ? await this.accountVars(contact, cfg, { note })
            : await this.baseVars(cfg, app.channelId, { customerName: app.contactName || app.companyName || 'there', note });
        if (contact) vars.termsDays = String(contact.termsDays);
        const to = contact?.email || app.email;
        return this.deliver('application_approved', to, vars, cfg, app.channelId, { ctaUrl: vars.statementUrl, ctaLabel: 'View your credit account' });
    }

    async notifyInvoiceIssued(invoiceId: number): Promise<SendMailResult> {
        const inv = await this.loadInvoice(invoiceId);
        if (!inv) return { ok: false, reason: 'invoice_not_found' };
        const contact = await this.loadContact(inv.accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(inv.channelId);
        const vars = await this.invoiceVars(inv, contact, cfg, new Date());
        return this.deliver('invoice_issued', contact.email, vars, cfg, inv.channelId, { ctaUrl: vars.payUrl, ctaLabel: 'View & pay invoice' });
    }

    /** "Payment received" for real settlements (not credit notes / write-offs). */
    async notifySettlementReceived(settlementId: number): Promise<SendMailResult> {
        const rows: any[] = await this.db.query(`SELECT * FROM ${T.settlement} WHERE id = ?`, [settlementId]);
        const s = rows?.[0];
        if (!s) return { ok: false, reason: 'settlement_not_found' };
        if (s.status !== 'completed') return { ok: false, reason: `settlement_${s.status}` };
        if (s.method === 'credit_note' || s.method === 'write_off') return { ok: false, reason: 'not_a_payment' };
        const contact = await this.loadContact(Number(s.accountId));
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(Number(s.channelId));
        const currency = s.currencyCode || contact.currencyCode || cfg.currencyCode;
        const allocations = parseAllocations(s.allocations);
        let allocationLines = '';
        if (allocations.length) {
            const ids = allocations.map(a => a.invoiceId);
            const invRows: any[] = await this.db.query(
                `SELECT id, invoiceNumber FROM ${T.invoice} WHERE id IN (${ids.map(() => '?').join(',')})`, ids,
            );
            const numbers = new Map((invRows ?? []).map(r => [Number(r.id), String(r.invoiceNumber)]));
            allocationLines = allocations
                .map(a => `Allocated to ${numbers.get(a.invoiceId) || `invoice #${a.invoiceId}`}: ${formatMinor(a.amountMinor, currency)}`)
                .join('\n');
        }
        const unallocated = Number(s.unallocatedMinor) || 0;
        if (unallocated > 0) allocationLines += `${allocationLines ? '\n' : ''}Held as credit on your account: ${formatMinor(unallocated, currency)}`;
        const vars = await this.accountVars(contact, cfg, {
            amount: formatMinor(Number(s.amountMinor) || 0, currency),
            reference: s.reference ? ` (ref ${s.reference})` : '',
            allocationLines,
        });
        return this.deliver('settlement_received', contact.email, vars, cfg, Number(s.channelId), { ctaUrl: vars.statementUrl, ctaLabel: 'View statement' });
    }

    /** Suspension notice (auto-suspend, or an admin's manual suspension). */
    async sendSuspendedEmail(accountId: number, reason: string, cfg?: DunningConfig): Promise<SendMailResult> {
        const contact = await this.loadContact(accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const config = cfg ?? await this.channelConfig(contact.channelId);
        const vars = await this.accountVars(contact, config, { reason: reason || contact.holdReason || 'Overdue invoices' });
        return this.deliver('suspended', contact.email, vars, config, contact.channelId, { ctaUrl: vars.statementUrl, ctaLabel: 'View & pay invoices' });
    }

    /** Email one account's statement for a period (premium `statement_emails`). */
    async sendStatement(accountId: number, period: StatementPeriod, cfg?: DunningConfig, rawConfig?: any): Promise<SendMailResult> {
        if (!hasPremium()) { noteLocked('statement_emails'); return { ok: false, reason: 'licence_required' }; }
        const contact = await this.loadContact(accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const config = cfg ?? await this.channelConfig(contact.channelId);
        const raw = rawConfig ?? await this.config.getConfig(contact.channelId);
        const statement: any = await this.statements.statement(accountId, { from: period.from, to: period.to });
        if (!statement) return { ok: false, reason: 'no_statement' };
        const lines = Array.isArray(statement.lines) ? statement.lines : [];
        const opening = Number(statement.openingBalanceMinor) || 0;
        const closing = Number(statement.closingBalanceMinor) || 0;
        if (!lines.length && opening === 0 && closing === 0) return { ok: false, reason: 'empty_statement' };
        const currency = statement.currencyCode || contact.currencyCode || config.currencyCode;
        const label = period.from.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
        const vars = await this.accountVars(contact, config, { amount: formatMinor(closing, currency), period: label });
        const { subject, text } = renderKind('statement', vars);
        let statementText = '';
        let statementHtml = '';
        try { statementText = String(this.statements.renderStatementText(statement, raw) ?? ''); } catch { /* text fallback below */ }
        try { statementHtml = String(this.statements.renderStatementHtml(statement, raw) ?? ''); } catch { /* html optional */ }
        const result = await this.mailer.send({
            to: contact.email, subject,
            text: statementText ? `${text}\n\n${statementText}` : text,
            html: renderHtml(text, config, { ctaUrl: vars.statementUrl, ctaLabel: 'View statement online', extraHtml: bodyFragment(statementHtml) }),
            replyTo: config.replyTo, fromName: config.businessName, channelId: contact.channelId,
        });
        if (result.ok) {
            await this.accounts.logEvent(contact.channelId, accountId, 'statement.sent', {
                period: period.label, to: contact.email, openingBalanceMinor: opening, closingBalanceMinor: closing, lines: lines.length,
            }, ACTOR);
        }
        return result;
    }

    // ── Preview / test (settings UI) ────────────────────────────────────
    async previewEmail(kind: EmailKind, channelId: number): Promise<RenderedEmail> {
        const cfg = await this.channelConfig(channelId);
        const base = await this.storefrontBase(channelId);
        const vars = sampleVars(cfg, base);
        const { subject, text } = renderKind(kind, vars);
        const cta = ctaFor(kind, vars);
        return { kind, subject, text, html: renderHtml(text, cfg, cta) };
    }

    async sendTest(kind: EmailKind, to: string, channelId: number): Promise<SendMailResult> {
        const cfg = await this.channelConfig(channelId);
        const preview = await this.previewEmail(kind, channelId);
        return this.mailer.send({
            to, subject: `[TEST] ${preview.subject}`, text: preview.text, html: preview.html,
            replyTo: cfg.replyTo, fromName: cfg.businessName, channelId,
        });
    }

    // ── Internals ───────────────────────────────────────────────────────
    private async deliver(
        kind: EmailKind, to: string | null | undefined, vars: EmailVars, cfg: DunningConfig, channelId: number,
        opts: { ctaUrl?: string | null; ctaLabel?: string | null },
    ): Promise<SendMailResult> {
        if (!to) return { ok: false, reason: 'no_recipient' };
        const { subject, text } = renderKind(kind, vars);
        return this.mailer.send({
            to, subject, text, html: renderHtml(text, cfg, opts),
            replyTo: cfg.replyTo, fromName: cfg.businessName, channelId,
        });
    }

    private async channelConfig(channelId: number): Promise<DunningConfig> {
        return toDunningConfig(await this.config.getConfig(channelId), channelId);
    }

    private async storefrontBase(channelId: number): Promise<string> {
        let base = '';
        try {
            base = String((await this.config.resolveStorefrontBaseUrl(channelId)) || '');
        } catch { /* fall through */ }
        if (!base) {
            const o = getPluginOptions();
            base = o.storefrontBaseUrl || o.publicBaseUrl || '';
        }
        return base.replace(/\/+$/, '');
    }

    private async baseVars(cfg: DunningConfig, channelId: number, extra: Partial<EmailVars>): Promise<EmailVars> {
        const base = await this.storefrontBase(channelId);
        return {
            customerName: 'there', businessName: cfg.businessName || 'our team', invoiceNumber: '', amount: '', dueDate: '',
            daysOverdue: '', payUrl: `${base}${STOREFRONT_PATHS.account}`, statementUrl: `${base}${STOREFRONT_PATHS.account}`,
            remittanceText: cfg.remittanceText || '', creditLimit: '', availableCredit: '',
            reason: '', period: '', termsDays: '', note: '', orderRef: '', purchaseOrderLine: '', reference: '', allocationLines: '',
            ...stripUndefined(extra),
        };
    }

    private async accountVars(contact: Contact, cfg: DunningConfig, extra: Partial<EmailVars> = {}): Promise<EmailVars> {
        const avail = await this.availability(contact);
        return this.baseVars(cfg, contact.channelId, {
            customerName: contact.name,
            creditLimit: formatMinor(avail.effectiveLimitMinor, contact.currencyCode || cfg.currencyCode),
            availableCredit: formatMinor(avail.availableMinor, contact.currencyCode || cfg.currencyCode),
            termsDays: String(contact.termsDays),
            ...extra,
        });
    }

    private async invoiceVars(inv: InvoiceRow, contact: Contact, cfg: DunningConfig, now: Date): Promise<EmailVars> {
        const base = await this.storefrontBase(inv.channelId);
        const currency = inv.currencyCode || contact.currencyCode || cfg.currencyCode;
        const days = daysSinceDue(inv.dueAt, now);
        return this.accountVars(contact, cfg, {
            invoiceNumber: inv.invoiceNumber,
            amount: formatMinor(balanceOf(inv), currency),
            dueDate: inv.dueAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }),
            daysOverdue: String(Math.max(0, days)),
            payUrl: `${base}${STOREFRONT_PATHS.invoice(inv.id)}`,
            orderRef: inv.orderCode ? ` ${inv.orderCode}` : '',
            purchaseOrderLine: inv.purchaseOrder ? `Purchase order: ${inv.purchaseOrder}` : '',
        });
    }

    /** Limit / exposure / credit snapshot straight from the tables (no Module A API needed). */
    private async availability(contact: Contact): Promise<{ effectiveLimitMinor: number; exposureMinor: number; creditBalanceMinor: number; availableMinor: number }> {
        const [exp]: any[] = await this.db.query(
            `SELECT COALESCE(SUM(amountMinor + lateFeeMinor - paidMinor), 0) AS n FROM ${T.invoice} WHERE accountId = ? AND status IN ${UNPAID}`,
            [contact.id],
        );
        const [cred]: any[] = await this.db.query(
            `SELECT COALESCE(SUM(unallocatedMinor), 0) AS n FROM ${T.settlement} WHERE accountId = ? AND status = 'completed'`,
            [contact.id],
        );
        const exposureMinor = Number(exp?.n) || 0;
        const creditBalanceMinor = Number(cred?.n) || 0;
        const tempActive = contact.tempLimitMinor != null && contact.tempLimitExpiresAt != null && contact.tempLimitExpiresAt.getTime() > Date.now();
        const effectiveLimitMinor = tempActive ? Number(contact.tempLimitMinor) : contact.creditLimitMinor;
        return { effectiveLimitMinor, exposureMinor, creditBalanceMinor, availableMinor: Math.max(0, effectiveLimitMinor - exposureMinor + creditBalanceMinor) };
    }

    private async loadContact(accountId: number): Promise<Contact | null> {
        const rows: any[] = await this.db.query(
            `SELECT a.id, a.channelId, a.customerId, a.status, a.currencyCode, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt,
                    a.termsDays, a.companyName, a.billingEmail, a.holdReason,
                    c.firstName, c.lastName, c.emailAddress
             FROM ${T.account} a
             LEFT JOIN customer c ON c.id = a.customerId
             WHERE a.id = ?`,
            [accountId],
        );
        const r = rows?.[0];
        if (!r) return null;
        const personName = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
        const email = (r.billingEmail && String(r.billingEmail).trim()) || (r.emailAddress ? String(r.emailAddress).trim() : null);
        return {
            id: Number(r.id), channelId: Number(r.channelId), customerId: Number(r.customerId), status: String(r.status),
            currencyCode: r.currencyCode || 'GBP', creditLimitMinor: Number(r.creditLimitMinor) || 0,
            tempLimitMinor: r.tempLimitMinor == null ? null : Number(r.tempLimitMinor), tempLimitExpiresAt: toDate(r.tempLimitExpiresAt),
            termsDays: Number(r.termsDays) || 0, companyName: r.companyName ?? null, billingEmail: r.billingEmail ?? null,
            holdReason: r.holdReason ?? null, firstName: r.firstName ?? null, lastName: r.lastName ?? null, emailAddress: r.emailAddress ?? null,
            email: email || null, name: personName || r.companyName || 'there',
        };
    }

    private async loadInvoice(invoiceId: number): Promise<InvoiceRow | null> {
        const rows = await this.invoiceRows(`i.id = ?`, [invoiceId]);
        return rows[0] ?? null;
    }

    private async unpaidInvoices(channelId: number): Promise<InvoiceRow[]> {
        return this.invoiceRows(`i.channelId = ? AND i.status IN ${UNPAID}`, [channelId]);
    }

    private async invoiceRows(where: string, params: any[]): Promise<InvoiceRow[]> {
        const rows: any[] = await this.db.query(
            `SELECT i.id, i.accountId, i.channelId, i.customerId, i.invoiceNumber, i.currencyCode, i.amountMinor, i.paidMinor, i.lateFeeMinor,
                    i.status, i.issuedAt, i.dueAt, i.remindersSent, i.lastFeeAppliedAt, i.orderCode, i.purchaseOrder,
                    a.status AS accountStatus, a.graceDays AS accountGraceDays
             FROM ${T.invoice} i
             JOIN ${T.account} a ON a.id = i.accountId
             WHERE ${where}
             ORDER BY i.dueAt ASC, i.id ASC`,
            params,
        );
        const out: InvoiceRow[] = [];
        for (const r of rows ?? []) {
            const dueAt = toDate(r.dueAt);
            if (!dueAt) continue;
            out.push({
                id: Number(r.id), accountId: Number(r.accountId), channelId: Number(r.channelId), customerId: Number(r.customerId),
                invoiceNumber: String(r.invoiceNumber), currencyCode: r.currencyCode || 'GBP',
                amountMinor: Number(r.amountMinor) || 0, paidMinor: Number(r.paidMinor) || 0, lateFeeMinor: Number(r.lateFeeMinor) || 0,
                status: String(r.status), issuedAt: toDate(r.issuedAt), dueAt, remindersSent: r.remindersSent,
                lastFeeAppliedAt: toDate(r.lastFeeAppliedAt), orderCode: r.orderCode ?? null, purchaseOrder: r.purchaseOrder ?? null,
                accountStatus: String(r.accountStatus), accountGraceDays: Number(r.accountGraceDays) || 0,
            });
        }
        return out;
    }

    private async loadApplication(id: number): Promise<any | null> {
        const rows: any[] = await this.db.query(`SELECT * FROM ${T.application} WHERE id = ?`, [id]);
        const r = rows?.[0];
        if (!r) return null;
        return { ...r, id: Number(r.id), channelId: Number(r.channelId), requestedLimitMinor: Number(r.requestedLimitMinor) || 0 };
    }

    private async resolveApplicationId(payload: any, accountId: number | null, channelId: number | null): Promise<number | null> {
        const direct = idFrom(payload, ['applicationId', 'id']);
        if (direct) return direct;
        if (accountId) {
            const id = await this.latestId(T.application, 'accountId', accountId);
            if (id) return id;
        }
        const email = payload?.email ? String(payload.email) : null;
        if (email) {
            const rows: any[] = await this.db.query(
                `SELECT id FROM ${T.application} WHERE email = ?${channelId ? ' AND channelId = ?' : ''} ORDER BY id DESC LIMIT 1`,
                channelId ? [email, channelId] : [email],
            );
            if (rows?.[0]?.id) return Number(rows[0].id);
        }
        return null;
    }

    private async latestId(table: string, column: string, value: number): Promise<number | null> {
        const rows: any[] = await this.db.query(`SELECT id FROM ${table} WHERE ${column} = ? ORDER BY id DESC LIMIT 1`, [value]);
        return rows?.[0]?.id ? Number(rows[0].id) : null;
    }

    private async statementAlreadySent(accountId: number, periodLabel: string): Promise<boolean> {
        const rows: any[] = await this.db.query(
            `SELECT id FROM ${T.event} WHERE accountId = ? AND type = 'statement.sent' AND payload LIKE ? LIMIT 1`,
            [accountId, `%"period":"${periodLabel}"%`],
        );
        return !!rows?.length;
    }
}

// ── helpers ─────────────────────────────────────────────────────────────
export function toDunningConfig(raw: any, channelId: number): DunningConfig {
    const num = (v: unknown): number | null => {
        if (v === null || v === undefined || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    };
    const str = (v: unknown): string | null => (v === null || v === undefined || String(v).trim() === '' ? null : String(v));
    const bool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';
    return {
        channelId,
        currencyCode: str(raw?.currencyCode) || 'GBP',
        graceDays: Math.max(0, Math.trunc(num(raw?.graceDays) ?? 0)),
        reminderSchedule: parseSchedule(raw?.reminderSchedule),
        lateFeePercentMonthly: num(raw?.lateFeePercentMonthly),
        lateFeeGraceDays: Math.max(0, Math.trunc(num(raw?.lateFeeGraceDays) ?? 0)),
        autoSuspendAfterDays: num(raw?.autoSuspendAfterDays),
        statementDay: Math.trunc(num(raw?.statementDay) ?? 1),
        statementEmails: bool(raw?.statementEmails),
        businessName: str(raw?.businessName),
        notifyEmail: str(raw?.notifyEmail),
        replyTo: str(raw?.replyTo),
        emailFooter: str(raw?.emailFooter),
        remittanceText: str(raw?.remittanceText),
        storefrontBaseUrl: str(raw?.storefrontBaseUrl),
    };
}

function balanceOf(inv: { amountMinor: number; lateFeeMinor: number; paidMinor: number }): number {
    return Math.max(0, inv.amountMinor + inv.lateFeeMinor - inv.paidMinor);
}

function countOf(result: unknown): number {
    if (typeof result === 'number') return result;
    if (Array.isArray(result)) return result.length;
    if (result && typeof result === 'object') {
        const r: any = result;
        for (const k of ['expired', 'count', 'affected', 'affectedRows', 'n']) if (typeof r[k] === 'number') return r[k];
    }
    return 0;
}

function parsePayload(p: unknown): any {
    if (p === null || p === undefined) return {};
    if (typeof p === 'string') {
        try { return JSON.parse(p); } catch { return {}; }
    }
    return p;
}

function idFrom(payload: any, keys: string[]): number | null {
    for (const k of keys) {
        const v = payload?.[k];
        if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) return Number(v);
    }
    return null;
}

function parseAllocations(value: unknown): Array<{ invoiceId: number; amountMinor: number }> {
    let raw: unknown = value;
    if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch { return []; }
    }
    if (!Array.isArray(raw)) return [];
    return raw
        .map((a: any) => ({ invoiceId: Number(a?.invoiceId), amountMinor: Number(a?.amountMinor) || 0 }))
        .filter(a => Number.isFinite(a.invoiceId) && a.invoiceId > 0);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
    const out: any = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
    return out;
}

/** The inner markup of a full HTML document (or the string as-is). */
function bodyFragment(html: string): string {
    if (!html) return '';
    const m = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    return m ? m[1] : html.replace(/<!doctype[^>]*>/i, '').replace(/<\/?html[^>]*>/gi, '').replace(/<head[\s\S]*?<\/head>/i, '');
}

function ctaFor(kind: EmailKind, vars: EmailVars): { ctaUrl?: string; ctaLabel?: string } {
    switch (kind) {
        case 'reminder_before':
        case 'reminder_due':
        case 'reminder_overdue':
        case 'invoice_issued':
            return { ctaUrl: vars.payUrl, ctaLabel: 'View & pay invoice' };
        case 'suspended':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View & pay invoices' };
        case 'statement':
        case 'settlement_received':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View statement' };
        case 'application_approved':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View your credit account' };
        default:
            return {};
    }
}

/** `YYYY-MM-DD HH:MM:SS` in UTC — accepted by MariaDB DATETIME and Postgres TIMESTAMP. */
function toSqlDateTime(d: Date): string {
    return d.toISOString().slice(0, 19).replace('T', ' ');
}
