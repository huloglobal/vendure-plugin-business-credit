// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor, DbAdapter } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventBus, Logger, TransactionalConnection } from '@vendure/core';

import { AccountsService, BusinessCreditError, BusinessCreditEvent, ConfigService } from '../accounts';
import { InvoiceLine, isNoLimit, parseInvoiceLines } from '../accounts/credit-math';
import { buildSetPasswordUrl } from '../accounts/rules';
import {
    Instalment, PlanRow, SettlementsService, StatementsService, describeSchedule, instalmentDaysOverdue, markOverdueInstalments, nextUnpaidInstalment,
} from '../settlements';
import { formatMinor } from '../money';
import { getPluginOptions, hasPremium, noteLocked } from '../runtime';
import { ensureBusinessCreditSchema, T } from '../schema';
import { MailerService } from './mailer.service';
import {
    daysSinceDue, isOverdue, isStatementDay, lastMonthPeriod, lateFeeForPeriod, parseSchedule, parseSentDays,
    pickReminder, reminderDaysDue, reminderKindForDay, StatementPeriod, toDate,
} from './schedule';
import { emailBranding } from './email-layout';
import { MERCHANT_KINDS, renderHeading, renderHtml, renderKind, sampleVars } from './templates';
import { DunningConfig, DunningReport, EmailKind, EmailVars, RenderedEmail, SendMailResult } from './types';

const loggerCtx = 'BusinessCredit';
const ACTOR = 'dunning';
/** Statement emails in flight at once on the statement day (the SMTP pool holds 3 connections). */
const STATEMENT_BATCH = 5;
const UNPAID = `('open','part_paid','overdue')`;

/** Storefront routes the emails link to (relative to the channel's storefront base URL). */
export const STOREFRONT_PATHS = {
    account: '/account/credit',
    invoice: (invoiceId: number | string) => `/account/credit/invoices/${invoiceId}`,
    acceptInvitation: (token: string) => `/account/credit/accept?token=${encodeURIComponent(token)}`,
    loyalty: '/account/rewards',
};

/** Lines of an admin-raised invoice as plain text for the e-mail ('' for order invoices). */
export function formatInvoiceLines(lines: InvoiceLine[] | null | undefined, currency: string): string {
    if (!lines?.length) return '';
    return lines.map(l => {
        const qty = Number.isInteger(l.quantity) ? String(l.quantity) : String(l.quantity);
        return `${l.description} — ${qty} × ${formatMinor(l.unitPriceMinor, currency)} = ${formatMinor(l.totalMinor, currency)}`;
    }).join('\n');
}

/** A manual reminder for the same invoice within this window is refused (double click, two admins). */
export const MANUAL_REMINDER_COOLDOWN_MS = 60_000;

/** How long a flagged review stays quiet before `account.review_due` fires again. */
export const REVIEW_DUE_REPEAT_DAYS = 30;

/**
 * Module A2 adds `expireInvitations()`; typed structurally so this module
 * compiles and runs (with a plain-SQL fallback) before it lands.
 */
type AccountsWithInvitations = AccountsService & { expireInvitations?: (now?: Date) => Promise<unknown> };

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

/** Exposure and held credit for one account, pooled for a whole channel by `availabilitySums`. */
interface AvailabilitySums {
    exposureMinor: number;
    creditBalanceMinor: number;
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
    /** Lines of an admin-raised invoice (null for order invoices). */
    lines: InvoiceLine[] | null;
    lastReminderAt: Date | null;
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
 *   invitation.created                            → invitation (to payload.email)
 *   invitation.accepted                           → invitation_accepted (to notifyEmail)
 *   member.added                                  → member_added (to payload.customerEmail)
 *   member.invited                                → member_invited (to payload.customerEmail)
 *   plan.created                                  → plan_created (to the customer, schedule table)
 *   plan.requested                                → plan_requested (to notifyEmail)
 *   account.review_due (unless payload.emailed)   → review_due (to notifyEmail)
 *   loyalty.tier_changed                          → tier_changed (to payload.customerEmail)
 *
 * Payment plans: for an invoice with an active plan the daily run works
 * from the next unpaid instalment — it is what falls overdue, what the
 * reminders count from and what auto-suspend measures; late fees are not
 * charged while a plan is active.
 *
 * The `notify*` methods are public so a host (or a test) can call them
 * directly with an id. Every email path returns `{ok, reason}` and never
 * throws.
 *
 * @docsCategory Services
 * @category Services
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
            invitationsExpired: 0, reviewsDue: 0, planInstalmentsOverdue: 0,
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

        // (1b) pending invitations past their expiry
        try {
            report.invitationsExpired = await this.expireInvitations(now);
        } catch (e) { fail('expireInvitations', e); }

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
                // Resolved once here; every email of this channel then short-circuits in storefrontBase().
                cfg.storefrontBaseUrl = await this.storefrontBase(channelId, cfg);
            } catch (e) { fail(`config channel ${channelId}`, e); continue; }

            let invoices: InvoiceRow[] = [];
            try {
                invoices = await this.unpaidInvoices(channelId);
            } catch (e) { fail(`invoices channel ${channelId}`, e); continue; }
            report.scanned += invoices.length;
            let plans = new Map<number, PlanRow>();
            try {
                plans = await this.settlements.activePlansForChannel(channelId);
            } catch (e) { fail(`plans channel ${channelId}`, e); }
            const contacts = new Map<number, Contact | null>();
            const contactFor = async (accountId: number) => {
                if (!contacts.has(accountId)) contacts.set(accountId, await this.loadContact(accountId));
                return contacts.get(accountId) ?? null;
            };
            // Per-account exposure/credit, computed in one query for the reminder
            // candidates; an entry is dropped whenever this run changes the account's
            // figures (a late fee) so the next email re-reads it.
            let sums = new Map<number, AvailabilitySums>();

            // (2) overdue marking (free) — planned invoices go by their next unpaid instalment.
            // Newly-overdue invoices are collected and marked with one bulk UPDATE
            // (id list, chunked) and one multi-row event INSERT per channel.
            const newlyOverdue: Array<{ inv: InvoiceRow; payload: Record<string, unknown> }> = [];
            for (const inv of invoices) {
                const grace = inv.accountGraceDays > 0 ? inv.accountGraceDays : cfg.graceDays;
                const plan = plans.get(inv.id);
                if (plan) {
                    try {
                        const marked = markOverdueInstalments(plan.instalments, grace, now);
                        if (JSON.stringify(marked.instalments) !== JSON.stringify(plan.instalments)) {
                            await this.settlements.updatePlanInstalments(plan.id, marked.instalments);
                            plan.instalments = marked.instalments;
                        }
                        report.planInstalmentsOverdue += marked.newlyOverdue.length;
                        if (marked.overdue && (inv.status === 'open' || inv.status === 'part_paid')) {
                            newlyOverdue.push({ inv, payload: {
                                invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, dueAt: inv.dueAt.toISOString(), planId: plan.id,
                                instalment: marked.overdue.n, instalmentDueAt: marked.overdue.dueAt, instalmentMinor: marked.overdue.amountMinor - marked.overdue.paidMinor,
                                daysOverdue: instalmentDaysOverdue(marked.overdue, now), graceDays: grace, balanceMinor: balanceOf(inv),
                            } });
                        }
                    } catch (e) { fail(`mark overdue ${inv.invoiceNumber} (plan)`, e); }
                    continue;
                }
                if (inv.status !== 'open' && inv.status !== 'part_paid') continue;
                if (!isOverdue(inv.dueAt, grace, now)) continue;
                newlyOverdue.push({ inv, payload: {
                    invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, dueAt: inv.dueAt.toISOString(),
                    daysOverdue: daysSinceDue(inv.dueAt, now), graceDays: grace, balanceMinor: balanceOf(inv),
                } });
            }
            if (newlyOverdue.length) {
                try {
                    const ids = newlyOverdue.map(n => n.inv.id);
                    for (let i = 0; i < ids.length; i += 500) {
                        const chunk = ids.slice(i, i + 500);
                        await this.db.query(
                            `UPDATE ${T.invoice} SET status = 'overdue', updatedAt = NOW(3)
                             WHERE status IN ('open','part_paid') AND id IN (${chunk.map(() => '?').join(',')})`,
                            chunk,
                        );
                    }
                    for (const n of newlyOverdue) n.inv.status = 'overdue';
                    report.markedOverdue += newlyOverdue.length;
                    await this.accounts.logEvents(channelId, newlyOverdue.map(n => ({
                        accountId: n.inv.accountId, type: 'invoice.overdue', payload: n.payload, actorName: ACTOR,
                    })));
                } catch (e) { fail(`mark overdue channel ${channelId}`, e); }
            }

            // (3) reminders (premium `dunning`) — a planned invoice reminds on its next unpaid instalment
            if (cfg.reminderSchedule.length) {
                const candidates: Array<{ inv: InvoiceRow; day: number; catchUp: number[]; plan?: PlanRow; instalment?: Instalment }> = [];
                for (const inv of invoices) {
                    if (inv.accountStatus === 'closed') continue;
                    const plan = plans.get(inv.id);
                    const instalment = plan ? nextUnpaidInstalment(plan.instalments) : null;
                    if (plan && !instalment) continue; // fully covered — the plan completes on the next settlement pass
                    const dueAt = instalment ? toDate(instalment.dueAt) || inv.dueAt : inv.dueAt;
                    const sentDays = instalment ? parseSentDays(instalment.remindersSent) : parseSentDays(inv.remindersSent);
                    const due = reminderDaysDue(cfg.reminderSchedule, dueAt, sentDays, now, inv.issuedAt);
                    const pick = pickReminder(due);
                    if (pick.day === null) continue;
                    candidates.push({ inv, day: pick.day, catchUp: pick.catchUp, plan: plan || undefined, instalment: instalment || undefined });
                }
                if (!premium) {
                    if (candidates.length) noteLocked('dunning');
                    report.skipped.reminders += candidates.length;
                } else if (candidates.length && !this.mailer.isConfigured()) {
                    fail('reminders', new Error(`SMTP is not configured — ${candidates.length} reminder(s) not sent`));
                } else {
                    // Exposure + held credit for every account with a reminder due, in one query.
                    try {
                        sums = await this.availabilitySums([...new Set(candidates.map(c => c.inv.accountId))]);
                    } catch (e) { fail(`availability channel ${channelId}`, e); sums = new Map(); }
                    for (const c of candidates) {
                        try {
                            const contact = await contactFor(c.inv.accountId);
                            if (!contact?.email) { fail(`reminder ${c.inv.invoiceNumber}`, new Error('no email address on the account or customer')); continue; }
                            const kind = reminderKindForDay(c.day);
                            const vars = await this.invoiceVars(c.inv, contact, cfg, now, c.plan && c.instalment ? { plan: c.plan, instalment: c.instalment } : undefined, sums);
                            const sent = await this.deliver(kind, contact.email, vars, cfg, contact.channelId, {
                                ctaUrl: vars.payUrl, ctaLabel: 'View and pay invoice',
                            });
                            if (!sent.ok) { fail(`reminder ${c.inv.invoiceNumber}`, new Error(sent.reason)); continue; }
                            const instalmentDue = c.instalment ? toDate(c.instalment.dueAt) || c.inv.dueAt : c.inv.dueAt;
                            if (c.plan && c.instalment) {
                                const sentDays = [...new Set([...parseSentDays(c.instalment.remindersSent), ...c.catchUp, c.day])].sort((a, b) => a - b);
                                const instalments = c.plan.instalments.map(i => (i.n === c.instalment!.n ? { ...i, remindersSent: sentDays } : i));
                                await this.settlements.updatePlanInstalments(c.plan.id, instalments);
                                c.plan.instalments = instalments;
                                await this.db.query(`UPDATE ${T.invoice} SET lastReminderAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`, [c.inv.id]);
                            } else {
                                const sentDays = [...new Set([...parseSentDays(c.inv.remindersSent), ...c.catchUp, c.day])].sort((a, b) => a - b);
                                await this.db.query(
                                    `UPDATE ${T.invoice} SET remindersSent = ?, lastReminderAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`,
                                    [JSON.stringify(sentDays), c.inv.id],
                                );
                                c.inv.remindersSent = sentDays;
                            }
                            report.remindersSent++;
                            await this.accounts.logEvent(channelId, c.inv.accountId, 'reminder.sent', {
                                invoiceId: c.inv.id, invoiceNumber: c.inv.invoiceNumber, kind, day: c.day, to: contact.email,
                                catchUp: c.catchUp, daysOverdue: daysSinceDue(instalmentDue, now), balanceMinor: balanceOf(c.inv),
                                ...(c.plan && c.instalment ? { planId: c.plan.id, instalment: c.instalment.n, instalmentDueAt: c.instalment.dueAt } : {}),
                            }, ACTOR);
                        } catch (e) { fail(`reminder ${c.inv.invoiceNumber}`, e); }
                    }
                }
            }

            // (4) late fees (premium `late_fees`) — never while a payment plan is active
            if (cfg.lateFeePercentMonthly && cfg.lateFeePercentMonthly > 0) {
                for (const inv of invoices) {
                    if (inv.status !== 'overdue' || plans.has(inv.id)) continue;
                    const fee = lateFeeForPeriod({
                        balanceMinor: balanceOf(inv), percentMonthly: cfg.lateFeePercentMonthly, dueAt: inv.dueAt,
                        lastFeeAppliedAt: inv.lastFeeAppliedAt, graceDays: cfg.lateFeeGraceDays, now,
                    });
                    if (!fee) continue;
                    if (!premium) { noteLocked('late_fees'); report.skipped.fees++; continue; }
                    try {
                        const note = `Late payment fee: ${cfg.lateFeePercentMonthly}% per month on ${formatMinor(balanceOf(inv), inv.currencyCode)} for ${fee.days} day(s) (${fee.from.toISOString().slice(0, 10)} → ${fee.to.toISOString().slice(0, 10)})`;
                        // Guarded: the fee is only booked if nobody has applied one since `fee.from`.
                        await this.settlements.addFee(inv.id, fee.feeMinor, note, ACTOR, { notAppliedSince: fee.from, appliedAt: now });
                        inv.lateFeeMinor += fee.feeMinor;
                        inv.lastFeeAppliedAt = now;
                        sums.delete(inv.accountId);
                        report.feesApplied++;
                    } catch (e: any) {
                        if (e?.code === 'fee_already_applied') { inv.lastFeeAppliedAt = now; continue; }
                        fail(`late fee ${inv.invoiceNumber}`, e);
                    }
                }
            }

            // (5) auto-suspend (premium `auto_suspend`)
            if (cfg.autoSuspendAfterDays && cfg.autoSuspendAfterDays > 0) {
                const worst = new Map<number, { days: number; inv: InvoiceRow }>();
                for (const inv of invoices) {
                    if (inv.status !== 'overdue' || inv.accountStatus !== 'active') continue;
                    const plan = plans.get(inv.id);
                    let days: number;
                    if (plan) {
                        // Counted from the overdue instalment, not the invoice's original due date.
                        const late = plan.instalments.find(i => i.status === 'overdue');
                        if (!late) continue;
                        days = instalmentDaysOverdue(late, now);
                    } else {
                        days = daysSinceDue(inv.dueAt, now);
                    }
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
                                [reason.slice(0, 255), accountId], { needAffected: true },
                            );
                            if (r && typeof r.affectedRows === 'number' && r.affectedRows === 0) continue;
                            for (const inv of invoices) if (inv.accountId === accountId) inv.accountStatus = 'suspended';
                            report.suspended++;
                            await this.accounts.logEvent(channelId, accountId, 'account.suspended', {
                                reason, auto: true, invoiceId: w.inv.id, invoiceNumber: w.inv.invoiceNumber, daysOverdue: w.days,
                            }, ACTOR);
                            contacts.delete(accountId);
                            const sent = await this.sendSuspendedEmail(accountId, reason, cfg, sums);
                            if (!sent.ok && sent.reason !== 'no_recipient') fail(`suspended email account ${accountId}`, new Error(sent.reason));
                        } catch (e) { fail(`suspend account ${accountId}`, e); }
                    }
                }
            }

            // (8) periodic account reviews: flag once, then again after REVIEW_DUE_REPEAT_DAYS
            try {
                const due = await this.reviewsDue(channelId, now);
                for (const acc of due) {
                    try {
                        const emailed = premium && !!cfg.notifyEmail && this.mailer.isConfigured();
                        await this.accounts.logEvent(channelId, acc.id, 'account.review_due', {
                            reviewAt: acc.reviewAt, reviewNote: acc.reviewNote, companyName: acc.companyName, customerEmail: acc.customerEmail,
                            notifyEmail: cfg.notifyEmail, emailed,
                        }, ACTOR);
                        report.reviewsDue++;
                        if (!emailed) continue;
                        const sent = await this.sendReviewDueEmail(acc.id, cfg, acc);
                        if (!sent.ok && sent.reason !== 'no_recipient') fail(`review due email account ${acc.id}`, new Error(sent.reason));
                    } catch (e) { fail(`review due account ${acc.id}`, e); }
                }
            } catch (e) { fail(`reviews channel ${channelId}`, e); }

            // (7) statement emails (premium `statement_emails`) — on the statement day, for last month.
            // Only accounts that would not produce an empty statement are considered
            // (ledger activity in the period, or a non-zero opening balance), five at a time.
            if (cfg.statementEmails && isStatementDay(cfg.statementDay, now)) {
                const period = lastMonthPeriod(now);
                let accountIds: number[] = [];
                try {
                    accountIds = await this.statementAccounts(channelId, period);
                } catch (e) { fail(`statement accounts channel ${channelId}`, e); }
                if (!premium) {
                    if (accountIds.length) noteLocked('statement_emails');
                    report.skipped.statements += accountIds.length;
                } else {
                    const one = async (accountId: number) => {
                        try {
                            if (await this.statementAlreadySent(accountId, period.label)) return;
                            // Claim the period on the account row first (conditional UPDATE), so a
                            // second process cannot send the same statement; release it if nothing went out.
                            if (!(await this.claimStatementPeriod(accountId, period.label))) return;
                            let r: SendMailResult;
                            try {
                                r = await this.sendStatement(accountId, period, cfg, rawConfig, now);
                            } catch (e) {
                                await this.releaseStatementPeriod(accountId, period.label);
                                throw e;
                            }
                            if (r.ok) report.statementsSent++;
                            else {
                                await this.releaseStatementPeriod(accountId, period.label);
                                if (r.reason !== 'empty_statement' && r.reason !== 'no_recipient') fail(`statement account ${accountId}`, new Error(r.reason));
                            }
                        } catch (e) { fail(`statement account ${accountId}`, e); }
                    };
                    for (let i = 0; i < accountIds.length; i += STATEMENT_BATCH) {
                        await Promise.all(accountIds.slice(i, i + STATEMENT_BATCH).map(one));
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
        await this.recordRun(report, now);
        return report;
    }

    /** Persist the pass so "reminders sent in the last 30 days" is a real
     *  figure (overview tile, weekly report, usage stats). Never fatal. */
    private async recordRun(report: DunningReport, now: Date): Promise<void> {
        try {
            await this.db.query(
                `INSERT INTO ${T.dunningRun} (day, ranAt, remindersSent, feesApplied, suspended, statementsSent, markedOverdue, errors)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [now.toISOString().slice(0, 10), toSqlDateTime(now), report.remindersSent, report.feesApplied, report.suspended,
                 report.statementsSent, report.markedOverdue, report.errors],
            );
        } catch (e: any) {
            Logger.warn(`dunning run not recorded: ${e?.message || e}`, loggerCtx);
        }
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
                // needsPassword: the approval created the customer's login (they applied without registering) → set-password link.
                if (id) await this.notifyApplicationDecision(id, { setPassword: type === 'application.approved' && payload?.needsPassword === true });
                return;
            }
            case 'invoice.issued': {
                if (payload?.sendEmail === false) return; // an admin-raised invoice the admin chose not to e-mail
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
            case 'invitation.created':
                if (channelId) await this.notifyInvitation(channelId, payload);
                return;
            case 'invitation.accepted':
                if (channelId) await this.notifyInvitationAccepted(channelId, accountId, payload);
                return;
            case 'member.added':
                if (channelId) await this.notifyMemberAdded(channelId, accountId, payload);
                return;
            case 'member.invited':
                if (channelId) await this.notifyMemberAdded(channelId, accountId, payload, 'member_invited');
                return;
            case 'plan.created': {
                const id = idFrom(payload, ['planId']) ?? (idFrom(payload, ['invoiceId']) ? await this.latestId(T.plan, 'invoiceId', idFrom(payload, ['invoiceId'])!) : null);
                if (id) await this.notifyPlanCreated(id);
                return;
            }
            case 'plan.requested':
                if (channelId) await this.notifyPlanRequested(channelId, accountId, payload);
                return;
            case 'account.review_due':
                // runDaily emails directly and marks the payload; anything else (a host firing it) gets the notice here.
                // The review-due e-mail is premium (as in the WordPress edition): on the free tier the
                // daily pass only flags the account (the event + `reviewDue`), it never e-mails.
                if (payload?.emailed === true || !accountId || !hasPremium()) return;
                await this.sendReviewDueEmail(accountId);
                return;
            case 'loyalty.tier_changed':
                if (channelId) await this.notifyTierChanged(channelId, payload);
                return;
            default:
                return;
        }
    }

    /**
     * One-click reminder for one invoice, sent by an admin from the invoice
     * row (0.5.0, FREE — the automatic schedule stays premium). The kind
     * follows the due date (before / due today / overdue); an invoice under
     * a payment plan reminds about its next unpaid instalment. The
     * schedule's `remindersSent` days are left alone, so the automatic run
     * still sends its own reminders. Refused (409) when the invoice has
     * nothing to pay, the account is closed, SMTP is not configured, there
     * is no address, or a reminder went out in the last minute.
     */
    async sendManualReminder(invoiceId: number, actor: string, now: Date = new Date()): Promise<{ ok: true; kind: EmailKind; to: string; invoiceId: number; invoiceNumber: string; amountMinor: number }> {
        const inv = await this.loadInvoice(Number(invoiceId));
        if (!inv) throw new BusinessCreditError(404, 'invoice_not_found', `Invoice ${invoiceId} not found`);
        if (!['open', 'part_paid', 'overdue'].includes(inv.status) || balanceOf(inv) <= 0) {
            throw new BusinessCreditError(409, 'invoice_not_open', `Invoice ${inv.invoiceNumber} has nothing to pay`);
        }
        if (inv.accountStatus === 'closed') throw new BusinessCreditError(409, 'account_closed', 'The account is closed');
        if (!this.mailer.isConfigured()) throw new BusinessCreditError(409, 'smtp_not_configured', 'SMTP is not configured, so no reminder can be sent');
        const contact = await this.loadContact(inv.accountId);
        if (!contact?.email) throw new BusinessCreditError(409, 'no_recipient', 'There is no e-mail address on the account or the customer');
        // Claim the send (compare-and-set on lastReminderAt) so a double click or two admins send one e-mail.
        const prev = inv.lastReminderAt;
        const cutoff = new Date(now.getTime() - MANUAL_REMINDER_COOLDOWN_MS);
        const claim: any = await this.db.query(
            `UPDATE ${T.invoice} SET lastReminderAt = ?, updatedAt = NOW(3) WHERE id = ? AND (lastReminderAt IS NULL OR lastReminderAt < ?)`,
            [toSqlDateTime(now), inv.id, toSqlDateTime(cutoff)], { needAffected: true },
        );
        if (Number(claim?.affectedRows ?? claim?.rowCount ?? 0) < 1) {
            throw new BusinessCreditError(409, 'recently_reminded', 'A reminder for this invoice was sent less than a minute ago');
        }
        try {
            const cfg = await this.channelConfig(inv.channelId);
            let planned: { plan: PlanRow; instalment: Instalment } | undefined;
            try {
                const plan = await this.settlements.getPlanForInvoice(inv.id);
                const instalment = plan && plan.status === 'active' ? nextUnpaidInstalment(plan.instalments) : null;
                if (plan && instalment) planned = { plan, instalment };
            } catch { /* no plan */ }
            const dueAt = planned ? toDate(planned.instalment.dueAt) || inv.dueAt : inv.dueAt;
            const days = daysSinceDue(dueAt, now);
            const kind = reminderKindForDay(days);
            const vars = await this.invoiceVars(inv, contact, cfg, now, planned);
            const sent = await this.deliver(kind, contact.email, vars, cfg, inv.channelId, { ctaUrl: vars.payUrl, ctaLabel: 'View and pay invoice' });
            if (!sent.ok) throw new BusinessCreditError(502, 'send_failed', `The reminder could not be sent: ${sent.reason || 'unknown error'}`);
            const amountMinor = planned ? planned.instalment.amountMinor - planned.instalment.paidMinor : balanceOf(inv);
            await this.accounts.logEvent(inv.channelId, inv.accountId, 'reminder.sent', {
                invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, kind, manual: true, to: contact.email,
                daysOverdue: Math.max(0, days), balanceMinor: balanceOf(inv),
                ...(planned ? { planId: planned.plan.id, instalment: planned.instalment.n } : {}),
            }, actor);
            Logger.info(`Manual ${kind} for ${inv.invoiceNumber} sent to ${contact.email} by ${actor}`, loggerCtx);
            return { ok: true, kind, to: contact.email, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amountMinor };
        } catch (e) {
            // Give the slot back so the admin can retry straight away.
            await this.db.query(`UPDATE ${T.invoice} SET lastReminderAt = ? WHERE id = ?`, [prev ? toSqlDateTime(prev) : null, inv.id]).catch(() => undefined);
            throw e;
        }
    }

    /** Acknowledge the applicant and alert the merchant's notify address. */
    async notifyApplicationReceived(applicationId: number): Promise<SendMailResult> {
        const app = await this.loadApplication(applicationId);
        if (!app) return { ok: false, reason: 'application_not_found' };
        const cfg = await this.channelConfig(app.channelId);
        const vars = await this.baseVars(cfg, app.channelId, {
            customerName: app.contactName || app.companyName || 'there',
            // No limit requested (left blank, or a form without the field): leave the line out rather than say £0.00.
            creditLimit: Number(app.requestedLimitMinor) > 0 ? formatMinor(app.requestedLimitMinor, app.currencyCode || cfg.currencyCode) : '',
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
                `Requested limit: ${Number(app.requestedLimitMinor) > 0 ? formatMinor(app.requestedLimitMinor, app.currencyCode || cfg.currencyCode) : 'not stated'} on ${app.requestedTermsDays ?? '-'} day terms`,
                `Company number: ${app.companyNumber || '-'} · VAT: ${app.vatNumber || '-'}`,
            ];
            if (app.message) lines.push('', `Message:\n${app.message}`);
            lines.push('', 'Review it under Sales → Business credit → Applications.');
            const summary = lines.join('\n');
            await this.mailer.send({
                to: cfg.notifyEmail, subject: `New credit application: ${app.companyName || app.email}`,
                text: summary, html: renderHtml(summary, cfg, { heading: `New credit application: ${app.companyName || app.email}`, compact: true }),
                replyTo: app.email, fromName: cfg.businessName, channelId: app.channelId,
            });
        }
        return result;
    }

    /**
     * Approved / rejected e-mail, based on the application's current status.
     * With `setPassword` (the approval created the
     * customer's login, or it has no password yet) the approval also carries a
     * one-time link to the storefront's password-reset page to choose a
     * password, as the button. The token is made here, at send time, and
     * goes only into this e-mail.
     */
    async notifyApplicationDecision(applicationId: number, opts: { setPassword?: boolean } = {}): Promise<SendMailResult> {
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
        let cta: { ctaUrl?: string | null; ctaLabel?: string | null } = { ctaUrl: vars.statementUrl, ctaLabel: 'View your credit account' };
        if (opts.setPassword && app.customerId) {
            const setPasswordUrl = await this.setPasswordUrl(Number(app.channelId), Number(app.customerId), cfg);
            vars.passwordSetup = setPasswordUrl
                ? `We have set up an account for you on our website with this e-mail address. Choose a password here to sign in:\n${setPasswordUrl}\nIf the link has expired, use "Forgot password" on the sign-in page.`
                : 'We have set up an account for you on our website with this e-mail address. To sign in, use "Forgot password" on the sign-in page to choose a password.';
            if (setPasswordUrl) cta = { ctaUrl: setPasswordUrl, ctaLabel: 'Choose your password' };
        }
        return this.deliver('application_approved', to, vars, cfg, app.channelId, cta);
    }

    /** One-time set-password link for a customer created by an approval; null when there is no storefront URL or native login. */
    private async setPasswordUrl(channelId: number, customerId: number, cfg: DunningConfig): Promise<string | null> {
        try {
            const base = await this.storefrontBase(channelId, cfg);
            if (!/^https?:\/\//i.test(base)) return null;
            const token = await this.accounts.setPasswordToken(channelId, customerId);
            return buildSetPasswordUrl(base, token, getPluginOptions().passwordResetPath);
        } catch (e: any) {
            Logger.error(`Could not make a set-password link for customer #${customerId}: ${e?.message}`, loggerCtx);
            return null;
        }
    }

    async notifyInvoiceIssued(invoiceId: number): Promise<SendMailResult> {
        const inv = await this.loadInvoice(invoiceId);
        if (!inv) return { ok: false, reason: 'invoice_not_found' };
        const contact = await this.loadContact(inv.accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(inv.channelId);
        const vars = await this.invoiceVars(inv, contact, cfg, new Date());
        return this.deliver('invoice_issued', contact.email, vars, cfg, inv.channelId, { ctaUrl: vars.payUrl, ctaLabel: 'View and pay invoice' });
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
    async sendSuspendedEmail(accountId: number, reason: string, cfg?: DunningConfig, sums?: Map<number, AvailabilitySums>): Promise<SendMailResult> {
        const contact = await this.loadContact(accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const config = cfg ?? await this.channelConfig(contact.channelId);
        const vars = await this.accountVars(contact, config, { reason: reason || contact.holdReason || 'Overdue invoices' }, sums);
        return this.deliver('suspended', contact.email, vars, config, contact.channelId, { ctaUrl: vars.statementUrl, ctaLabel: 'View and pay invoices' });
    }

    /** Email one account's statement for a period (premium `statement_emails`). `now` is the run's clock (aging, generatedAt). */
    async sendStatement(accountId: number, period: StatementPeriod, cfg?: DunningConfig, rawConfig?: any, now: Date = new Date()): Promise<SendMailResult> {
        if (!hasPremium()) { noteLocked('statement_emails'); return { ok: false, reason: 'licence_required' }; }
        const contact = await this.loadContact(accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const config = cfg ?? await this.channelConfig(contact.channelId);
        const raw = rawConfig ?? await this.config.getConfig(contact.channelId);
        const statement: any = await this.statements.statement(accountId, { from: period.from, to: period.to }, now);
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
        try { statementHtml = String(this.statements.renderStatementEmailHtml(statement, emailBranding(config).accentColor) ?? ''); } catch { /* html optional */ }
        const result = await this.mailer.send({
            to: contact.email, subject,
            text: withSupport(statementText ? `${text}\n\n${statementText}` : text, config),
            html: renderHtml(text, config, { ctaUrl: vars.statementUrl, ctaLabel: 'View statement online', extraHtml: statementHtml, heading: renderHeading('statement', vars) }),
            replyTo: config.replyTo, fromName: config.businessName, channelId: contact.channelId,
        });
        if (result.ok) {
            await this.accounts.logEvent(contact.channelId, accountId, 'statement.sent', {
                period: period.label, to: contact.email, openingBalanceMinor: opening, closingBalanceMinor: closing, lines: lines.length,
            }, ACTOR);
        }
        return result;
    }

    // ── 0.3.0: invitations, members, plans, reviews, loyalty ─────────────
    /** Pending invitations past `expiresAt` → `expired`. Uses Module A2's `AccountsService.expireInvitations()` when present. */
    async expireInvitations(now: Date = new Date()): Promise<number> {
        const accounts = this.accounts as AccountsWithInvitations;
        if (typeof accounts.expireInvitations === 'function') return countOf(await accounts.expireInvitations(now));
        const rows: any[] = await this.db.query(
            `SELECT id, channelId, email, companyName, expiresAt FROM ${T.invitation} WHERE status = 'pending' AND expiresAt <= ?`, [toSqlDateTime(now)],
        );
        let n = 0;
        for (const r of rows ?? []) {
            const res: any = await this.db.query(`UPDATE ${T.invitation} SET status = 'expired', updatedAt = NOW(3) WHERE id = ? AND status = 'pending'`, [r.id], { needAffected: true });
            if (res && typeof res.affectedRows === 'number' && res.affectedRows === 0) continue;
            n++;
            await this.accounts.logEvent(Number(r.channelId), null, 'invitation.expired', {
                invitationId: Number(r.id), email: r.email ?? null, companyName: r.companyName ?? null, expiresAt: toDate(r.expiresAt)?.toISOString() ?? null,
            }, ACTOR);
        }
        return n;
    }

    /** Accounts whose review date has passed and that were not flagged in the last REVIEW_DUE_REPEAT_DAYS days. */
    private async reviewsDue(channelId: number, now: Date): Promise<Array<{ id: number; reviewAt: string | null; reviewNote: string | null; companyName: string | null; customerEmail: string | null }>> {
        const since = new Date(now.getTime() - REVIEW_DUE_REPEAT_DAYS * 86_400_000);
        const rows: any[] = await this.db.query(
            `SELECT a.id, a.reviewAt, a.reviewNote, a.companyName, c.\`emailAddress\`
             FROM ${T.account} a LEFT JOIN customer c ON c.id = a.customerId
             WHERE a.channelId = ? AND a.status IN ('active','suspended') AND a.reviewAt IS NOT NULL AND a.reviewAt <= ?
               AND NOT EXISTS (SELECT 1 FROM ${T.event} e WHERE e.accountId = a.id AND e.type = 'account.review_due' AND e.createdAt >= ?)
             ORDER BY a.reviewAt ASC, a.id ASC`,
            [channelId, toSqlDateTime(now), toSqlDateTime(since)],
        );
        return (rows ?? []).map(r => ({
            id: Number(r.id), reviewAt: toDate(r.reviewAt)?.toISOString() ?? null, reviewNote: r.reviewNote ?? null,
            companyName: r.companyName ?? null, customerEmail: r.emailAddress ?? null,
        }));
    }

    /** "Review due" notice to the merchant's notify address. */
    async sendReviewDueEmail(accountId: number, cfg?: DunningConfig, hint?: { reviewAt: string | null; reviewNote: string | null }): Promise<SendMailResult> {
        const contact = await this.loadContact(accountId);
        if (!contact) return { ok: false, reason: 'account_not_found' };
        const config = cfg ?? await this.channelConfig(contact.channelId);
        if (!config.notifyEmail) return { ok: false, reason: 'no_recipient' };
        let reviewAt = hint?.reviewAt ?? null;
        let reviewNote = hint?.reviewNote ?? null;
        if (!hint) {
            const [r]: any[] = await this.db.query(`SELECT reviewAt, reviewNote FROM ${T.account} WHERE id = ?`, [accountId]).catch(() => [] as any[]);
            reviewAt = toDate(r?.reviewAt)?.toISOString() ?? null;
            reviewNote = r?.reviewNote ?? null;
        }
        const vars = await this.accountVars(contact, config, {
            companyName: contact.companyName || contact.name, reviewDate: reviewAt ? longDate(new Date(reviewAt)) : 'today',
            note: reviewNote ? `Last review note: ${reviewNote}` : '',
        });
        return this.deliver('review_due', config.notifyEmail, vars, config, contact.channelId, {});
    }

    /** Invitation email to the invitee (`invitation.created` payload). */
    async notifyInvitation(channelId: number, payload: any): Promise<SendMailResult> {
        const to = payload?.email ? String(payload.email) : null;
        if (!to) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(channelId);
        const base = await this.storefrontBase(channelId);
        const currency = String(payload?.currencyCode || cfg.currencyCode);
        const acceptUrl = payload?.acceptUrl ? String(payload.acceptUrl) : payload?.token ? `${base}${STOREFRONT_PATHS.acceptInvitation(String(payload.token))}` : `${base}${STOREFRONT_PATHS.account}`;
        const expires = toDate(payload?.expiresAt);
        const vars = await this.baseVars(cfg, channelId, {
            customerName: String(payload?.contactName || payload?.customerName || 'there'),
            companyName: String(payload?.companyName || 'your company'),
            creditLimit: limitText(Number(payload?.creditLimitMinor) || 0, currency, cfg),
            termsDays: String(payload?.termsDays ?? ''),
            message: payload?.message ? String(payload.message) : '',
            acceptUrl, expiresAt: expires ? longDate(expires) : 'soon',
        });
        return this.deliver('invitation', to, vars, cfg, channelId, { ctaUrl: acceptUrl, ctaLabel: 'Accept invitation' });
    }

    /** Merchant notice that an invitation was accepted. */
    async notifyInvitationAccepted(channelId: number, accountId: number | null, payload: any): Promise<SendMailResult> {
        const cfg = await this.channelConfig(channelId);
        if (!cfg.notifyEmail) return { ok: false, reason: 'no_recipient' };
        const contact = accountId ? await this.loadContact(accountId) : null;
        const currency = String(payload?.currencyCode || contact?.currencyCode || cfg.currencyCode);
        const vars = await this.baseVars(cfg, channelId, {
            customerName: contact?.name || String(payload?.customerName || payload?.contactName || 'A customer'),
            email: String(payload?.email || payload?.customerEmail || contact?.email || ''),
            companyName: String(payload?.companyName || contact?.companyName || ''),
            creditLimit: limitText(Number(payload?.creditLimitMinor ?? contact?.creditLimitMinor) || 0, currency, cfg),
            termsDays: String(payload?.termsDays ?? contact?.termsDays ?? ''),
        });
        return this.deliver('invitation_accepted', cfg.notifyEmail, vars, cfg, channelId, { ctaUrl: null });
    }

    /** The invoice's channel (admin channel check); null when there is no such invoice. */
    async channelOfInvoice(invoiceId: number): Promise<number | null> {
        return this.accounts.channelOfRecord('invoice', invoiceId);
    }

    /** Welcome note to a customer added to a company account (`member.added`). */
    async notifyMemberAdded(channelId: number, accountId: number | null, payload: any, kind: 'member_added' | 'member_invited' = 'member_added'): Promise<SendMailResult> {
        const to = payload?.customerEmail ? String(payload.customerEmail) : null;
        if (!to) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(channelId);
        const base = await this.storefrontBase(channelId);
        const contact = accountId ? await this.loadContact(accountId) : null;
        const role = String(payload?.role || 'buyer');
        const roleLine = role === 'owner' ? 'As an owner you can place orders on account and manage who else can use it.'
            : role === 'viewer' ? 'As a viewer you can see invoices and statements but cannot place orders on account.'
            : 'As a buyer you can place orders on account.';
        const vars = await this.baseVars(cfg, channelId, {
            customerName: String(payload?.customerName || 'there'),
            companyName: String(payload?.companyName || contact?.companyName || 'the company'),
            role, roleLine, accountUrl: `${base}${STOREFRONT_PATHS.account}`,
            ownerName: String(payload?.ownerName || contact?.companyName || 'The account holder'),
        });
        if (kind === 'member_invited') return this.deliver('member_invited', to, vars, cfg, channelId, { ctaUrl: vars.accountUrl, ctaLabel: 'Review the invitation' });
        return this.deliver('member_added', to, vars, cfg, channelId, { ctaUrl: vars.accountUrl, ctaLabel: 'View the account' });
    }

    /** Schedule email to the customer once a plan exists. */
    async notifyPlanCreated(planId: number): Promise<SendMailResult> {
        let plan: PlanRow;
        try { plan = await this.settlements.getPlan(planId); } catch { return { ok: false, reason: 'plan_not_found' }; }
        const inv = await this.loadInvoice(plan.invoiceId);
        if (!inv) return { ok: false, reason: 'invoice_not_found' };
        const contact = await this.loadContact(plan.accountId);
        if (!contact?.email) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(plan.channelId);
        const currency = inv.currencyCode || contact.currencyCode || cfg.currencyCode;
        const vars = await this.invoiceVars(inv, contact, cfg, new Date());
        vars.amount = formatMinor(plan.remainingMinor || balanceOf(inv), currency);
        vars.scheduleLines = describeSchedule(plan.instalments, n => formatMinor(n, currency));
        vars.note = plan.note ? String(plan.note) : '';
        return this.deliver('plan_created', contact.email, vars, cfg, plan.channelId, { ctaUrl: vars.payUrl, ctaLabel: 'View invoice & plan' });
    }

    /** Merchant notice that a customer asked for a plan (`plan.requested`). */
    async notifyPlanRequested(channelId: number, accountId: number | null, payload: any): Promise<SendMailResult> {
        const cfg = await this.channelConfig(channelId);
        const to = cfg.notifyEmail || (payload?.notifyEmail ? String(payload.notifyEmail) : null);
        if (!to) return { ok: false, reason: 'no_recipient' };
        const contact = accountId ? await this.loadContact(accountId) : null;
        const currency = String(payload?.currencyCode || contact?.currencyCode || cfg.currencyCode);
        const due = toDate(payload?.dueAt);
        const vars = await this.baseVars(cfg, channelId, {
            customerName: contact?.name || String(payload?.customerName || 'A customer'),
            companyName: String(payload?.companyName || contact?.companyName || ''),
            invoiceNumber: String(payload?.invoiceNumber || ''),
            amount: formatMinor(Number(payload?.balanceMinor) || 0, currency),
            dueDate: due ? longDate(due) : '',
            instalments: String(payload?.instalments ?? ''),
            message: payload?.message ? `Message from the customer:\n${String(payload.message)}` : '',
        });
        return this.deliver('plan_requested', to, vars, cfg, channelId, { ctaUrl: null });
    }

    /** Loyalty tier change (`loyalty.tier_changed` from module L). */
    async notifyTierChanged(channelId: number, payload: any): Promise<SendMailResult> {
        const to = payload?.customerEmail ? String(payload.customerEmail) : null;
        if (!to) return { ok: false, reason: 'no_recipient' };
        const cfg = await this.channelConfig(channelId);
        const base = await this.storefrontBase(channelId);
        const points = Number(payload?.points);
        const vars = await this.baseVars(cfg, channelId, {
            customerName: String(payload?.customerName || 'there'),
            programmeName: String(payload?.programmeName || 'our rewards programme'),
            tier: String(payload?.tier || ''),
            points: Number.isFinite(points) ? points.toLocaleString('en-GB') : String(payload?.points ?? ''),
            accountUrl: `${base}${STOREFRONT_PATHS.loyalty}`,
        });
        return this.deliver('tier_changed', to, vars, cfg, channelId, { ctaUrl: vars.accountUrl, ctaLabel: 'View your rewards' });
    }

    // ── Preview / test (settings UI) ────────────────────────────────────
    async previewEmail(kind: EmailKind, channelId: number): Promise<RenderedEmail> {
        const cfg = await this.channelConfig(channelId);
        const base = await this.storefrontBase(channelId);
        const vars = sampleVars(cfg, base);
        const { subject, text } = renderKind(kind, vars);
        return { kind, subject, text: MERCHANT_KINDS.has(kind) ? text : withSupport(text, cfg), html: renderHtml(text, cfg, htmlOptions(kind, vars, ctaFor(kind, vars))) };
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
            to, subject, text: MERCHANT_KINDS.has(kind) ? text : withSupport(text, cfg), html: renderHtml(text, cfg, htmlOptions(kind, vars, opts)),
            replyTo: cfg.replyTo, fromName: cfg.businessName, channelId,
        });
    }

    private async channelConfig(channelId: number): Promise<DunningConfig> {
        return toDunningConfig(await this.config.getConfig(channelId), channelId);
    }

    /**
     * Storefront base URL for links in emails. A config that already carries a
     * resolved `storefrontBaseUrl` (the daily run sets it once per channel)
     * short-circuits; otherwise channel config → plugin options.
     */
    private async storefrontBase(channelId: number, cfg?: DunningConfig | null): Promise<string> {
        if (cfg && typeof cfg.storefrontBaseUrl === 'string') return cfg.storefrontBaseUrl.replace(/\/+$/, '');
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
        const base = await this.storefrontBase(channelId, cfg);
        return {
            customerName: 'there', businessName: cfg.businessName || 'our team', invoiceNumber: '', amount: '', dueDate: '',
            daysOverdue: '', payUrl: `${base}${STOREFRONT_PATHS.account}`, statementUrl: `${base}${STOREFRONT_PATHS.account}`,
            remittanceText: cfg.remittanceText || '', creditLimit: '', availableCredit: '', limitSuffix: '',
            reason: '', period: '', termsDays: '', note: '', orderRef: '', purchaseOrderLine: '', reference: '', allocationLines: '',
            ...stripUndefined(extra),
        };
    }

    private async accountVars(contact: Contact, cfg: DunningConfig, extra: Partial<EmailVars> = {}, sums?: Map<number, AvailabilitySums>): Promise<EmailVars> {
        const avail = await this.availability(contact, sums);
        const currency = contact.currencyCode || cfg.currencyCode;
        const noLimit = isNoLimit(avail.effectiveLimitMinor, cfg.zeroLimitNoLimit);
        return this.baseVars(cfg, contact.channelId, {
            customerName: contact.name,
            creditLimit: limitText(avail.effectiveLimitMinor, currency, cfg),
            availableCredit: noLimit ? NO_FIXED_LIMIT : formatMinor(avail.availableMinor, currency),
            // "Available credit: £380.00 (limit £500.00)"; with no fixed limit just "Available credit: No fixed limit".
            limitSuffix: noLimit ? '' : ` (limit ${formatMinor(avail.effectiveLimitMinor, currency)})`,
            termsDays: String(contact.termsDays),
            ...extra,
        });
    }

    private async invoiceVars(
        inv: InvoiceRow, contact: Contact, cfg: DunningConfig, now: Date, planned?: { plan: PlanRow; instalment: Instalment }, sums?: Map<number, AvailabilitySums>,
    ): Promise<EmailVars> {
        const base = await this.storefrontBase(inv.channelId, cfg);
        const currency = inv.currencyCode || contact.currencyCode || cfg.currencyCode;
        const inst = planned?.instalment;
        const dueAt = inst ? toDate(inst.dueAt) || inv.dueAt : inv.dueAt;
        const days = daysSinceDue(dueAt, now);
        const instalmentLine = inst && planned
            ? `This is instalment ${inst.n} of ${planned.plan.instalments.length} of your payment plan (${formatMinor(inst.amountMinor - inst.paidMinor, currency)} of the ${formatMinor(balanceOf(inv), currency)} still outstanding on the invoice).`
            : '';
        return this.accountVars(contact, cfg, {
            invoiceNumber: inv.invoiceNumber,
            amount: inst ? formatMinor(inst.amountMinor - inst.paidMinor, currency) : formatMinor(balanceOf(inv), currency),
            dueDate: longDate(dueAt),
            daysOverdue: String(Math.max(0, days)),
            instalmentLine,
            payUrl: `${base}${STOREFRONT_PATHS.invoice(inv.id)}`,
            orderRef: inv.orderCode ? ` ${inv.orderCode}` : '',
            invoiceIntro: inv.orderCode
                ? `Thank you for your order ${inv.orderCode}. It has been charged to your credit account.`
                : 'We have raised the invoice below on your credit account.',
            lineItems: formatInvoiceLines(inv.lines, currency),
            purchaseOrderLine: inv.purchaseOrder ? `Purchase order: ${inv.purchaseOrder}` : '',
        }, sums);
    }

    /** Limit / exposure / credit snapshot straight from the tables (no Module A API needed); `sums` = a pooled read from `availabilitySums`. */
    private async availability(contact: Contact, sums?: Map<number, AvailabilitySums>): Promise<{ effectiveLimitMinor: number; exposureMinor: number; creditBalanceMinor: number; availableMinor: number }> {
        let pooled = sums?.get(contact.id);
        if (!pooled) {
            pooled = (await this.availabilitySums([contact.id])).get(contact.id) ?? { exposureMinor: 0, creditBalanceMinor: 0 };
            sums?.set(contact.id, pooled);
        }
        const { exposureMinor, creditBalanceMinor } = pooled;
        const tempActive = contact.tempLimitMinor != null && contact.tempLimitExpiresAt != null && contact.tempLimitExpiresAt.getTime() > Date.now();
        const effectiveLimitMinor = tempActive ? Number(contact.tempLimitMinor) : contact.creditLimitMinor;
        return { effectiveLimitMinor, exposureMinor, creditBalanceMinor, availableMinor: Math.max(0, effectiveLimitMinor - exposureMinor + creditBalanceMinor) };
    }

    /**
     * Unpaid exposure and held credit for many accounts in one `GROUP BY
     * accountId` query (a UNION of the invoice and settlement sums). Accounts
     * with neither come back as zeros.
     */
    private async availabilitySums(accountIds: number[]): Promise<Map<number, AvailabilitySums>> {
        const out = new Map<number, AvailabilitySums>();
        const ids = [...new Set(accountIds.map(Number).filter(n => Number.isFinite(n) && n > 0))];
        for (const id of ids) out.set(id, { exposureMinor: 0, creditBalanceMinor: 0 });
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500);
            const marks = chunk.map(() => '?').join(',');
            const rows: any[] = await this.db.query(
                `SELECT x.accountId, COALESCE(SUM(x.exposure), 0) AS exposure, COALESCE(SUM(x.credit), 0) AS credit
                 FROM (
                     SELECT i.accountId, (i.amountMinor + i.lateFeeMinor - i.paidMinor) AS exposure, 0 AS credit
                     FROM ${T.invoice} i WHERE i.accountId IN (${marks}) AND i.status IN ${UNPAID}
                     UNION ALL
                     SELECT s.accountId, 0 AS exposure, s.unallocatedMinor AS credit
                     FROM ${T.settlement} s WHERE s.accountId IN (${marks}) AND s.status = 'completed'
                 ) x
                 GROUP BY x.accountId`,
                [...chunk, ...chunk],
            );
            for (const r of rows ?? []) {
                out.set(Number(r.accountId), { exposureMinor: Number(r.exposure) || 0, creditBalanceMinor: Number(r.credit) || 0 });
            }
        }
        return out;
    }

    /**
     * Accounts of a channel that get a statement for the period: active or
     * suspended, with ledger activity in the period or a non-zero opening
     * balance — the same test `sendStatement` applies (`empty_statement`),
     * moved in front of the per-account work.
     */
    private async statementAccounts(channelId: number, period: StatementPeriod): Promise<number[]> {
        const rows: any[] = await this.db.query(
            `SELECT a.id FROM ${T.account} a
             WHERE a.channelId = ? AND a.status IN ('active','suspended')
               AND (EXISTS (SELECT 1 FROM ${T.ledger} l WHERE l.accountId = a.id AND l.createdAt >= ? AND l.createdAt <= ?)
                    OR COALESCE((SELECT SUM(l2.amountMinor) FROM ${T.ledger} l2 WHERE l2.accountId = a.id AND l2.createdAt < ?), 0) <> 0)
             ORDER BY a.id`,
            [channelId, toSqlDateTime(period.from), toSqlDateTime(period.to), toSqlDateTime(period.from)],
        );
        return (rows ?? []).map(r => Number(r.id));
    }

    private async loadContact(accountId: number): Promise<Contact | null> {
        const rows: any[] = await this.db.query(
            `SELECT a.id, a.channelId, a.customerId, a.status, a.currencyCode, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt,
                    a.termsDays, a.companyName, a.billingEmail, a.holdReason,
                    c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\`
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
                    i.status, i.issuedAt, i.dueAt, i.remindersSent, i.lastFeeAppliedAt, i.orderCode, i.purchaseOrder, i.lineItems, i.lastReminderAt,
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
                lines: parseInvoiceLines(r.lineItems), lastReminderAt: toDate(r.lastReminderAt),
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
        // Fast path: the claimed period on the account row (0.3.2+); the event
        // scan remains for statements sent before the column existed.
        const acc: any[] = await this.db.query(`SELECT lastStatementPeriod FROM ${T.account} WHERE id = ?`, [accountId]);
        const last = acc?.[0]?.lastStatementPeriod ? String(acc[0].lastStatementPeriod) : '';
        if (last && last >= periodLabel) return true;
        const rows: any[] = await this.db.query(
            `SELECT id FROM ${T.event} WHERE accountId = ? AND type = 'statement.sent' AND payload LIKE ? LIMIT 1`,
            [accountId, `%"period":"${periodLabel}"%`],
        );
        return !!rows?.length;
    }

    private async claimStatementPeriod(accountId: number, periodLabel: string): Promise<boolean> {
        const res = await this.db.query(
            `UPDATE ${T.account} SET lastStatementPeriod = ? WHERE id = ? AND (lastStatementPeriod IS NULL OR lastStatementPeriod < ?)`,
            [periodLabel, accountId, periodLabel], { needAffected: true },
        );
        return Number(res?.affectedRows ?? res?.rowCount ?? 1) > 0;
    }

    private async releaseStatementPeriod(accountId: number, periodLabel: string): Promise<void> {
        await this.db.query(
            `UPDATE ${T.account} SET lastStatementPeriod = NULL WHERE id = ? AND lastStatementPeriod = ?`, [accountId, periodLabel],
        ).catch(() => undefined);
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
        zeroLimitNoLimit: bool(raw?.zeroLimitNoLimit),
    };
}

/** How e-mails show a credit limit: "No fixed limit" for £0.00 where the channel says so, else the amount. */
export const NO_FIXED_LIMIT = 'No fixed limit';
function limitText(limitMinor: number, currency: string, cfg: Pick<DunningConfig, 'zeroLimitNoLimit'>): string {
    return isNoLimit(limitMinor, cfg.zeroLimitNoLimit) ? NO_FIXED_LIMIT : formatMinor(limitMinor, currency);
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
/** Heading, layout variant and notice for one kind's HTML version. */
function htmlOptions(kind: EmailKind, vars: EmailVars, cta: { ctaUrl?: string | null; ctaLabel?: string | null }) {
    const overdue = kind === 'reminder_overdue' && vars.daysOverdue
        ? `${vars.invoiceNumber ? `Invoice ${vars.invoiceNumber}` : 'This invoice'} is ${vars.daysOverdue} days overdue.` : null;
    return { ...cta, heading: renderHeading(kind, vars), compact: MERCHANT_KINDS.has(kind), warning: overdue };
}

/** The support address (plugin `email.supportEmail`, else the channel's reply-to) under the text version's sign-off. */
function withSupport(text: string, cfg: DunningConfig): string {
    const support = emailBranding(cfg).supportEmail;
    return support && !text.includes(support) ? `${text}\n${support}` : text;
}

function ctaFor(kind: EmailKind, vars: EmailVars): { ctaUrl?: string; ctaLabel?: string } {
    switch (kind) {
        case 'reminder_before':
        case 'reminder_due':
        case 'reminder_overdue':
        case 'invoice_issued':
            return { ctaUrl: vars.payUrl, ctaLabel: 'View and pay invoice' };
        case 'suspended':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View and pay invoices' };
        case 'statement':
        case 'settlement_received':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View statement' };
        case 'application_approved':
            return { ctaUrl: vars.statementUrl, ctaLabel: 'View your credit account' };
        case 'invitation':
            return { ctaUrl: vars.acceptUrl, ctaLabel: 'Accept invitation' };
        case 'member_added':
            return { ctaUrl: vars.accountUrl, ctaLabel: 'View the account' };
        case 'member_invited':
            return { ctaUrl: vars.accountUrl, ctaLabel: 'Review the invitation' };
        case 'plan_created':
            return { ctaUrl: vars.payUrl, ctaLabel: 'View invoice & plan' };
        case 'tier_changed':
            return { ctaUrl: vars.accountUrl, ctaLabel: 'View your rewards' };
        default:
            return {};
    }
}

/** `YYYY-MM-DD HH:MM:SS` in UTC — accepted by MariaDB DATETIME and Postgres TIMESTAMP. */
function toSqlDateTime(d: Date): string {
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** `30 September 2026` (UTC). */
function longDate(d: Date): string {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
