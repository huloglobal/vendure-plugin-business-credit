// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import {
    ChannelService, Customer, CustomerEvent, EventBus, HistoryService, isGraphQlErrorResult, Logger, NativeAuthenticationMethod, Order, RequestContext,
    RequestContextService, TransactionalConnection, User, UserService, VerificationTokenGenerator,
} from '@vendure/core';

import { withDbLock } from '../db-lock';
import { addDays } from '../money';

import {
    ACCOUNT_STATUSES, AccountStatus, ApplicationStatus, ensureBusinessCreditSchema, INVITATION_STATUSES, InvitationStatus, MemberRole, T,
} from '../schema';
import { hasPremium, noteLocked } from '../runtime';
import { ConfigService } from './config.service';
import {
    computeAvailability, daysPastDue, decideCredit, effectiveLimit, invoiceBalance, invoiceDueDate, InvoiceLike, InvoiceLineError, isInvoiceOverdue, isNoLimit,
    normaliseInvoiceLines, OPEN_INVOICE_STATUSES, OVERRIDABLE_CREDIT_REASONS, parseInvoiceLines, summariseInvoices,
} from './credit-math';
import { BusinessCreditEvent, EventRowInput, PUBLISHED_EVENT_TYPES, writeEventRow, writeEventRows } from './events';
import {
    buildAcceptUrl, canAcceptInvitation, customerNameParts, effectiveInvitationStatus, evaluateAutoApproval, generateInvitationToken, initialReviewAt,
    invitationExpiry, isInvitationTokenShape, isPlainEmailAddress, isReviewDue, maskEmail, nextReviewAt,
} from './rules';
import {
    AcceptInvitationInput, AccountRow, AddMemberInput, AdjustLimitInput, ApplicationRow, ApproveApplicationInput, Availability,
    BusinessCreditError, CreateAccountInput, CreateInvitationInput, CustomerSearchRow, Dashboard, EventRow, InvitationRow, InvoiceRow,
    LimitChangeRow, ListAccountsParams, ListInvitationsParams, MemberInvitation, MemberRow, Paged, PublicInvitation, RaiseInvoiceInput, ResolvedAccount,
    SubmitApplicationInput, UpdateAccountPatch,
} from './types';

const loggerCtx = 'BusinessCredit';

// ── Row helpers ─────────────────────────────────────────────────────────
function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC — accepted by MariaDB DATETIME(3) and Postgres TIMESTAMP. */
function toSqlDateTime(d: Date): string {
    return d.toISOString().slice(0, 23).replace('T', ' ');
}

function numOrNull(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function strOrNull(v: unknown, max: number): string | null {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
}

function intIn(v: unknown, min: number, max: number, fallback: number): number {
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function money(v: unknown): number {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? n : 0;
}

function parseJson<Tv>(raw: unknown, fallback: Tv): Tv {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw === 'object') return raw as Tv;
    try { return JSON.parse(String(raw)) as Tv; } catch { return fallback; }
}

function customerName(first: unknown, last: unknown, fallback = ''): string {
    const n = [first, last].filter(Boolean).map(String).join(' ').trim();
    return n || fallback;
}

function pageParams(page?: number, pageSize?: number): { page: number; pageSize: number; offset: number } {
    const p = Math.max(1, Math.floor(Number(page) || 1));
    const ps = Math.min(200, Math.max(1, Math.floor(Number(pageSize) || 50)));
    return { page: p, pageSize: ps, offset: (p - 1) * ps };
}

const ACCOUNT_SELECT = `a.*, c.\`firstName\` AS customerFirstName, c.\`lastName\` AS customerLastName, c.\`emailAddress\` AS customerEmail`;
const ACCOUNT_FROM = `${T.account} a LEFT JOIN customer c ON c.id = a.customerId`;
const MEMBER_SELECT = `m.*, c.\`firstName\` AS customerFirstName, c.\`lastName\` AS customerLastName, c.\`emailAddress\` AS customerEmail`;
const MEMBER_FROM = `${T.member} m LEFT JOIN customer c ON c.id = m.customerId`;
/** Order states that count as "settled" for the auto-approval rule. */
const SETTLED_ORDER_STATES = ['PaymentSettled', 'Shipped', 'PartiallyShipped', 'Delivered'];

interface CustomerLite { id: number; firstName: string; lastName: string; emailAddress: string }

interface OpenInvoiceLite extends InvoiceLike {
    id: number;
    accountId: number;
    invoiceNumber: string;
    graceDays: number;
}

/**
 * Accounts, limits, applications, invoice issue side and the audit log.
 * Raw SQL via the licence-SDK dialect adapter; no TypeORM entities (the
 * hosts run with plugin migrations off).
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class AccountsService implements OnModuleInit {
    constructor(
        private connection: TransactionalConnection,
        private configService: ConfigService,
        private eventBus: EventBus,
        // Vendure core, for approvals of businesses that applied without registering (customerForApproval).
        private userService: UserService,
        private channelService: ChannelService,
        private historyService: HistoryService,
        private requestContextService: RequestContextService,
        private verificationTokenGenerator: VerificationTokenGenerator,
    ) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    /**
     * Run `fn` while holding a cross-process lock on one account, so the
     * limit check and the invoice insert for two simultaneous orders on the
     * same account cannot interleave. Waits up to `waitSeconds`; a lock held
     * that long elsewhere raises `account_busy` (409).
     */
    async withAccountLock<R>(accountId: number, fn: () => Promise<R>, waitSeconds = 10): Promise<R> {
        const r = await withDbLock(this.connection.rawConnection, `account:${Number(accountId)}`, fn, waitSeconds);
        if (!r.acquired) throw new BusinessCreditError(409, 'account_busy', 'Another order on this account is being processed — please try again');
        return r.result as R;
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e.message}`, loggerCtx);
        }
    }

    // ── Mapping ─────────────────────────────────────────────────────────
    private baseAccount(row: any): Omit<AccountRow, 'exposureMinor' | 'creditBalanceMinor' | 'effectiveLimitMinor' | 'availableMinor' | 'noLimit' | 'overdueMinor' | 'oldestOverdueDays' | 'openInvoiceCount' | 'reviewDue'> {
        return {
            id: Number(row.id),
            channelId: Number(row.channelId),
            customerId: Number(row.customerId),
            status: String(row.status) as AccountStatus,
            currencyCode: String(row.currencyCode || 'GBP'),
            creditLimitMinor: money(row.creditLimitMinor),
            tempLimitMinor: numOrNull(row.tempLimitMinor),
            tempLimitExpiresAt: toIso(row.tempLimitExpiresAt),
            termsDays: Number(row.termsDays ?? 30),
            graceDays: Number(row.graceDays || 0),
            requirePurchaseOrder: !!Number(row.requirePurchaseOrder || 0),
            companyName: row.companyName ?? null,
            companyNumber: row.companyNumber ?? null,
            vatNumber: row.vatNumber ?? null,
            billingEmail: row.billingEmail ?? null,
            accountRef: row.accountRef ?? null,
            notes: row.notes ?? null,
            holdReason: row.holdReason ?? null,
            suspendedAt: toIso(row.suspendedAt),
            approvedAt: toIso(row.approvedAt),
            approvedBy: row.approvedBy ?? null,
            closedAt: toIso(row.closedAt),
            reviewAt: toIso(row.reviewAt),
            reviewNote: row.reviewNote ?? null,
            createdAt: toIso(row.createdAt) || '',
            updatedAt: toIso(row.updatedAt) || '',
            customerFirstName: row.customerFirstName ?? null,
            customerLastName: row.customerLastName ?? null,
            customerName: customerName(row.customerFirstName, row.customerLastName, row.companyName || row.customerEmail || ''),
            customerEmail: row.customerEmail ?? null,
        };
    }

    rowToInvoice(row: any, now: Date = new Date()): InvoiceRow {
        const inv = {
            id: Number(row.id),
            accountId: Number(row.accountId),
            channelId: Number(row.channelId),
            customerId: Number(row.customerId),
            orderId: numOrNull(row.orderId),
            orderCode: row.orderCode ?? null,
            invoiceNumber: String(row.invoiceNumber),
            currencyCode: String(row.currencyCode || 'GBP'),
            amountMinor: money(row.amountMinor),
            paidMinor: money(row.paidMinor),
            lateFeeMinor: money(row.lateFeeMinor),
            status: String(row.status) as InvoiceRow['status'],
            issuedAt: toIso(row.issuedAt) || '',
            dueAt: toIso(row.dueAt) || '',
            paidAt: toIso(row.paidAt),
            purchaseOrder: row.purchaseOrder ?? null,
            remindersSent: parseJson<number[]>(row.remindersSent, []),
            lastReminderAt: toIso(row.lastReminderAt),
            lastFeeAppliedAt: toIso(row.lastFeeAppliedAt),
            payLinkRef: row.payLinkRef ?? null,
            notes: row.notes ?? null,
            source: (row.orderId === null || row.orderId === undefined ? 'manual' : 'order') as 'manual' | 'order',
            lines: parseInvoiceLines(row.lineItems),
            createdAt: toIso(row.createdAt) || '',
            updatedAt: toIso(row.updatedAt) || '',
        };
        return {
            ...inv,
            balanceMinor: invoiceBalance(inv),
            daysOverdue: OPEN_INVOICE_STATUSES.includes(inv.status) ? daysPastDue(inv, now) : 0,
        };
    }

    private rowToApplication(row: any): ApplicationRow {
        return {
            id: Number(row.id),
            channelId: Number(row.channelId),
            customerId: numOrNull(row.customerId),
            email: String(row.email || ''),
            companyName: String(row.companyName || ''),
            companyNumber: row.companyNumber ?? null,
            vatNumber: row.vatNumber ?? null,
            contactName: row.contactName ?? null,
            phone: row.phone ?? null,
            website: row.website ?? null,
            requestedLimitMinor: money(row.requestedLimitMinor),
            requestedTermsDays: Number(row.requestedTermsDays ?? 30),
            currencyCode: String(row.currencyCode || 'GBP'),
            tradingSince: row.tradingSince ?? null,
            tradeReferences: row.tradeReferences ?? null,
            message: row.message ?? null,
            status: String(row.status) as ApplicationStatus,
            decisionNote: row.decisionNote ?? null,
            decidedBy: row.decidedBy ?? null,
            decidedAt: toIso(row.decidedAt),
            accountId: numOrNull(row.accountId),
            ip: row.ip ?? null,
            createdAt: toIso(row.createdAt) || '',
            updatedAt: toIso(row.updatedAt) || '',
        };
    }

    private rowToLimitChange(row: any): LimitChangeRow {
        return {
            id: Number(row.id),
            accountId: Number(row.accountId),
            oldLimitMinor: money(row.oldLimitMinor),
            newLimitMinor: money(row.newLimitMinor),
            kind: String(row.kind) as LimitChangeRow['kind'],
            expiresAt: toIso(row.expiresAt),
            reason: row.reason ?? null,
            actorId: numOrNull(row.actorId),
            actorName: row.actorName ?? null,
            createdAt: toIso(row.createdAt) || '',
        };
    }

    private rowToEvent(row: any): EventRow {
        return {
            id: Number(row.id),
            channelId: Number(row.channelId),
            accountId: numOrNull(row.accountId),
            type: String(row.type),
            payload: parseJson<Record<string, unknown> | null>(row.payload, null),
            actorName: row.actorName ?? null,
            createdAt: toIso(row.createdAt) || '',
        };
    }

    // ── Enrichment ──────────────────────────────────────────────────────
    /** Open invoices (with the account's grace) for a set of accounts. */
    private async openInvoicesFor(accountIds: number[]): Promise<Map<number, OpenInvoiceLite[]>> {
        const map = new Map<number, OpenInvoiceLite[]>();
        if (!accountIds.length) return map;
        const ph = accountIds.map(() => '?').join(', ');
        const rows: any[] = await this.db.query(
            `SELECT i.id, i.accountId, i.invoiceNumber, i.amountMinor, i.paidMinor, i.lateFeeMinor, i.status, i.dueAt, a.graceDays
             FROM ${T.invoice} i JOIN ${T.account} a ON a.id = i.accountId
             WHERE i.accountId IN (${ph}) AND i.status IN ('open', 'part_paid', 'overdue')`,
            accountIds,
        );
        for (const r of rows ?? []) {
            const id = Number(r.accountId);
            const list = map.get(id) || [];
            list.push({
                id: Number(r.id), accountId: id, invoiceNumber: String(r.invoiceNumber),
                amountMinor: money(r.amountMinor), paidMinor: money(r.paidMinor), lateFeeMinor: money(r.lateFeeMinor),
                status: String(r.status), dueAt: r.dueAt, graceDays: Number(r.graceDays || 0),
            });
            map.set(id, list);
        }
        return map;
    }

    /** Per channel of the rows: does a £0.00 limit mean no fixed limit there (config `zeroLimitNoLimit`, cached 15 s)? */
    private async zeroLimitRules(rows: any[]): Promise<Map<number, boolean>> {
        const map = new Map<number, boolean>();
        for (const channelId of new Set(rows.map(r => Number(r.channelId)).filter(Boolean))) {
            try {
                map.set(channelId, !!(await this.configService.getConfig(channelId)).zeroLimitNoLimit);
            } catch {
                map.set(channelId, false);
            }
        }
        return map;
    }

    /** Unallocated money from completed settlements, per account. */
    private async creditBalancesFor(accountIds: number[]): Promise<Map<number, number>> {
        const map = new Map<number, number>();
        if (!accountIds.length) return map;
        const ph = accountIds.map(() => '?').join(', ');
        const rows: any[] = await this.db.query(
            `SELECT accountId, SUM(unallocatedMinor) AS credit FROM ${T.settlement}
             WHERE accountId IN (${ph}) AND status = 'completed' GROUP BY accountId`,
            accountIds,
        ).catch(() => []);
        for (const r of rows ?? []) map.set(Number(r.accountId), money(r.credit));
        return map;
    }

    private async enrich(rows: any[], now: Date = new Date()): Promise<AccountRow[]> {
        const ids = rows.map(r => Number(r.id));
        const [invoices, credits, zeroMeansNoLimit] = await Promise.all([this.openInvoicesFor(ids), this.creditBalancesFor(ids), this.zeroLimitRules(rows)]);
        return rows.map(r => {
            const base = this.baseAccount(r);
            const summary = summariseInvoices(invoices.get(base.id) || [], base.graceDays, now);
            const creditBalanceMinor = credits.get(base.id) || 0;
            const eff = effectiveLimit(base.creditLimitMinor, base.tempLimitMinor, base.tempLimitExpiresAt, now);
            return {
                ...base,
                exposureMinor: summary.exposureMinor,
                creditBalanceMinor,
                effectiveLimitMinor: eff,
                availableMinor: Math.max(0, eff - summary.exposureMinor + creditBalanceMinor),
                noLimit: isNoLimit(eff, zeroMeansNoLimit.get(base.channelId)),
                overdueMinor: summary.overdueMinor,
                oldestOverdueDays: summary.oldestOverdueDays,
                openInvoiceCount: summary.openCount,
                reviewDue: isReviewDue(base.reviewAt, base.status, now),
            };
        });
    }

    private rowToMember(row: any): MemberRow {
        return {
            id: Number(row.id),
            accountId: Number(row.accountId),
            customerId: Number(row.customerId),
            role: String(row.role) as MemberRole,
            status: String(row.status || 'active') === 'pending' ? 'pending' : 'active',
            addedBy: row.addedBy ?? null,
            createdAt: toIso(row.createdAt) || '',
            customerFirstName: row.customerFirstName ?? null,
            customerLastName: row.customerLastName ?? null,
            customerName: customerName(row.customerFirstName, row.customerLastName, row.customerEmail || ''),
            customerEmail: row.customerEmail ?? null,
        };
    }

    private rowToInvitation(row: any, storefrontBaseUrl: string, now: Date = new Date()): InvitationRow {
        const token = String(row.token || '');
        return {
            id: Number(row.id),
            channelId: Number(row.channelId),
            email: String(row.email || ''),
            customerId: numOrNull(row.customerId),
            token,
            creditLimitMinor: money(row.creditLimitMinor),
            termsDays: Number(row.termsDays ?? 30),
            currencyCode: String(row.currencyCode || 'GBP'),
            companyName: row.companyName ?? null,
            message: row.message ?? null,
            status: effectiveInvitationStatus({ status: String(row.status), expiresAt: row.expiresAt }, now),
            expiresAt: toIso(row.expiresAt) || '',
            acceptedAt: toIso(row.acceptedAt),
            accountId: numOrNull(row.accountId),
            sentCount: Number(row.sentCount || 0),
            lastSentAt: toIso(row.lastSentAt),
            createdBy: row.createdBy ?? null,
            createdAt: toIso(row.createdAt) || '',
            updatedAt: toIso(row.updatedAt) || '',
            acceptUrl: buildAcceptUrl(storefrontBaseUrl, token),
        };
    }

    // ── Accounts: read ──────────────────────────────────────────────────
    /**
     * The channel a record belongs to, for the admin routes' channel check;
     * `null` when there is no such record (the route then answers its usual 404).
     */
    async channelOfRecord(kind: 'account' | 'application' | 'invoice' | 'settlement' | 'invitation' | 'plan', id: number): Promise<number | null> {
        const table = ({
            account: T.account, application: T.application, invoice: T.invoice,
            settlement: T.settlement, invitation: T.invitation, plan: T.plan,
        } as const)[kind];
        const n = Number(id);
        if (!table || !Number.isInteger(n) || n <= 0) return null;
        const rows: any[] = await this.db.query(`SELECT channelId FROM ${table} WHERE id = ?`, [n]);
        return rows?.length ? Number(rows[0].channelId) : null;
    }

    async getAccount(id: number): Promise<AccountRow | null> {
        const rows = await this.db.query(`SELECT ${ACCOUNT_SELECT} FROM ${ACCOUNT_FROM} WHERE a.id = ?`, [Number(id)]);
        if (!rows?.length) return null;
        const [acc] = await this.enrich(rows);
        return acc;
    }

    private async requireAccount(id: number): Promise<AccountRow> {
        const acc = await this.getAccount(id);
        if (!acc) throw new BusinessCreditError(404, 'account_not_found', `Account ${id} not found`);
        return acc;
    }

    async getAccountForCustomer(channelId: number, customerId: number): Promise<AccountRow | null> {
        const rows = await this.db.query(
            `SELECT ${ACCOUNT_SELECT} FROM ${ACCOUNT_FROM} WHERE a.channelId = ? AND a.customerId = ?`,
            [Number(channelId), Number(customerId)],
        );
        if (!rows?.length) return null;
        const [acc] = await this.enrich(rows);
        return acc;
    }

    async listAccounts(params: ListAccountsParams = {}): Promise<Paged<AccountRow>> {
        const { page, pageSize, offset } = pageParams(params.page, params.pageSize);
        const where: string[] = [];
        const sqlParams: any[] = [];
        if (params.channelId) { where.push('a.channelId = ?'); sqlParams.push(Number(params.channelId)); }
        if (params.status && params.status !== 'all' && ACCOUNT_STATUSES.includes(params.status)) {
            where.push('a.status = ?'); sqlParams.push(params.status);
        }
        const search = String(params.search || '').trim().toLowerCase();
        if (search) {
            const like = `%${search}%`;
            where.push(`(LOWER(COALESCE(a.companyName, '')) LIKE ? OR LOWER(COALESCE(a.accountRef, '')) LIKE ? OR LOWER(COALESCE(c.\`emailAddress\`, '')) LIKE ?
                OR LOWER(CONCAT(COALESCE(c.\`firstName\`, ''), ' ', COALESCE(c.\`lastName\`, ''))) LIKE ? OR LOWER(COALESCE(a.billingEmail, '')) LIKE ?)`);
            sqlParams.push(like, like, like, like, like);
        }
        if (params.overdueOnly) {
            // Grace is applied in JS below; this prefilter only avoids loading accounts with nothing past due at all.
            where.push(`EXISTS (SELECT 1 FROM ${T.invoice} i WHERE i.accountId = a.id AND (i.status = 'overdue'
                OR (i.status IN ('open', 'part_paid') AND i.dueAt < NOW(3))))`);
        }
        if (params.reviewDueOnly) {
            where.push(`a.reviewAt IS NOT NULL AND a.reviewAt <= ? AND a.status <> 'closed'`);
            sqlParams.push(toSqlDateTime(new Date()));
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

        if (params.overdueOnly) {
            // Overdue needs the grace-aware maths, so enrich first and page in memory (credit accounts number in the hundreds, not millions).
            const rows: any[] = await this.db.query(
                `SELECT ${ACCOUNT_SELECT} FROM ${ACCOUNT_FROM} ${whereSql} ORDER BY a.createdAt DESC LIMIT 5000`, sqlParams,
            );
            const all = (await this.enrich(rows ?? [])).filter(a => a.overdueMinor > 0);
            all.sort((x, y) => y.oldestOverdueDays - x.oldestOverdueDays || y.overdueMinor - x.overdueMinor);
            return { items: all.slice(offset, offset + pageSize), total: all.length, page, pageSize };
        }
        const [countRow] = await this.db.query(`SELECT COUNT(*) AS n FROM ${ACCOUNT_FROM} ${whereSql}`, sqlParams);
        const rows: any[] = await this.db.query(
            `SELECT ${ACCOUNT_SELECT} FROM ${ACCOUNT_FROM} ${whereSql} ORDER BY a.createdAt DESC LIMIT ${pageSize} OFFSET ${offset}`, sqlParams,
        );
        return { items: await this.enrich(rows ?? []), total: Number(countRow?.n || 0), page, pageSize };
    }

    async availability(accountId: number, now: Date = new Date()): Promise<Availability> {
        const acc = await this.requireAccount(accountId);
        return this.availabilityFor(acc, now);
    }

    /** Availability from an already-enriched row (no extra queries). */
    availabilityFor(acc: AccountRow, now: Date = new Date()): Availability {
        // The enriched row already has the sums; feed them through the same pure function as the tests use.
        const base = computeAvailability({
            accountId: acc.id, status: acc.status, currencyCode: acc.currencyCode, creditLimitMinor: acc.creditLimitMinor,
            tempLimitMinor: acc.tempLimitMinor, tempLimitExpiresAt: acc.tempLimitExpiresAt, termsDays: acc.termsDays, graceDays: acc.graceDays,
            requirePurchaseOrder: acc.requirePurchaseOrder, invoices: [], creditBalanceMinor: acc.creditBalanceMinor,
        }, now);
        return {
            ...base,
            exposureMinor: acc.exposureMinor,
            overdueMinor: acc.overdueMinor,
            oldestOverdueDays: acc.oldestOverdueDays,
            overdueHold: acc.overdueMinor > 0,
            availableMinor: acc.availableMinor,
            noLimit: !!acc.noLimit,
        };
    }

    // ── Accounts: write ─────────────────────────────────────────────────
    private async customerById(customerId: number): Promise<CustomerLite | null> {
        const rows = await this.db.query(
            `SELECT id, \`firstName\`, \`lastName\`, \`emailAddress\` FROM customer WHERE id = ? AND \`deletedAt\` IS NULL`, [Number(customerId)],
        );
        if (!rows?.length) return null;
        const r = rows[0];
        return { id: Number(r.id), firstName: String(r.firstName || ''), lastName: String(r.lastName || ''), emailAddress: String(r.emailAddress || '') };
    }

    private async customerByEmail(email: string): Promise<CustomerLite | null> {
        const e = String(email || '').trim().toLowerCase();
        if (!e) return null;
        const rows = await this.db.query(
            `SELECT id, \`firstName\`, \`lastName\`, \`emailAddress\` FROM customer WHERE LOWER(\`emailAddress\`) = ? AND \`deletedAt\` IS NULL ORDER BY id DESC LIMIT 1`, [e],
        );
        if (!rows?.length) return null;
        const r = rows[0];
        return { id: Number(r.id), firstName: String(r.firstName || ''), lastName: String(r.lastName || ''), emailAddress: String(r.emailAddress || '') };
    }

    // ── Customers for approvals (applied without registering) ──────────
    /** An admin-API RequestContext bound to the channel (approvals and e-mails run outside a shop request). */
    private async ctxForChannel(channelId: number): Promise<RequestContext> {
        const [ch] = await this.db.query(`SELECT token FROM channel WHERE id = ?`, [Number(channelId)]);
        return this.requestContextService.create({ apiType: 'admin', channelOrToken: ch?.token ? String(ch.token) : undefined });
    }

    /**
     * The customer an approval opens the account for, with a login to use it.
     *
     * A business can apply without registering (a guest application on the
     * storefront, or one an admin keys in). Then there is no customer with the
     * application's e-mail address, or only a guest-checkout customer without
     * a login. The approval creates what is missing: the customer (in the
     * application's channel) and/or a login with no password. So the merchant
     * no longer has to ask them to register first.
     *
     * `needsPassword` is true while that login has no password yet or is
     * unverified. The approval e-mail then carries a one-time link to choose
     * one (`setPasswordToken`); completing it also verifies the login. Nothing
     * here sets a password or publishes an AccountRegistrationEvent, so no
     * "verify your e-mail address" message goes out beside the approval.
     * Using the account at checkout still needs the customer signed in.
     */
    private async customerForApproval(app: ApplicationRow): Promise<{ customer: CustomerLite; created: boolean; loginCreated: boolean; needsPassword: boolean }> {
        if (app.customerId) {
            const applicant = await this.customerById(app.customerId);
            if (!applicant) throw new BusinessCreditError(409, 'no_customer', `The customer who applied (#${app.customerId}) no longer exists`);
            return { customer: applicant, created: false, ...(await this.ensureLogin(app.channelId, applicant)) };
        }
        const existing = await this.customerByEmail(app.email);
        if (existing) return { customer: existing, created: false, ...(await this.ensureLogin(app.channelId, existing)) };
        return { customer: await this.createCustomerForApplication(app), created: true, loginCreated: true, needsPassword: true };
    }

    /** New customer + login (no password) for an application nobody has registered for. */
    private async createCustomerForApplication(app: ApplicationRow): Promise<CustomerLite> {
        const email = String(app.email || '').trim().toLowerCase();
        if (!isPlainEmailAddress(email)) {
            throw new BusinessCreditError(409, 'no_customer', `${app.email} is not an e-mail address a customer account can be opened for`);
        }
        const { title, firstName, lastName } = customerNameParts(app.contactName, app.companyName);
        const ctx = await this.ctxForChannel(app.channelId);
        const saved = await this.connection.withTransaction(ctx, async tx => {
            if (await this.userService.getUserByEmailAddress(tx, email, 'customer')) {
                throw new BusinessCreditError(409, 'login_conflict', `A customer login for ${email} already exists without a customer record; fix the customer in Vendure, then approve`);
            }
            const user = await this.userService.createCustomerUser(tx, email);
            if (isGraphQlErrorResult(user)) throw new BusinessCreditError(409, 'login_failed', `Could not create a login for ${email}: ${user.message}`);
            const customer = new Customer({ emailAddress: email, firstName, lastName, title: title ?? undefined, phoneNumber: app.phone || undefined });
            customer.user = user;
            await this.channelService.assignToCurrentChannel(customer, tx);
            const row = await this.connection.getRepository(tx, Customer).save(customer);
            await this.customerNote(tx, row.id, `Customer created by Business Credit when credit application #${app.id} (${app.companyName}) was approved — they applied without registering. The approval e-mail has a link to choose a password.`);
            return row;
        });
        await this.eventBus.publish(new CustomerEvent(ctx, saved, 'created', { emailAddress: email, firstName, lastName, title, phoneNumber: app.phone || undefined } as any));
        Logger.info(`Credit application #${app.id}: created customer #${saved.id} for ${email} (applied without registering)`, loggerCtx);
        return { id: Number(saved.id), firstName, lastName, emailAddress: email };
    }

    /**
     * Gives an existing customer a login if they have none (a guest-checkout
     * customer), and reports whether their login still needs a password. A
     * customer whose only login is not Vendure's native one (e.g. single sign-on)
     * keeps signing in that way: no password link.
     */
    private async ensureLogin(channelId: number, customer: CustomerLite): Promise<{ loginCreated: boolean; needsPassword: boolean }> {
        const ctx = await this.ctxForChannel(channelId);
        return this.connection.withTransaction(ctx, async tx => {
            const repo = this.connection.getRepository(tx, Customer);
            const entity = await repo.findOne({ where: { id: customer.id }, relations: { user: true } });
            if (!entity) throw new BusinessCreditError(409, 'no_customer', `Customer #${customer.id} no longer exists`);
            if (!entity.user) {
                const email = String(entity.emailAddress || '').trim().toLowerCase();
                if (!isPlainEmailAddress(email)) throw new BusinessCreditError(409, 'no_customer', `Customer #${customer.id} has no usable e-mail address for a login`);
                if (await this.userService.getUserByEmailAddress(tx, email, 'customer')) {
                    throw new BusinessCreditError(409, 'login_conflict', `Another customer record already has a login for ${email}; merge the customers in Vendure, then approve`);
                }
                const user = await this.userService.createCustomerUser(tx, email);
                if (isGraphQlErrorResult(user)) throw new BusinessCreditError(409, 'login_failed', `Could not create a login for ${email}: ${user.message}`);
                entity.user = user;
                await repo.save(entity, { reload: false });
                await this.customerNote(tx, entity.id, 'Login created by Business Credit when their credit application was approved (they had only checked out as a guest). The approval e-mail has a link to choose a password.');
                Logger.info(`Created a login for guest-checkout customer #${entity.id} (${email}) on credit approval`, loggerCtx);
                return { loginCreated: true, needsPassword: true };
            }
            const user = await this.connection.getRepository(tx, User).createQueryBuilder('user')
                .leftJoinAndSelect('user.authenticationMethods', 'aums')
                .addSelect('aums.passwordHash')
                .where('user.id = :id', { id: entity.user.id })
                .getOne();
            const native = user?.getNativeAuthenticationMethod(false);
            return { loginCreated: false, needsPassword: !!native && (!native.passwordHash || user?.verified === false) };
        });
    }

    /** A note in the customer's history in the Vendure admin. Never throws. */
    private async customerNote(ctx: RequestContext, customerId: number | string, note: string): Promise<void> {
        try {
            await this.historyService.createHistoryEntryForCustomer({ ctx, customerId, type: 'CUSTOMER_NOTE' as any, data: { note } });
        } catch (e: any) {
            Logger.warn(`Could not add a history note to customer #${customerId}: ${e.message}`, loggerCtx);
        }
    }

    /**
     * A one-time token for the storefront's password-reset page, so a customer
     * whose login has no password yet (see `customerForApproval`) can choose
     * one. It is Vendure's own reset token, set on that customer's login by id:
     * single use, expires after the host's `authOptions.verificationTokenDuration`,
     * and completing the reset also verifies the login. Sends nothing. Null
     * when the customer has no native login. Never stored outside Vendure's
     * own column (not in events or logs).
     */
    async setPasswordToken(channelId: number, customerId: number): Promise<string | null> {
        const ctx = await this.ctxForChannel(channelId);
        const customer = await this.connection.getRepository(ctx, Customer).findOne({ where: { id: Number(customerId) }, relations: { user: true } });
        if (!customer?.user) return null;
        const user = await this.connection.getRepository(ctx, User).findOne({ where: { id: customer.user.id }, relations: { authenticationMethods: true } });
        const native = user?.getNativeAuthenticationMethod(false);
        if (!native) return null;
        native.passwordResetToken = await this.verificationTokenGenerator.generateVerificationToken(ctx);
        await this.connection.getRepository(ctx, NativeAuthenticationMethod).save(native, { reload: false });
        return native.passwordResetToken;
    }

    /** Manual creation by an admin for an existing customer. Status active unless told otherwise. */
    async createAccount(input: CreateAccountInput, actor: string | null): Promise<AccountRow> {
        const channelId = Number(input.channelId);
        const customerId = Number(input.customerId);
        if (!channelId) throw new BusinessCreditError(400, 'bad_channel', 'channelId is required');
        const customer = await this.customerById(customerId);
        if (!customer) throw new BusinessCreditError(409, 'no_customer', `Customer ${customerId} does not exist`);
        const existing = await this.getAccountForCustomer(channelId, customerId);
        if (existing) throw new BusinessCreditError(409, 'account_exists', 'This customer already has a credit account in this channel', { accountId: existing.id });

        const cfg = await this.configService.getConfig(channelId);
        const status: AccountStatus = input.status && ACCOUNT_STATUSES.includes(input.status) ? input.status : 'active';
        const creditLimitMinor = Math.max(0, money(input.creditLimitMinor ?? cfg.defaultLimitMinor));
        const termsDays = intIn(input.termsDays ?? cfg.defaultTermsDays, 0, 365, cfg.defaultTermsDays);
        const graceDays = intIn(input.graceDays ?? cfg.graceDays, 0, 365, cfg.graceDays);
        const requirePo = input.requirePurchaseOrder ?? cfg.requirePurchaseOrder;
        const currency = String(input.currencyCode || cfg.currencyCode || 'GBP').toUpperCase().slice(0, 8);
        // The first credit review falls one cycle after approval; pending accounts get theirs on activation.
        const reviewAt = status === 'active' ? initialReviewAt(new Date(), cfg.reviewEveryMonths) : null;
        const res = await this.db.query(
            `INSERT INTO ${T.account} (channelId, customerId, status, currencyCode, creditLimitMinor, termsDays, graceDays, requirePurchaseOrder,
                companyName, companyNumber, vatNumber, billingEmail, notes, approvedAt, approvedBy, reviewAt, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${status === 'active' ? 'NOW(3)' : 'NULL'}, ?, ?, NOW(3), NOW(3))`,
            [channelId, customerId, status, currency, creditLimitMinor, termsDays, graceDays, requirePo ? 1 : 0,
             strOrNull(input.companyName, 191), strOrNull(input.companyNumber, 64), strOrNull(input.vatNumber, 64),
             strOrNull(input.billingEmail, 191)?.toLowerCase() ?? null, strOrNull(input.notes, 4000), status === 'active' ? actor : null,
             reviewAt ? toSqlDateTime(reviewAt) : null],
            { needInsertId: true },
        );
        const id = Number(res.insertId);
        const accountRef = `BC-${String(id).padStart(6, '0')}`;
        await this.db.query(`UPDATE ${T.account} SET accountRef = ? WHERE id = ?`, [accountRef, id]);
        await this.logEvent(channelId, id, 'account.created', {
            customerId, customerEmail: customer.emailAddress, customerName: customerName(customer.firstName, customer.lastName), status,
            creditLimitMinor, termsDays, currencyCode: currency, accountRef, companyName: strOrNull(input.companyName, 191),
            reviewAt: reviewAt ? reviewAt.toISOString() : null, approvedBy: status === 'active' ? actor : null, businessName: cfg.businessName,
            notifyEmail: cfg.notifyEmail,
        }, actor);
        if (creditLimitMinor > 0) {
            await this.db.query(
                `INSERT INTO ${T.limitChange} (accountId, oldLimitMinor, newLimitMinor, kind, reason, actorName, createdAt)
                 VALUES (?, 0, ?, 'permanent', ?, ?, NOW(3))`,
                [id, creditLimitMinor, 'Account created', actor],
            );
            await this.logEvent(channelId, id, 'account.limit_changed', {
                oldLimitMinor: 0, newLimitMinor: creditLimitMinor, kind: 'permanent', reason: 'Account created',
                customerEmail: customer.emailAddress, customerName: customerName(customer.firstName, customer.lastName), currencyCode: currency,
            }, actor);
        }
        Logger.info(`Credit account ${accountRef} created for customer ${customerId} (channel ${channelId})`, loggerCtx);
        return this.requireAccount(id);
    }

    /** Terms, PO flag, company fields, billing email, notes. Limits and status have their own methods. */
    async updateAccount(id: number, patch: UpdateAccountPatch, actor: string | null): Promise<AccountRow> {
        const acc = await this.requireAccount(id);
        const p: any = patch || {};
        const sets: string[] = [];
        const params: any[] = [];
        const changed: Record<string, unknown> = {};
        const set = (col: string, value: any) => { sets.push(`${col} = ?`); params.push(value); changed[col] = value; };
        if (p.termsDays !== undefined) set('termsDays', intIn(p.termsDays, 0, 365, acc.termsDays));
        if (p.graceDays !== undefined) set('graceDays', intIn(p.graceDays, 0, 365, acc.graceDays));
        if (p.requirePurchaseOrder !== undefined) set('requirePurchaseOrder', p.requirePurchaseOrder ? 1 : 0);
        if (p.currencyCode !== undefined && p.currencyCode) set('currencyCode', String(p.currencyCode).toUpperCase().slice(0, 8));
        if (p.companyName !== undefined) set('companyName', strOrNull(p.companyName, 191));
        if (p.companyNumber !== undefined) set('companyNumber', strOrNull(p.companyNumber, 64));
        if (p.vatNumber !== undefined) set('vatNumber', strOrNull(p.vatNumber, 64));
        if (p.billingEmail !== undefined) set('billingEmail', strOrNull(p.billingEmail, 191)?.toLowerCase() ?? null);
        if (p.notes !== undefined) set('notes', strOrNull(p.notes, 4000));
        if (!sets.length) return acc;
        sets.push('updatedAt = NOW(3)');
        params.push(acc.id);
        await this.db.query(`UPDATE ${T.account} SET ${sets.join(', ')} WHERE id = ?`, params);
        await this.logEvent(acc.channelId, acc.id, 'account.updated', { changed }, actor);
        return this.requireAccount(acc.id);
    }

    /** Suspend / reactivate / close. Closing needs zero exposure. */
    async setStatus(id: number, status: AccountStatus, reason: string | null | undefined, actor: string | null): Promise<AccountRow> {
        const acc = await this.requireAccount(id);
        if (!['active', 'suspended', 'closed'].includes(status)) throw new BusinessCreditError(400, 'bad_status', `Cannot set status ${status}`);
        if (acc.status === status) return acc;
        if (acc.status === 'closed') throw new BusinessCreditError(409, 'account_closed', 'A closed account cannot change status');
        const why = strOrNull(reason, 255);
        if (status === 'closed') {
            if (acc.exposureMinor > 0) {
                throw new BusinessCreditError(409, 'exposure_outstanding', 'The account still has open invoices', { exposureMinor: acc.exposureMinor });
            }
            if (acc.creditBalanceMinor > 0) {
                throw new BusinessCreditError(409, 'credit_held', 'The account still holds unallocated credit — refund it first', { creditBalanceMinor: acc.creditBalanceMinor });
            }
            await this.db.query(
                `UPDATE ${T.account} SET status = 'closed', holdReason = ?, closedAt = NOW(3), tempLimitMinor = NULL, tempLimitExpiresAt = NULL, updatedAt = NOW(3) WHERE id = ?`,
                [why, acc.id],
            );
            await this.logEvent(acc.channelId, acc.id, 'account.closed', { reason: why, customerEmail: acc.customerEmail }, actor);
        } else if (status === 'suspended') {
            await this.db.query(
                `UPDATE ${T.account} SET status = 'suspended', holdReason = ?, suspendedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`, [why, acc.id],
            );
            await this.logEvent(acc.channelId, acc.id, 'account.suspended', {
                reason: why, previousStatus: acc.status, customerEmail: acc.customerEmail, billingEmail: acc.billingEmail,
                customerName: acc.customerName, companyName: acc.companyName, overdueMinor: acc.overdueMinor, currencyCode: acc.currencyCode,
            }, actor);
        } else {
            const wasPending = acc.status === 'pending';
            let firstReview: Date | null = null;
            if (!acc.reviewAt) {
                try { firstReview = initialReviewAt(new Date(), (await this.configService.getConfig(acc.channelId)).reviewEveryMonths); } catch { /* reviews off */ }
            }
            await this.db.query(
                `UPDATE ${T.account} SET status = 'active', holdReason = NULL, suspendedAt = NULL,
                    approvedAt = COALESCE(approvedAt, NOW(3)), approvedBy = COALESCE(approvedBy, ?), reviewAt = COALESCE(reviewAt, ?), updatedAt = NOW(3) WHERE id = ?`,
                [actor, firstReview ? toSqlDateTime(firstReview) : null, acc.id],
            );
            await this.logEvent(acc.channelId, acc.id, wasPending ? 'account.activated' : 'account.reactivated', {
                reason: why, previousStatus: acc.status, customerEmail: acc.customerEmail, billingEmail: acc.billingEmail,
                customerName: acc.customerName, companyName: acc.companyName, currencyCode: acc.currencyCode,
            }, actor);
        }
        Logger.info(`Credit account ${acc.accountRef || acc.id} → ${status}${why ? ` (${why})` : ''}`, loggerCtx);
        return this.requireAccount(acc.id);
    }

    async adjustLimit(id: number, input: AdjustLimitInput, actor: string | null): Promise<AccountRow> {
        const acc = await this.requireAccount(id);
        if (acc.status === 'closed') throw new BusinessCreditError(409, 'account_closed', 'A closed account cannot change limit');
        const newLimit = money(input.newLimitMinor);
        if (newLimit < 0) throw new BusinessCreditError(400, 'bad_limit', 'newLimitMinor must be ≥ 0');
        const kind = input.kind === 'temporary' ? 'temporary' : 'permanent';
        const reason = strOrNull(input.reason, 500);
        const now = new Date();
        const oldLimit = effectiveLimit(acc.creditLimitMinor, acc.tempLimitMinor, acc.tempLimitExpiresAt, now);
        let expiresAt: Date | null = null;
        if (kind === 'temporary') {
            expiresAt = input.expiresAt ? new Date(input.expiresAt as any) : null;
            if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
                throw new BusinessCreditError(400, 'bad_expiry', 'A temporary limit needs a future expiresAt');
            }
            await this.db.query(
                `UPDATE ${T.account} SET tempLimitMinor = ?, tempLimitExpiresAt = ?, updatedAt = NOW(3) WHERE id = ?`,
                [newLimit, toSqlDateTime(expiresAt), acc.id],
            );
        } else {
            await this.db.query(`UPDATE ${T.account} SET creditLimitMinor = ?, updatedAt = NOW(3) WHERE id = ?`, [newLimit, acc.id]);
        }
        await this.db.query(
            `INSERT INTO ${T.limitChange} (accountId, oldLimitMinor, newLimitMinor, kind, expiresAt, reason, actorName, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, NOW(3))`,
            [acc.id, oldLimit, newLimit, kind, expiresAt ? toSqlDateTime(expiresAt) : null, reason, actor],
        );
        await this.logEvent(acc.channelId, acc.id, 'account.limit_changed', {
            oldLimitMinor: oldLimit, newLimitMinor: newLimit, kind, expiresAt: expiresAt ? expiresAt.toISOString() : null, reason,
            customerEmail: acc.customerEmail, billingEmail: acc.billingEmail, customerName: acc.customerName, companyName: acc.companyName,
            currencyCode: acc.currencyCode,
        }, actor);
        Logger.info(`Credit limit ${kind} change on ${acc.accountRef || acc.id}: ${oldLimit} → ${newLimit}`, loggerCtx);
        return this.requireAccount(acc.id);
    }

    /** Clear expired temporary limits (dunning cron, daily). Returns how many. */
    async expireTemporaryLimits(now: Date = new Date()): Promise<number> {
        const rows: any[] = await this.db.query(
            `SELECT a.id, a.channelId, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt, c.\`emailAddress\` AS customerEmail,
                    a.billingEmail, a.companyName, a.currencyCode, c.\`firstName\`, c.\`lastName\`
             FROM ${T.account} a LEFT JOIN customer c ON c.id = a.customerId
             WHERE a.tempLimitMinor IS NOT NULL AND a.tempLimitExpiresAt IS NOT NULL AND a.tempLimitExpiresAt <= ?`,
            [toSqlDateTime(now)],
        );
        let n = 0;
        for (const r of rows ?? []) {
            try {
                const id = Number(r.id);
                await this.db.query(`UPDATE ${T.account} SET tempLimitMinor = NULL, tempLimitExpiresAt = NULL, updatedAt = NOW(3) WHERE id = ?`, [id]);
                await this.db.query(
                    `INSERT INTO ${T.limitChange} (accountId, oldLimitMinor, newLimitMinor, kind, expiresAt, reason, actorName, createdAt)
                     VALUES (?, ?, ?, 'expired', ?, ?, 'system', NOW(3))`,
                    [id, money(r.tempLimitMinor), money(r.creditLimitMinor), toSqlDateTime(new Date(r.tempLimitExpiresAt)), 'Temporary limit expired'],
                );
                await this.logEvent(Number(r.channelId), id, 'account.limit_changed', {
                    oldLimitMinor: money(r.tempLimitMinor), newLimitMinor: money(r.creditLimitMinor), kind: 'expired',
                    expiresAt: toIso(r.tempLimitExpiresAt), reason: 'Temporary limit expired', customerEmail: r.customerEmail ?? null,
                    billingEmail: r.billingEmail ?? null, customerName: customerName(r.firstName, r.lastName), companyName: r.companyName ?? null,
                    currencyCode: r.currencyCode,
                }, 'system');
                n++;
            } catch (e: any) {
                Logger.error(`Could not expire temporary limit on account ${r.id}: ${e.message}`, loggerCtx);
            }
        }
        return n;
    }

    async limitHistory(accountId: number, limit = 100): Promise<LimitChangeRow[]> {
        const safe = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.limitChange} WHERE accountId = ? ORDER BY createdAt DESC, id DESC LIMIT ${safe}`, [Number(accountId)],
        );
        return (rows ?? []).map(r => this.rowToLimitChange(r));
    }

    // ── Applications ────────────────────────────────────────────────────
    async getApplication(id: number): Promise<ApplicationRow | null> {
        const rows = await this.db.query(`SELECT * FROM ${T.application} WHERE id = ?`, [Number(id)]);
        return rows?.length ? this.rowToApplication(rows[0]) : null;
    }

    private async requireApplication(id: number): Promise<ApplicationRow> {
        const app = await this.getApplication(id);
        if (!app) throw new BusinessCreditError(404, 'application_not_found', `Application ${id} not found`);
        return app;
    }

    /** Latest application by this customer in this channel (any status). */
    async latestApplicationForCustomer(channelId: number, customerId: number): Promise<ApplicationRow | null> {
        const rows = await this.db.query(
            `SELECT * FROM ${T.application} WHERE channelId = ? AND customerId = ? ORDER BY createdAt DESC, id DESC LIMIT 1`,
            [Number(channelId), Number(customerId)],
        );
        return rows?.length ? this.rowToApplication(rows[0]) : null;
    }

    async listApplications(params: { channelId?: number; status?: ApplicationStatus | 'all'; customerId?: number; page?: number; pageSize?: number } = {}): Promise<Paged<ApplicationRow>> {
        const { page, pageSize, offset } = pageParams(params.page, params.pageSize);
        const where: string[] = [];
        const sqlParams: any[] = [];
        if (params.channelId) { where.push('channelId = ?'); sqlParams.push(Number(params.channelId)); }
        if (params.status && params.status !== 'all') { where.push('status = ?'); sqlParams.push(params.status); }
        if (params.customerId) { where.push('customerId = ?'); sqlParams.push(Number(params.customerId)); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const [countRow] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.application} ${whereSql}`, sqlParams);
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.application} ${whereSql} ORDER BY (CASE WHEN status = 'pending' THEN 0 ELSE 1 END), createdAt DESC LIMIT ${pageSize} OFFSET ${offset}`,
            sqlParams,
        );
        return { items: (rows ?? []).map(r => this.rowToApplication(r)), total: Number(countRow?.n || 0), page, pageSize };
    }

    /**
     * Storefront (or admin-created) application. Storefront submissions are
     * free (0.5.0) and can be switched off per channel; admins can always
     * create one on a customer's behalf (`byAdmin`). Auto-approval of a
     * storefront application stays premium (`auto_approval`).
     */
    async submitApplication(
        channelId: number, input: SubmitApplicationInput,
        opts: { customerId?: number | null; ip?: string | null; byAdmin?: boolean; actor?: string | null } = {},
    ): Promise<ApplicationRow> {
        const chId = Number(channelId);
        if (!chId) throw new BusinessCreditError(400, 'bad_channel', 'channelId is required');
        const cfg = await this.configService.getConfig(chId);
        if (!opts.byAdmin) {
            if (!cfg.allowStorefrontApplications) {
                throw new BusinessCreditError(403, 'applications_disabled', 'Credit applications are not open in this channel');
            }
        }
        let customerId = opts.customerId ? Number(opts.customerId) : null;
        let email = strOrNull(input.email, 191)?.toLowerCase() ?? null;
        let customer: { id: number; firstName: string; lastName: string; emailAddress: string } | null = null;
        if (customerId) {
            customer = await this.customerById(customerId);
            if (!customer) throw new BusinessCreditError(409, 'no_customer', `Customer ${customerId} does not exist`);
            email = email || customer.emailAddress.toLowerCase();
        } else if (email) {
            customer = await this.customerByEmail(email);
            customerId = customer?.id ?? null;
        }
        if (!email) throw new BusinessCreditError(400, 'email_required', 'An email address is required');
        const companyName = strOrNull(input.companyName, 191);
        if (!companyName) throw new BusinessCreditError(400, 'company_required', 'companyName is required');

        if (customerId) {
            const existing = await this.getAccountForCustomer(chId, customerId);
            if (existing && existing.status !== 'closed') {
                throw new BusinessCreditError(409, 'account_exists', 'This customer already has a credit account', { accountId: existing.id, status: existing.status });
            }
        }
        const pending = await this.db.query(
            `SELECT id FROM ${T.application} WHERE channelId = ? AND status = 'pending' AND (email = ? ${customerId ? 'OR customerId = ?' : ''}) LIMIT 1`,
            customerId ? [chId, email, customerId] : [chId, email],
        );
        if (pending?.length) throw new BusinessCreditError(409, 'application_pending', 'An application is already awaiting review', { applicationId: Number(pending[0].id) });

        const requestedLimit = Math.max(0, money(input.requestedLimitMinor ?? 0));
        const requestedTerms = intIn(input.requestedTermsDays ?? cfg.defaultTermsDays, 0, 365, cfg.defaultTermsDays);
        const currency = String(input.currencyCode || cfg.currencyCode || 'GBP').toUpperCase().slice(0, 8);
        const res = await this.db.query(
            `INSERT INTO ${T.application} (channelId, customerId, email, companyName, companyNumber, vatNumber, contactName, phone, website,
                requestedLimitMinor, requestedTermsDays, currencyCode, tradingSince, tradeReferences, message, status, ip, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NOW(3), NOW(3))`,
            [chId, customerId, email, companyName, strOrNull(input.companyNumber, 64), strOrNull(input.vatNumber, 64),
             strOrNull(input.contactName, 191) ?? (customer ? customerName(customer.firstName, customer.lastName) || null : null),
             strOrNull(input.phone, 64), strOrNull(input.website, 191), requestedLimit, requestedTerms, currency,
             strOrNull(input.tradingSince, 32), strOrNull(input.tradeReferences, 4000), strOrNull(input.message, 4000),
             strOrNull(opts.ip, 64)],
            { needInsertId: true },
        );
        const id = Number(res.insertId);
        await this.logEvent(chId, null, 'application.received', {
            applicationId: id, customerId, email, companyName, contactName: strOrNull(input.contactName, 191),
            requestedLimitMinor: requestedLimit, requestedTermsDays: requestedTerms, currencyCode: currency,
            customerName: customer ? customerName(customer.firstName, customer.lastName) : (strOrNull(input.contactName, 191) || ''),
            notifyEmail: cfg.notifyEmail, byAdmin: !!opts.byAdmin,
        }, opts.byAdmin ? (opts.actor ?? 'admin') : 'customer');
        Logger.info(`Credit application #${id} received from ${email} (${companyName}) in channel ${chId}`, loggerCtx);

        // Auto-approval (storefront path only, premium `auto_approval`). A failure here leaves the application pending for a human.
        if (!opts.byAdmin && customerId && cfg.autoApproveEnabled) {
            try {
                await this.tryAutoApprove(id, cfg, customerId, { companyNumber: strOrNull(input.companyNumber, 64), requestedLimitMinor: requestedLimit });
            } catch (e: any) {
                Logger.error(`Auto-approval of application #${id} failed (left pending): ${e.message}`, loggerCtx);
            }
        }
        return (await this.getApplication(id)) as ApplicationRow;
    }

    /** Settled-order history of a customer in a channel — the facts the auto-approval rule is judged on.
     *  `totalWithTax` is a computed property of Vendure's Order, not a column: it is `subTotalWithTax + shippingWithTax`. */
    async settledOrderFacts(channelId: number, customerId: number): Promise<{ orderCount: number; spendMinor: number }> {
        const states = SETTLED_ORDER_STATES.map(() => '?').join(', ');
        const [row] = await this.db.query(
            `SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(o.\`subTotalWithTax\`, 0) + COALESCE(o.\`shippingWithTax\`, 0)), 0) AS spend
             FROM \`order\` o JOIN order_channels_channel oc ON oc.\`orderId\` = o.id AND oc.\`channelId\` = ?
             WHERE o.\`customerId\` = ? AND o.state IN (${states})`,
            [Number(channelId), Number(customerId), ...SETTLED_ORDER_STATES],
        );
        return { orderCount: Number(row?.n || 0), spendMinor: money(row?.spend) };
    }

    /**
     * Apply the channel's auto-approval rule to a fresh storefront
     * application. Approves as actor `auto` with the requested limit (or
     * the channel default) capped at `autoApproveMaxLimitMinor` and the
     * channel's default terms. Returns whether it approved.
     */
    private async tryAutoApprove(
        applicationId: number, cfg: { autoApproveEnabled: boolean; autoApproveMaxLimitMinor: number; autoApproveMinOrders: number; autoApproveMinSpendMinor: number;
            autoApproveRequireCompanyNumber: boolean; defaultLimitMinor: number; defaultTermsDays: number; channelId: number },
        customerId: number, applicant: { companyNumber: string | null; requestedLimitMinor: number },
    ): Promise<boolean> {
        const premium = hasPremium();
        if (!premium) noteLocked('auto_approval');
        const facts = await this.settledOrderFacts(cfg.channelId, customerId);
        const decision = evaluateAutoApproval(cfg, {
            premium, companyNumber: applicant.companyNumber, orderCount: facts.orderCount, spendMinor: facts.spendMinor,
            requestedLimitMinor: applicant.requestedLimitMinor,
        });
        if (!decision.eligible) {
            Logger.verbose(`Application #${applicationId} not auto-approved: ${decision.reason} (orders ${facts.orderCount}, spend ${facts.spendMinor})`, loggerCtx);
            return false;
        }
        await this.approveApplication(applicationId, { creditLimitMinor: decision.creditLimitMinor, termsDays: cfg.defaultTermsDays, note: 'Auto-approved by rule' }, 'auto');
        Logger.info(`Application #${applicationId} auto-approved by rule (limit ${decision.creditLimitMinor}, ${facts.orderCount} settled orders, spend ${facts.spendMinor})`, loggerCtx);
        return true;
    }

    /** Approve: creates the account (or updates an existing one) and activates it. */
    async approveApplication(
        id: number, input: ApproveApplicationInput, actor: string | null,
    ): Promise<{ application: ApplicationRow; account: AccountRow; customerCreated: boolean; needsPassword: boolean }> {
        const app = await this.requireApplication(id);
        if (app.status !== 'pending') throw new BusinessCreditError(409, 'not_pending', `Application is ${app.status}`);
        // Creates the customer / login when the business applied without registering.
        const { customer, created, loginCreated, needsPassword } = await this.customerForApproval(app);
        const cfg = await this.configService.getConfig(app.channelId);
        const limit = Math.max(0, money(input.creditLimitMinor ?? app.requestedLimitMinor));
        const terms = intIn(input.termsDays ?? app.requestedTermsDays ?? cfg.defaultTermsDays, 0, 365, cfg.defaultTermsDays);
        const note = strOrNull(input.note, 4000);

        let account = await this.getAccountForCustomer(app.channelId, customer.id);
        if (account) {
            await this.updateAccount(account.id, {
                termsDays: terms,
                companyName: account.companyName || app.companyName,
                companyNumber: account.companyNumber || app.companyNumber,
                vatNumber: account.vatNumber || app.vatNumber,
                billingEmail: account.billingEmail || app.email,
            }, actor);
            if (account.creditLimitMinor !== limit) {
                await this.adjustLimit(account.id, { newLimitMinor: limit, kind: 'permanent', reason: `Application #${app.id} approved` }, actor);
            }
            if (account.status !== 'active') await this.setStatus(account.id, 'active', `Application #${app.id} approved`, actor);
            // A (re)approval restarts the review cycle.
            const reviewAt = initialReviewAt(new Date(), cfg.reviewEveryMonths);
            await this.db.query(`UPDATE ${T.account} SET reviewAt = ?, updatedAt = NOW(3) WHERE id = ?`, [reviewAt ? toSqlDateTime(reviewAt) : null, account.id]);
            account = await this.requireAccount(account.id);
        } else {
            account = await this.createAccount({
                channelId: app.channelId, customerId: customer.id, creditLimitMinor: limit, termsDays: terms, currencyCode: app.currencyCode,
                companyName: app.companyName, companyNumber: app.companyNumber, vatNumber: app.vatNumber, billingEmail: app.email, status: 'active',
            }, actor);
        }
        await this.db.query(
            `UPDATE ${T.application} SET status = 'approved', decisionNote = ?, decidedBy = ?, decidedAt = NOW(3), accountId = ?, customerId = ?, updatedAt = NOW(3) WHERE id = ?`,
            [note, actor, account.id, customer.id, app.id],
        );
        // needsPassword makes the approval e-mail carry a set-password link; the token itself is made when the e-mail is sent, never stored here.
        await this.logEvent(app.channelId, account.id, 'application.approved', {
            applicationId: app.id, accountId: account.id, accountRef: account.accountRef, email: app.email, customerId: customer.id, customerEmail: customer.emailAddress,
            customerName: customerName(customer.firstName, customer.lastName, app.contactName || ''), companyName: app.companyName,
            creditLimitMinor: limit, termsDays: terms, currencyCode: account.currencyCode, note,
            customerCreated: created, loginCreated, needsPassword,
        }, actor);
        Logger.info(`Credit application #${app.id} approved → account ${account.accountRef} (limit ${limit})${created ? ', customer created' : loginCreated ? ', login created' : ''}`, loggerCtx);
        return { application: (await this.getApplication(app.id)) as ApplicationRow, account, customerCreated: created, needsPassword };
    }

    async rejectApplication(id: number, note: string | null | undefined, actor: string | null): Promise<ApplicationRow> {
        const app = await this.requireApplication(id);
        if (app.status !== 'pending') throw new BusinessCreditError(409, 'not_pending', `Application is ${app.status}`);
        const why = strOrNull(note, 4000);
        await this.db.query(
            `UPDATE ${T.application} SET status = 'rejected', decisionNote = ?, decidedBy = ?, decidedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`,
            [why, actor, app.id],
        );
        await this.logEvent(app.channelId, app.accountId, 'application.rejected', {
            applicationId: app.id, email: app.email, customerEmail: app.email, customerName: app.contactName || '', companyName: app.companyName, note: why,
            currencyCode: app.currencyCode,
        }, actor);
        Logger.info(`Credit application #${app.id} rejected`, loggerCtx);
        return (await this.getApplication(app.id)) as ApplicationRow;
    }

    /** Customer withdraws their own pending application. */
    async withdrawApplication(id: number, customerId?: number | null): Promise<ApplicationRow> {
        const app = await this.requireApplication(id);
        if (customerId && app.customerId !== Number(customerId)) throw new BusinessCreditError(404, 'application_not_found', 'Application not found');
        if (app.status !== 'pending') throw new BusinessCreditError(409, 'not_pending', `Application is ${app.status}`);
        await this.db.query(`UPDATE ${T.application} SET status = 'withdrawn', decidedAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`, [app.id]);
        await this.logEvent(app.channelId, null, 'application.withdrawn', { applicationId: app.id, email: app.email }, 'customer');
        return (await this.getApplication(app.id)) as ApplicationRow;
    }

    // ── Invoices (issue side) ───────────────────────────────────────────
    async getInvoice(id: number): Promise<InvoiceRow | null> {
        const rows = await this.db.query(`SELECT * FROM ${T.invoice} WHERE id = ?`, [Number(id)]);
        return rows?.length ? this.rowToInvoice(rows[0]) : null;
    }

    /** The live (non-void) invoice raised for an order, if any. */
    async getInvoiceByOrderId(orderId: number): Promise<InvoiceRow | null> {
        const rows = await this.db.query(
            `SELECT * FROM ${T.invoice} WHERE orderId = ? AND status <> 'void' ORDER BY id DESC LIMIT 1`, [Number(orderId)],
        );
        return rows?.length ? this.rowToInvoice(rows[0]) : null;
    }

    /**
     * Raise the invoice for an order paid on account. Idempotent per order:
     * a second call for the same order returns the existing invoice.
     * `dueAt = issuedAt + account.termsDays` (grace is not added).
     */
    async issueInvoiceForOrder(
        ctx: RequestContext, order: Order,
        opts: { accountId: number; purchaseOrder?: string | null; amountMinor?: number; actor?: string | null },
    ): Promise<InvoiceRow> {
        const orderId = Number(order.id);
        const existing = await this.getInvoiceByOrderId(orderId);
        if (existing) return existing;
        const acc = await this.requireAccount(opts.accountId);
        const channelId = Number(ctx.channelId) || acc.channelId;
        const cfg = await this.configService.getConfig(channelId);
        const amount = Math.max(0, money(opts.amountMinor ?? order.totalWithTax));
        const currency = String(order.currencyCode || acc.currencyCode || cfg.currencyCode).toUpperCase();
        const issuedAt = new Date();
        const dueAt = invoiceDueDate(issuedAt, acc.termsDays);
        const invoiceNumber = await this.configService.nextInvoiceNumber(channelId);
        const po = strOrNull(opts.purchaseOrder, 128);
        const res = await this.db.query(
            `INSERT INTO ${T.invoice} (accountId, channelId, customerId, orderId, orderCode, invoiceNumber, currencyCode, amountMinor, paidMinor, lateFeeMinor,
                status, issuedAt, dueAt, purchaseOrder, remindersSent, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'open', ?, ?, ?, '[]', NOW(3), NOW(3))`,
            [acc.id, channelId, acc.customerId, orderId, String(order.code || '').slice(0, 64), invoiceNumber, currency, amount,
             toSqlDateTime(issuedAt), toSqlDateTime(dueAt), po],
            { needInsertId: true },
        );
        const invoiceId = Number(res.insertId);
        await this.db.query(
            `INSERT INTO ${T.ledger} (accountId, channelId, kind, amountMinor, currencyCode, invoiceId, orderId, reference, note, actorName, createdAt)
             VALUES (?, ?, 'charge', ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
            [acc.id, channelId, amount, currency, invoiceId, orderId, invoiceNumber, `Order ${order.code}${po ? ` · PO ${po}` : ''}`, opts.actor ?? 'system'],
        );
        await this.logEvent(channelId, acc.id, 'invoice.issued', {
            invoiceId, invoiceNumber, orderId, orderCode: order.code, amountMinor: amount, currencyCode: currency,
            issuedAt: issuedAt.toISOString(), dueAt: dueAt.toISOString(), termsDays: acc.termsDays, purchaseOrder: po,
            customerEmail: acc.customerEmail, billingEmail: acc.billingEmail, customerName: acc.customerName, companyName: acc.companyName,
            accountRef: acc.accountRef, remittanceText: cfg.remittanceText,
        }, opts.actor ?? 'system');
        Logger.info(`Invoice ${invoiceNumber} issued for order ${order.code} on account ${acc.accountRef || acc.id} (${amount} ${currency}, due ${dueAt.toISOString().slice(0, 10)})`, loggerCtx);
        return (await this.getInvoice(invoiceId)) as InvoiceRow;
    }

    /**
     * Raise an invoice by hand: lines typed by the admin, no order (0.5.0,
     * free). Decided under the same per-account lock as Pay on Account, so
     * the invoice counts against the limit exactly like an order invoice:
     * its balance joins the account's exposure the moment it is inserted.
     * `overrideLimit` lets the admin raise it anyway when the only problems
     * are the limit, overdue invoices or a missing PO — never on a
     * suspended, pending or closed account. Held funds are applied to it by
     * the `invoice.issued` subscriber; the customer is e-mailed unless
     * `sendEmail === false`.
     */
    async raiseInvoice(accountId: number, input: RaiseInvoiceInput, actor: string | null): Promise<{ invoice: InvoiceRow; overridden: string | null }> {
        let normalised: { lines: ReturnType<typeof normaliseInvoiceLines>['lines']; totalMinor: number };
        try {
            normalised = normaliseInvoiceLines(input?.lines);
        } catch (e: any) {
            if (e instanceof InvoiceLineError) throw new BusinessCreditError(400, e.code, e.message, e.line ? { line: e.line } : undefined);
            throw e;
        }
        const po = strOrNull(input?.purchaseOrder, 128);
        const notes = strOrNull(input?.notes, 4000);
        const amount = normalised.totalMinor;
        const acc0 = await this.requireAccount(accountId);
        const outcome = await this.withAccountLock(acc0.id, async () => {
            const acc = await this.requireAccount(acc0.id);
            const cfg = await this.configService.getConfig(acc.channelId);
            const decision = decideCredit(this.availabilityFor(acc), amount, {
                requirePo: acc.requirePurchaseOrder, poProvided: !!po,
            });
            let overridden: string | null = null;
            if (!decision.ok) {
                const overridable = (OVERRIDABLE_CREDIT_REASONS as readonly string[]).includes(String(decision.reason));
                if (!(input?.overrideLimit === true && overridable)) {
                    throw new BusinessCreditError(overridable ? 402 : 409, String(decision.reason || 'declined'), decision.message || 'The invoice cannot be raised on this account', {
                        overridable, availableMinor: acc.availableMinor, exposureMinor: acc.exposureMinor, amountMinor: amount,
                    });
                }
                overridden = String(decision.reason);
            }
            const terms = input?.termsDays === undefined || input?.termsDays === null || (input.termsDays as any) === ''
                ? acc.termsDays : intIn(input.termsDays, 0, 365, acc.termsDays);
            const issuedAt = new Date();
            const dueAt = invoiceDueDate(issuedAt, terms);
            const invoiceNumber = await this.configService.nextInvoiceNumber(acc.channelId);
            const res = await this.db.query(
                `INSERT INTO ${T.invoice} (accountId, channelId, customerId, orderId, orderCode, invoiceNumber, currencyCode, amountMinor, paidMinor, lateFeeMinor,
                    status, issuedAt, dueAt, purchaseOrder, remindersSent, notes, lineItems, createdAt, updatedAt)
                 VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 0, 0, 'open', ?, ?, ?, '[]', ?, ?, NOW(3), NOW(3))`,
                [acc.id, acc.channelId, acc.customerId, invoiceNumber, acc.currencyCode, amount,
                 toSqlDateTime(issuedAt), toSqlDateTime(dueAt), po, notes, JSON.stringify(normalised.lines)],
                { needInsertId: true },
            );
            const invoiceId = Number(res.insertId);
            await this.db.query(
                `INSERT INTO ${T.ledger} (accountId, channelId, kind, amountMinor, currencyCode, invoiceId, orderId, reference, note, actorName, createdAt)
                 VALUES (?, ?, 'charge', ?, ?, ?, NULL, ?, ?, ?, NOW(3))`,
                [acc.id, acc.channelId, amount, acc.currencyCode, invoiceId, invoiceNumber,
                 `Invoice raised${po ? ` · PO ${po}` : ''}`.slice(0, 500), actor ?? 'admin'],
            );
            return { acc, cfg, invoiceId, invoiceNumber, issuedAt, dueAt, terms, overridden };
        });
        const { acc, cfg, invoiceId, invoiceNumber, issuedAt, dueAt, terms, overridden } = outcome;
        await this.logEvent(acc.channelId, acc.id, 'invoice.issued', {
            invoiceId, invoiceNumber, orderId: null, orderCode: null, source: 'manual', amountMinor: amount, currencyCode: acc.currencyCode,
            issuedAt: issuedAt.toISOString(), dueAt: dueAt.toISOString(), termsDays: terms, purchaseOrder: po, lineCount: normalised.lines.length,
            customerEmail: acc.customerEmail, billingEmail: acc.billingEmail, customerName: acc.customerName, companyName: acc.companyName,
            accountRef: acc.accountRef, remittanceText: cfg.remittanceText, overridden, sendEmail: input?.sendEmail !== false,
        }, actor ?? 'admin');
        Logger.info(`Invoice ${invoiceNumber} raised by hand on account ${acc.accountRef || acc.id} (${amount} ${acc.currencyCode}, due ${dueAt.toISOString().slice(0, 10)}${overridden ? `, override: ${overridden}` : ''})`, loggerCtx);
        return { invoice: (await this.getInvoice(invoiceId)) as InvoiceRow, overridden };
    }

    /**
     * Credit note against the invoice raised for an order (Vendure refund of
     * an on-account order). Reduces `amountMinor`; if the customer had
     * already paid more than the reduced total, the excess becomes account
     * credit (a `credit_note` settlement with `unallocatedMinor`).
     */
    async creditNoteForOrder(
        orderId: number, amountMinor: number,
        opts: { reference?: string | null; note?: string | null; actor?: string | null } = {},
    ): Promise<{ ledgerId: number; invoice: InvoiceRow; creditedMinor: number; excessToCreditMinor: number; settlementId: number | null }> {
        const invoice = await this.getInvoiceByOrderId(orderId);
        if (!invoice) throw new BusinessCreditError(404, 'invoice_not_found', `No invoice for order ${orderId}`);
        if (invoice.status === 'written_off') throw new BusinessCreditError(409, 'invoice_written_off', 'Invoice has been written off');
        const amount = Math.max(0, money(amountMinor));
        if (amount <= 0) throw new BusinessCreditError(400, 'bad_amount', 'amountMinor must be > 0');
        const credited = Math.min(amount, invoice.amountMinor);
        const newAmount = invoice.amountMinor - credited;
        const newBalance = newAmount + invoice.lateFeeMinor - invoice.paidMinor;
        const excess = Math.max(0, -newBalance);
        const actor = opts.actor ?? 'admin';
        const reference = strOrNull(opts.reference, 191) || invoice.invoiceNumber;

        let status: InvoiceRow['status'] = invoice.status;
        let paidAtSql = '';
        if (newBalance <= 0) {
            status = 'paid';
            paidAtSql = ', paidAt = COALESCE(paidAt, NOW(3))';
        } else if (invoice.paidMinor > 0) {
            status = isInvoiceOverdue({ ...invoice, amountMinor: newAmount }, 0, new Date()) && invoice.status === 'overdue' ? 'overdue' : 'part_paid';
        }
        await this.db.query(
            `UPDATE ${T.invoice} SET amountMinor = ?, status = ?${paidAtSql}, updatedAt = NOW(3) WHERE id = ?`, [newAmount, status, invoice.id],
        );
        const res = await this.db.query(
            `INSERT INTO ${T.ledger} (accountId, channelId, kind, amountMinor, currencyCode, invoiceId, orderId, reference, note, actorName, createdAt)
             VALUES (?, ?, 'credit_note', ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
            [invoice.accountId, invoice.channelId, -credited, invoice.currencyCode, invoice.id, invoice.orderId, reference,
             strOrNull(opts.note, 500) || `Credit note against ${invoice.invoiceNumber}`, actor],
            { needInsertId: true },
        );
        const ledgerId = Number(res.insertId);
        let settlementId: number | null = null;
        if (excess > 0) {
            const s = await this.db.query(
                `INSERT INTO ${T.settlement} (accountId, channelId, method, status, amountMinor, currencyCode, reference, receivedAt, allocations, unallocatedMinor, note, actorName, createdAt, updatedAt)
                 VALUES (?, ?, 'credit_note', 'completed', ?, ?, ?, NOW(3), '[]', ?, ?, ?, NOW(3), NOW(3))`,
                [invoice.accountId, invoice.channelId, excess, invoice.currencyCode, reference, excess,
                 `Overpayment on ${invoice.invoiceNumber} after credit note`, actor],
                { needInsertId: true },
            );
            settlementId = Number(s.insertId);
        }
        await this.logEvent(invoice.channelId, invoice.accountId, 'invoice.credit_note', {
            invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, orderId: invoice.orderId, orderCode: invoice.orderCode,
            creditedMinor: credited, requestedMinor: amount, newAmountMinor: newAmount, excessToCreditMinor: excess, status, ledgerId, settlementId,
            currencyCode: invoice.currencyCode, reference, note: strOrNull(opts.note, 500),
        }, actor);
        Logger.info(`Credit note ${credited} ${invoice.currencyCode} against ${invoice.invoiceNumber}${excess ? ` (${excess} to account credit)` : ''}`, loggerCtx);
        return { ledgerId, invoice: (await this.getInvoice(invoice.id)) as InvoiceRow, creditedMinor: credited, excessToCreditMinor: excess, settlementId };
    }

    // ── Events ──────────────────────────────────────────────────────────
    /**
     * Audit row + (for the customer-facing types) a `BusinessCreditEvent`
     * on the EventBus so the dunning module can email. Never throws — a
     * failed audit write must not roll back the business action.
     */
    async logEvent(channelId: number, accountId: number | null, type: string, payload: Record<string, unknown> | null, actorName: string | null): Promise<void> {
        try {
            await writeEventRow(this.db, channelId, accountId, type, payload, actorName);
        } catch (e: any) {
            Logger.error(`Could not write business-credit event ${type}: ${e.message}`, loggerCtx);
        }
        if (PUBLISHED_EVENT_TYPES.has(type)) {
            try {
                await this.eventBus.publish(new BusinessCreditEvent(type, Number(channelId), accountId == null ? null : Number(accountId), payload || {}, actorName));
            } catch (e: any) {
                Logger.error(`Could not publish BusinessCreditEvent ${type}: ${e.message}`, loggerCtx);
            }
        }
    }

    /** Bulk form of `logEvent` for one channel: one multi-row INSERT, then the EventBus publications. Never throws. */
    async logEvents(channelId: number, rows: EventRowInput[]): Promise<void> {
        if (!rows.length) return;
        try {
            await writeEventRows(this.db, channelId, rows);
        } catch (e: any) {
            Logger.error(`Could not write ${rows.length} business-credit event(s): ${e.message}`, loggerCtx);
        }
        for (const r of rows) {
            if (!PUBLISHED_EVENT_TYPES.has(r.type)) continue;
            try {
                await this.eventBus.publish(new BusinessCreditEvent(r.type, Number(channelId), r.accountId == null ? null : Number(r.accountId), r.payload || {}, r.actorName));
            } catch (e: any) {
                Logger.error(`Could not publish BusinessCreditEvent ${r.type}: ${e.message}`, loggerCtx);
            }
        }
    }

    async listEvents(accountId: number | null, limit = 50, channelId?: number): Promise<EventRow[]> {
        const safe = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
        const where: string[] = [];
        const params: any[] = [];
        if (accountId != null) { where.push('accountId = ?'); params.push(Number(accountId)); }
        if (channelId) { where.push('channelId = ?'); params.push(Number(channelId)); }
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.event} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY createdAt DESC, id DESC LIMIT ${safe}`, params,
        );
        return (rows ?? []).map(r => this.rowToEvent(r));
    }

    // ── Dashboard ───────────────────────────────────────────────────────
    /**
     * Overview figures, aggregated in SQL (an install with tens of thousands
     * of open invoices no longer streams them all into the process). The
     * overdue test honours each account's `graceDays` exactly as
     * `isInvoiceOverdue` does; day arithmetic is UTC, like everywhere else.
     */
    async dashboard(channelId?: number | null, now: Date = new Date()): Promise<Dashboard> {
        const chWhere = channelId ? 'WHERE a.channelId = ?' : '';
        const chParams = channelId ? [Number(channelId)] : [];
        const statusRows: any[] = await this.db.query(`SELECT a.status, COUNT(*) AS n FROM ${T.account} a ${chWhere} GROUP BY a.status`, chParams);
        const accountsByStatus: Record<AccountStatus, number> = { pending: 0, active: 0, suspended: 0, closed: 0 };
        for (const r of statusRows ?? []) if (r.status in accountsByStatus) accountsByStatus[r.status as AccountStatus] = Number(r.n || 0);
        const totalAccounts = Object.values(accountsByStatus).reduce((s, n) => s + n, 0);

        const nowSql = toSqlDateTime(now);
        const in7Sql = toSqlDateTime(addDays(now, 7));
        const bal = '(i.amountMinor + i.lateFeeMinor - i.paidMinor)';
        // Fragments with placeholders push their params as the SQL string is
        // assembled (template expressions evaluate left to right).
        const params: any[] = [];
        const overdue = () => { params.push(nowSql); return `(i.status = 'overdue' OR ${this.dueWithGraceSql('i.dueAt', 'a.graceDays')} < ?)`; };
        const dueIn7 = () => { params.push(nowSql, nowSql, in7Sql); return `(NOT (i.status = 'overdue' OR ${this.dueWithGraceSql('i.dueAt', 'a.graceDays')} < ?) AND i.dueAt >= ? AND i.dueAt <= ?)`; };
        const days = () => { params.push(nowSql); return this.daysPastDueSql('i.dueAt'); };
        const invoiceFrom = `FROM ${T.invoice} i JOIN ${T.account} a ON a.id = i.accountId`;
        const invoiceWhere = () => { if (channelId) params.push(Number(channelId)); return `WHERE i.status IN ('open', 'part_paid', 'overdue') AND ${bal} > 0${channelId ? ' AND i.channelId = ?' : ''}`; };
        const totalsSql = `SELECT COUNT(*) AS openCount,
                    COALESCE(SUM(${bal}), 0) AS exposure,
                    COALESCE(SUM(CASE WHEN ${overdue()} THEN ${bal} ELSE 0 END), 0) AS overdueMinor,
                    COALESCE(SUM(CASE WHEN ${overdue()} THEN 1 ELSE 0 END), 0) AS overdueCount,
                    COALESCE(SUM(CASE WHEN ${dueIn7()} THEN 1 ELSE 0 END), 0) AS due7Count,
                    COALESCE(SUM(CASE WHEN ${dueIn7()} THEN ${bal} ELSE 0 END), 0) AS due7Minor,
                    COALESCE(SUM(CASE WHEN ${days()} <= 0 THEN ${bal} ELSE 0 END), 0) AS agingCurrent,
                    COALESCE(SUM(CASE WHEN ${days()} BETWEEN 1 AND 30 THEN ${bal} ELSE 0 END), 0) AS aging1_30,
                    COALESCE(SUM(CASE WHEN ${days()} BETWEEN 31 AND 60 THEN ${bal} ELSE 0 END), 0) AS aging31_60,
                    COALESCE(SUM(CASE WHEN ${days()} BETWEEN 61 AND 90 THEN ${bal} ELSE 0 END), 0) AS aging61_90,
                    COALESCE(SUM(CASE WHEN ${days()} > 90 THEN ${bal} ELSE 0 END), 0) AS aging90plus
             ${invoiceFrom} ${invoiceWhere()}`;
        const [t]: any[] = await this.db.query(totalsSql, params);

        const topParams: any[] = [];
        const topOverdue = () => { topParams.push(nowSql); return `(i.status = 'overdue' OR ${this.dueWithGraceSql('i.dueAt', 'a.graceDays')} < ?)`; };
        const topWhere = () => { if (channelId) topParams.push(Number(channelId)); return `WHERE i.status IN ('open', 'part_paid', 'overdue') AND ${bal} > 0${channelId ? ' AND i.channelId = ?' : ''}`; };
        const topRows: any[] = await this.db.query(
            `SELECT i.accountId, a.accountRef, a.companyName, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt, a.channelId AS accountChannelId,
                    a.status AS accountStatus, a.currencyCode,
                    c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\`,
                    SUM(${bal}) AS exposureMinor,
                    SUM(CASE WHEN ${topOverdue()} THEN ${bal} ELSE 0 END) AS overdueMinor
             ${invoiceFrom} LEFT JOIN customer c ON c.id = a.customerId
             ${topWhere()}
             GROUP BY i.accountId, a.accountRef, a.companyName, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt, a.channelId, a.status, a.currencyCode,
                      c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\`
             ORDER BY exposureMinor DESC, i.accountId ASC
             LIMIT 10`,
            topParams,
        );
        const topZeroMeansNoLimit = await this.zeroLimitRules((topRows ?? []).map(r => ({ channelId: r.accountChannelId })));
        const topExposures = (topRows ?? []).map(r => ({
            accountId: Number(r.accountId), accountRef: r.accountRef ?? null, companyName: r.companyName ?? null,
            customerName: customerName(r.firstName, r.lastName, r.emailAddress || ''), customerEmail: r.emailAddress ?? null,
            exposureMinor: money(r.exposureMinor), overdueMinor: money(r.overdueMinor), creditLimitMinor: money(r.creditLimitMinor),
            noLimit: isNoLimit(
                effectiveLimit(money(r.creditLimitMinor), r.tempLimitMinor == null ? null : money(r.tempLimitMinor), r.tempLimitExpiresAt ?? null, now),
                topZeroMeansNoLimit.get(Number(r.accountChannelId)),
            ),
            status: String(r.accountStatus) as AccountStatus,
        }));

        const [creditRow] = await this.db.query(
            `SELECT SUM(s.unallocatedMinor) AS credit FROM ${T.settlement} s JOIN ${T.account} a ON a.id = s.accountId
             WHERE s.status = 'completed' ${channelId ? 'AND a.channelId = ?' : ''}`, chParams,
        ).catch(() => [{ credit: 0 }]);
        const [pendingRow] = await this.db.query(
            `SELECT COUNT(*) AS n FROM ${T.application} WHERE status = 'pending' ${channelId ? 'AND channelId = ?' : ''}`, chParams,
        );
        const [reviewRow] = await this.db.query(
            `SELECT COUNT(*) AS n FROM ${T.account} a WHERE a.reviewAt IS NOT NULL AND a.reviewAt <= ? AND a.status <> 'closed' ${channelId ? 'AND a.channelId = ?' : ''}`,
            [nowSql, ...chParams],
        ).catch(() => [{ n: 0 }]);
        const [invRow] = await this.db.query(
            `SELECT COUNT(*) AS n FROM ${T.invitation} WHERE status = 'pending' AND expiresAt > ? ${channelId ? 'AND channelId = ?' : ''}`,
            [nowSql, ...chParams],
        ).catch(() => [{ n: 0 }]);
        const [planRow] = await this.db.query(
            `SELECT COUNT(*) AS n FROM ${T.plan} WHERE status = 'active' ${channelId ? 'AND channelId = ?' : ''}`, chParams,
        ).catch(() => [{ n: 0 }]);
        let currencyCode = 'GBP';
        if (channelId) {
            try { currencyCode = (await this.configService.getConfig(Number(channelId))).currencyCode; } catch { /* default */ }
        } else if (topRows?.length) {
            currencyCode = String(topRows[0].currencyCode || 'GBP');
        }
        return {
            channelId: channelId ? Number(channelId) : null,
            accountsByStatus, totalAccounts,
            totalExposureMinor: money(t?.exposure), totalOverdueMinor: money(t?.overdueMinor),
            creditBalanceHeldMinor: money(creditRow?.credit),
            dueIn7Days: { count: Number(t?.due7Count || 0), amountMinor: money(t?.due7Minor) },
            openInvoiceCount: Number(t?.openCount || 0), overdueInvoiceCount: Number(t?.overdueCount || 0),
            pendingApplications: Number(pendingRow?.n || 0),
            reviewsDue: Number(reviewRow?.n || 0),
            pendingInvitations: Number(invRow?.n || 0),
            activePlans: Number(planRow?.n || 0),
            aging: {
                current: money(t?.agingCurrent), d1_30: money(t?.aging1_30), d31_60: money(t?.aging31_60),
                d61_90: money(t?.aging61_90), d90plus: money(t?.aging90plus),
            },
            topExposures,
            currencyCode,
        };
    }

    /** `dueAt + graceDays days` for the dialect (the adapter's DATE_ADD rewrite only takes literal intervals). */
    private dueWithGraceSql(dueCol: string, graceCol: string): string {
        return this.db.dialect === 'postgres'
            ? `(${dueCol} + make_interval(days => ${graceCol}))`
            : `DATE_ADD(${dueCol}, INTERVAL ${graceCol} DAY)`;
    }

    /** Whole UTC days between `dueCol` and the `?` that follows (negative before the due date) — `daysBetween` in SQL. */
    private daysPastDueSql(dueCol: string): string {
        return this.db.dialect === 'postgres'
            ? `FLOOR(EXTRACT(EPOCH FROM (CAST(? AS TIMESTAMP) - ${dueCol})) / 86400)`
            : `FLOOR(TIMESTAMPDIFF(SECOND, ${dueCol}, ?) / 86400)`;
    }

    // ── Members (multi-user accounts) ───────────────────────────────────
    /**
     * The account a customer acts on in a channel: their own (`owner`),
     * else the one they were added to as `buyer` / `viewer`. Every shop
     * path, the payment handler and the eligibility checker go through
     * this. A closed own account only wins when there is no membership.
     * A customer added to several accounts in one channel gets the
     * earliest membership (deterministic; admins can remove the others).
     */
    async resolveAccountForCustomer(channelId: number, customerId: number): Promise<ResolvedAccount | null> {
        const own = await this.getAccountForCustomer(channelId, customerId);
        if (own && own.status !== 'closed') return { account: own, role: 'owner', isOwner: true, memberId: null };
        const rows: any[] = await this.db.query(
            `SELECT ${ACCOUNT_SELECT}, m.id AS memberId, m.role AS memberRole
             FROM ${T.member} m JOIN ${T.account} a ON a.id = m.accountId LEFT JOIN customer c ON c.id = a.customerId
             WHERE m.customerId = ? AND a.channelId = ? AND m.status = 'active' ORDER BY m.createdAt ASC, m.id ASC LIMIT 1`,
            [Number(customerId), Number(channelId)],
        );
        if (rows?.length) {
            const [account] = await this.enrich(rows);
            const role = String(rows[0].memberRole) as MemberRole;
            return { account, role: role === 'owner' ? 'buyer' : role, isOwner: false, memberId: Number(rows[0].memberId) };
        }
        return own ? { account: own, role: 'owner', isOwner: true, memberId: null } : null;
    }

    async listMembers(accountId: number): Promise<MemberRow[]> {
        const rows: any[] = await this.db.query(
            `SELECT ${MEMBER_SELECT} FROM ${MEMBER_FROM} WHERE m.accountId = ? ORDER BY m.createdAt ASC, m.id ASC`, [Number(accountId)],
        );
        return (rows ?? []).map(r => this.rowToMember(r));
    }

    async getMember(accountId: number, memberId: number): Promise<MemberRow | null> {
        const rows: any[] = await this.db.query(
            `SELECT ${MEMBER_SELECT} FROM ${MEMBER_FROM} WHERE m.accountId = ? AND m.id = ?`, [Number(accountId), Number(memberId)],
        );
        return rows?.length ? this.rowToMember(rows[0]) : null;
    }

    private async requireMember(accountId: number, memberId: number): Promise<MemberRow> {
        const m = await this.getMember(accountId, memberId);
        if (!m) throw new BusinessCreditError(404, 'member_not_found', `Member ${memberId} not found on account ${accountId}`);
        return m;
    }

    private memberRoleFrom(raw: unknown, fallback: MemberRole = 'buyer'): MemberRole {
        const role = raw == null || raw === '' ? fallback : String(raw).toLowerCase();
        if (role === 'owner') throw new BusinessCreditError(400, 'bad_role', 'The owner is the account holder; members are buyer or viewer');
        if (role !== 'buyer' && role !== 'viewer') throw new BusinessCreditError(400, 'bad_role', `Unknown role ${role}`);
        return role;
    }

    /** True when the customer is assigned to the channel (Vendure `customer_channels_channel`). Errors default to true so an unusual schema never blocks admins. */
    private async customerInChannel(customerId: number, channelId: number): Promise<boolean> {
        try {
            const rows = await this.db.query(
                `SELECT 1 AS ok FROM customer_channels_channel WHERE \`customerId\` = ? AND \`channelId\` = ? LIMIT 1`, [Number(customerId), Number(channelId)],
            );
            return !!rows?.length;
        } catch (e: any) {
            Logger.warn(`customer_channels_channel lookup failed, skipping channel check: ${e.message}`, loggerCtx);
            return true;
        }
    }

    /**
     * Add a customer (by id or e-mail) to an account as `buyer` or `viewer`.
     * 404 `no_customer` when they do not exist in the channel, 409
     * `is_owner` / `already_member` / `owns_account`. Publishes
     * `member.added` (module P e-mails the new member).
     *
     * With `invite: true` (the storefront path: the account holder adds a
     * colleague) the row is `pending` and gives no access until that
     * customer accepts it themselves (`respondToMembership`); `member.invited`
     * is published instead and e-mails them the request.
     */
    async addMember(accountId: number, input: AddMemberInput, actor: string | null, opts: { invite?: boolean } = {}): Promise<MemberRow> {
        const acc = await this.requireAccount(accountId);
        if (acc.status === 'closed') throw new BusinessCreditError(409, 'account_closed', 'A closed account cannot take members');
        const role = this.memberRoleFrom(input?.role);
        let customer: CustomerLite | null = null;
        if (input?.customerId) customer = await this.customerById(Number(input.customerId));
        else if (input?.email) customer = await this.customerByEmail(String(input.email));
        else throw new BusinessCreditError(400, 'customer_required', 'customerId or email is required');
        if (!customer || !(await this.customerInChannel(customer.id, acc.channelId))) {
            throw new BusinessCreditError(404, 'no_customer', 'No customer with that e-mail exists in this channel — ask them to register first');
        }
        if (customer.id === acc.customerId) throw new BusinessCreditError(409, 'is_owner', 'That customer is the account holder');
        const existing = await this.db.query(`SELECT id, role, status FROM ${T.member} WHERE accountId = ? AND customerId = ?`, [acc.id, customer.id]);
        if (existing?.length) {
            throw new BusinessCreditError(409, 'already_member', 'That customer is already a member', {
                memberId: Number(existing[0].id), role: existing[0].role, status: String(existing[0].status || 'active'),
            });
        }
        const owns = await this.getAccountForCustomer(acc.channelId, customer.id);
        if (owns && owns.status !== 'closed') throw new BusinessCreditError(409, 'owns_account', 'That customer holds their own credit account in this channel', { accountId: owns.id });

        const status = opts.invite ? 'pending' : 'active';
        const res = await this.db.query(
            `INSERT INTO ${T.member} (accountId, customerId, role, status, addedBy, createdAt) VALUES (?, ?, ?, ?, ?, NOW(3))`,
            [acc.id, customer.id, role, status, actor], { needInsertId: true },
        );
        const memberId = Number(res.insertId);
        let storefrontUrl = '';
        let businessName: string | null = null;
        try {
            storefrontUrl = `${await this.configService.resolveStorefrontBaseUrl(acc.channelId)}/account/credit`;
            businessName = (await this.configService.getConfig(acc.channelId)).businessName;
        } catch { /* optional */ }
        await this.logEvent(acc.channelId, acc.id, opts.invite ? 'member.invited' : 'member.added', {
            memberId, accountId: acc.id, accountRef: acc.accountRef, companyName: acc.companyName, role,
            customerId: customer.id, customerEmail: customer.emailAddress, customerName: customerName(customer.firstName, customer.lastName),
            ownerName: acc.customerName, ownerEmail: acc.customerEmail, creditLimitMinor: acc.creditLimitMinor, currencyCode: acc.currencyCode,
            storefrontUrl, businessName,
        }, actor);
        Logger.info(`Member ${customer.emailAddress} ${opts.invite ? 'invited to' : 'added to'} ${acc.accountRef || acc.id} as ${role}`, loggerCtx);
        return this.requireMember(acc.id, memberId);
    }

    /** Pending company-account invitations addressed to a customer in a channel. */
    async pendingMembershipsForCustomer(channelId: number, customerId: number): Promise<MemberInvitation[]> {
        const rows: any[] = await this.db.query(
            `SELECT m.id, m.accountId, m.role, m.createdAt, a.accountRef, a.companyName, c.\`firstName\` AS ownerFirstName, c.\`lastName\` AS ownerLastName
             FROM ${T.member} m JOIN ${T.account} a ON a.id = m.accountId LEFT JOIN customer c ON c.id = a.customerId
             WHERE m.customerId = ? AND a.channelId = ? AND m.status = 'pending' AND a.status <> 'closed' ORDER BY m.createdAt ASC, m.id ASC`,
            [Number(customerId), Number(channelId)],
        );
        return (rows ?? []).map(r => ({
            id: Number(r.id), accountId: Number(r.accountId), accountRef: r.accountRef ?? null, companyName: r.companyName ?? null,
            role: String(r.role) as MemberRole, invitedBy: customerName(r.ownerFirstName, r.ownerLastName) || null, createdAt: toIso(r.createdAt) || '',
        }));
    }

    /**
     * The invited customer accepts or declines a pending membership. Only
     * that customer, in the account's channel, can answer it (404
     * otherwise). Accepting is refused (409 `owns_account`) while they hold
     * an open account of their own. Accept publishes `member.added`, decline
     * removes the row and logs `member.declined`.
     */
    async respondToMembership(channelId: number, customerId: number, memberId: number, accept: boolean): Promise<{ member: MemberRow | null; account: AccountRow | null }> {
        const rows: any[] = await this.db.query(
            `SELECT m.id, m.accountId FROM ${T.member} m JOIN ${T.account} a ON a.id = m.accountId
             WHERE m.id = ? AND m.customerId = ? AND a.channelId = ? AND m.status = 'pending'`,
            [Number(memberId), Number(customerId), Number(channelId)],
        );
        if (!rows?.length) throw new BusinessCreditError(404, 'member_invitation_not_found', 'No pending invitation with that id for you');
        const acc = await this.requireAccount(Number(rows[0].accountId));
        const m = await this.requireMember(acc.id, Number(memberId));
        if (!accept) {
            await this.db.query(`DELETE FROM ${T.member} WHERE id = ? AND customerId = ? AND status = 'pending'`, [m.id, Number(customerId)]);
            await this.logEvent(acc.channelId, acc.id, 'member.declined', {
                memberId: m.id, accountId: acc.id, accountRef: acc.accountRef, customerId: m.customerId, customerEmail: m.customerEmail, role: m.role,
            }, `customer:${m.customerEmail}`);
            return { member: null, account: null };
        }
        if (acc.status === 'closed') throw new BusinessCreditError(409, 'account_closed', 'That account is closed');
        const owns = await this.getAccountForCustomer(acc.channelId, Number(customerId));
        if (owns && owns.status !== 'closed') throw new BusinessCreditError(409, 'owns_account', 'You hold your own credit account in this channel');
        const res = await this.db.query(
            `UPDATE ${T.member} SET status = 'active' WHERE id = ? AND customerId = ? AND status = 'pending'`, [m.id, Number(customerId)], { needAffected: true },
        );
        if (Number(res?.affectedRows ?? res?.rowCount ?? 1) === 0) throw new BusinessCreditError(404, 'member_invitation_not_found', 'No pending invitation with that id for you');
        let storefrontUrl = '';
        let businessName: string | null = null;
        try {
            storefrontUrl = `${await this.configService.resolveStorefrontBaseUrl(acc.channelId)}/account/credit`;
            businessName = (await this.configService.getConfig(acc.channelId)).businessName;
        } catch { /* optional */ }
        await this.logEvent(acc.channelId, acc.id, 'member.added', {
            memberId: m.id, accountId: acc.id, accountRef: acc.accountRef, companyName: acc.companyName, role: m.role,
            customerId: m.customerId, customerEmail: m.customerEmail, customerName: m.customerName,
            ownerName: acc.customerName, ownerEmail: acc.customerEmail, creditLimitMinor: acc.creditLimitMinor, currencyCode: acc.currencyCode,
            storefrontUrl, businessName, accepted: true,
        }, `customer:${m.customerEmail}`);
        Logger.info(`Member ${m.customerEmail} accepted ${acc.accountRef || acc.id} as ${m.role}`, loggerCtx);
        return { member: await this.requireMember(acc.id, m.id), account: await this.requireAccount(acc.id) };
    }

    async updateMemberRole(accountId: number, memberId: number, role: MemberRole | string, actor: string | null): Promise<MemberRow> {
        const m = await this.requireMember(accountId, memberId);
        const next = this.memberRoleFrom(role, m.role);
        if (next === m.role) return m;
        await this.db.query(`UPDATE ${T.member} SET role = ? WHERE id = ?`, [next, m.id]);
        const acc = await this.requireAccount(accountId);
        await this.logEvent(acc.channelId, acc.id, 'member.role_changed', {
            memberId: m.id, accountId: acc.id, accountRef: acc.accountRef, customerId: m.customerId, customerEmail: m.customerEmail,
            customerName: m.customerName, oldRole: m.role, role: next,
        }, actor);
        return this.requireMember(accountId, memberId);
    }

    async removeMember(accountId: number, memberId: number, actor: string | null): Promise<MemberRow> {
        const m = await this.requireMember(accountId, memberId);
        await this.db.query(`DELETE FROM ${T.member} WHERE id = ?`, [m.id]);
        const acc = await this.requireAccount(accountId);
        await this.logEvent(acc.channelId, acc.id, 'member.removed', {
            memberId: m.id, accountId: acc.id, accountRef: acc.accountRef, companyName: acc.companyName, customerId: m.customerId,
            customerEmail: m.customerEmail, customerName: m.customerName, role: m.role, ownerEmail: acc.customerEmail,
        }, actor);
        Logger.info(`Member ${m.customerEmail} removed from ${acc.accountRef || acc.id}`, loggerCtx);
        return m;
    }

    // ── Invitations ─────────────────────────────────────────────────────
    private async invitationRow(where: string, params: any[]): Promise<any | null> {
        const rows = await this.db.query(`SELECT * FROM ${T.invitation} WHERE ${where} LIMIT 1`, params);
        return rows?.length ? rows[0] : null;
    }

    private async mapInvitation(row: any, baseUrlByChannel: Map<number, string> = new Map()): Promise<InvitationRow> {
        const channelId = Number(row.channelId);
        let base = baseUrlByChannel.get(channelId);
        if (base === undefined) {
            base = await this.configService.resolveStorefrontBaseUrl(channelId).catch(() => '');
            baseUrlByChannel.set(channelId, base);
        }
        return this.rowToInvitation(row, base);
    }

    async getInvitation(id: number): Promise<InvitationRow | null> {
        const row = await this.invitationRow('id = ?', [Number(id)]);
        return row ? this.mapInvitation(row) : null;
    }

    private async requireInvitation(id: number): Promise<InvitationRow> {
        const inv = await this.getInvitation(id);
        if (!inv) throw new BusinessCreditError(404, 'invitation_not_found', `Invitation ${id} not found`);
        return inv;
    }

    async listInvitations(params: ListInvitationsParams = {}): Promise<Paged<InvitationRow>> {
        const { page, pageSize, offset } = pageParams(params.page, params.pageSize);
        const where: string[] = [];
        const sqlParams: any[] = [];
        if (params.channelId) { where.push('channelId = ?'); sqlParams.push(Number(params.channelId)); }
        if (params.status && params.status !== 'all' && INVITATION_STATUSES.includes(params.status)) {
            if (params.status === 'pending') { where.push(`status = 'pending' AND expiresAt > ?`); sqlParams.push(toSqlDateTime(new Date())); }
            else if (params.status === 'expired') { where.push(`(status = 'expired' OR (status = 'pending' AND expiresAt <= ?))`); sqlParams.push(toSqlDateTime(new Date())); }
            else { where.push('status = ?'); sqlParams.push(params.status); }
        }
        const email = String(params.email || '').trim().toLowerCase();
        if (email) { where.push('email LIKE ?'); sqlParams.push(`%${email}%`); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const [countRow] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.invitation} ${whereSql}`, sqlParams);
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.invitation} ${whereSql} ORDER BY (CASE WHEN status = 'pending' THEN 0 ELSE 1 END), createdAt DESC, id DESC LIMIT ${pageSize} OFFSET ${offset}`,
            sqlParams,
        );
        const cache = new Map<number, string>();
        const items: InvitationRow[] = [];
        for (const r of rows ?? []) items.push(await this.mapInvitation(r, cache));
        return { items, total: Number(countRow?.n || 0), page, pageSize };
    }

    /** What an `invitation.created` e-mail needs; `resend` marks a second send of the same link. */
    private invitationEventPayload(inv: InvitationRow, cfg: { businessName: string | null; notifyEmail: string | null; invitationDays: number }, resend: boolean, customer: CustomerLite | null): Record<string, unknown> {
        return {
            invitationId: inv.id, email: inv.email, customerEmail: inv.email, customerId: inv.customerId,
            customerName: customer ? customerName(customer.firstName, customer.lastName) : '', companyName: inv.companyName,
            creditLimitMinor: inv.creditLimitMinor, termsDays: inv.termsDays, currencyCode: inv.currencyCode, message: inv.message,
            token: inv.token, acceptUrl: inv.acceptUrl, expiresAt: inv.expiresAt, invitationDays: cfg.invitationDays,
            businessName: cfg.businessName, notifyEmail: cfg.notifyEmail, sentCount: inv.sentCount, resend,
        };
    }

    /**
     * Invite a business to open an account on pre-agreed terms (premium
     * `invitations`). The link expires after `invitationDays`. Publishes
     * `invitation.created` with the token and `acceptUrl`
     * (`<storefrontBaseUrl>/account/credit/accept?token=…`).
     */
    async createInvitation(channelId: number, input: CreateInvitationInput, actor: string | null): Promise<InvitationRow> {
        const chId = Number(channelId);
        if (!chId) throw new BusinessCreditError(400, 'bad_channel', 'channelId is required');
        if (!hasPremium()) {
            noteLocked('invitations');
            throw new BusinessCreditError(402, 'licence_required', 'Credit invitations need a licence', { feature: 'invitations' });
        }
        const email = strOrNull(input?.email, 191)?.toLowerCase() ?? null;
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BusinessCreditError(400, 'email_required', 'A valid e-mail address is required');
        const cfg = await this.configService.getConfig(chId);
        const limit = Math.max(0, money(input?.creditLimitMinor));
        if (limit <= 0) throw new BusinessCreditError(400, 'bad_limit', 'creditLimitMinor must be > 0');
        const terms = intIn(input?.termsDays ?? cfg.defaultTermsDays, 0, 365, cfg.defaultTermsDays);
        const currency = String(input?.currencyCode || cfg.currencyCode || 'GBP').toUpperCase().slice(0, 8);
        const customer = await this.customerByEmail(email);
        if (customer) {
            const existing = await this.getAccountForCustomer(chId, customer.id);
            if (existing && existing.status !== 'closed') {
                throw new BusinessCreditError(409, 'account_exists', 'That customer already has a credit account in this channel', { accountId: existing.id });
            }
        }
        const open = await this.invitationRow('channelId = ? AND email = ? AND status = ? AND expiresAt > ?', [chId, email, 'pending', toSqlDateTime(new Date())]);
        if (open) throw new BusinessCreditError(409, 'invitation_pending', 'An invitation for that e-mail is still open — resend or revoke it', { invitationId: Number(open.id) });

        const now = new Date();
        const token = generateInvitationToken();
        const res = await this.db.query(
            `INSERT INTO ${T.invitation} (channelId, email, customerId, token, creditLimitMinor, termsDays, currencyCode, companyName, message, status,
                expiresAt, sentCount, lastSentAt, createdBy, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 1, NOW(3), ?, NOW(3), NOW(3))`,
            [chId, email, customer?.id ?? null, token, limit, terms, currency, strOrNull(input?.companyName, 191), strOrNull(input?.message, 4000),
             toSqlDateTime(invitationExpiry(now, cfg.invitationDays)), actor],
            { needInsertId: true },
        );
        const inv = await this.requireInvitation(Number(res.insertId));
        await this.logEvent(chId, null, 'invitation.created', this.invitationEventPayload(inv, cfg, false, customer), actor);
        Logger.info(`Credit invitation #${inv.id} created for ${email} (limit ${limit} ${currency}, expires ${inv.expiresAt.slice(0, 10)})`, loggerCtx);
        return inv;
    }

    async revokeInvitation(id: number, actor: string | null): Promise<InvitationRow> {
        const inv = await this.requireInvitation(id);
        if (inv.status === 'accepted') throw new BusinessCreditError(409, 'invitation_accepted', 'An accepted invitation cannot be revoked');
        if (inv.status === 'revoked') return inv;
        await this.db.query(`UPDATE ${T.invitation} SET status = 'revoked', updatedAt = NOW(3) WHERE id = ?`, [inv.id]);
        await this.logEvent(inv.channelId, null, 'invitation.revoked', { invitationId: inv.id, email: inv.email, companyName: inv.companyName }, actor);
        return this.requireInvitation(inv.id);
    }

    /** Send the same link again: bumps `sentCount` / `lastSentAt` and republishes `invitation.created` (`resend: true`). Only pending invitations. */
    async resendInvitation(id: number, actor: string | null): Promise<InvitationRow> {
        if (!hasPremium()) {
            noteLocked('invitations');
            throw new BusinessCreditError(402, 'licence_required', 'Credit invitations need a licence', { feature: 'invitations' });
        }
        const inv = await this.requireInvitation(id);
        if (inv.status !== 'pending') throw new BusinessCreditError(409, 'not_pending', `Invitation is ${inv.status}`);
        await this.db.query(`UPDATE ${T.invitation} SET sentCount = sentCount + 1, lastSentAt = NOW(3), updatedAt = NOW(3) WHERE id = ?`, [inv.id]);
        const fresh = await this.requireInvitation(inv.id);
        const cfg = await this.configService.getConfig(inv.channelId);
        const customer = fresh.customerId ? await this.customerById(fresh.customerId) : await this.customerByEmail(fresh.email);
        await this.logEvent(inv.channelId, null, 'invitation.created', this.invitationEventPayload(fresh, cfg, true, customer), actor);
        return fresh;
    }

    /** Public, token-addressed lookup for the accept page: no e-mail in full, no token echoed back. `null` for unknown tokens. */
    async getInvitationByToken(token: string): Promise<PublicInvitation | null> {
        if (!isInvitationTokenShape(token)) return null;
        const row = await this.invitationRow('token = ?', [token]);
        if (!row) return null;
        const inv = this.rowToInvitation(row, '');
        let businessName: string | null = null;
        let zeroLimitNoLimit = false;
        try {
            const cfg = await this.configService.getConfig(inv.channelId);
            businessName = cfg.businessName;
            zeroLimitNoLimit = !!cfg.zeroLimitNoLimit;
        } catch { /* optional */ }
        return {
            status: inv.status, email: maskEmail(inv.email), companyName: inv.companyName, creditLimitMinor: inv.creditLimitMinor,
            noLimit: isNoLimit(inv.creditLimitMinor, zeroLimitNoLimit),
            termsDays: inv.termsDays, currencyCode: inv.currencyCode, message: inv.message, expiresAt: inv.expiresAt, businessName, channelId: inv.channelId,
        };
    }

    /**
     * The invitee (signed in, same e-mail) accepts: an active account on
     * the invited terms, `approvedBy: 'invitation'`, first review one
     * cycle out. A closed account of theirs is reopened on those terms;
     * any other existing account → 409 `account_exists`. Publishes
     * `account.created` + `invitation.accepted`.
     */
    async acceptInvitation(token: string, input: AcceptInvitationInput): Promise<{ invitation: InvitationRow; account: AccountRow }> {
        if (!isInvitationTokenShape(token)) throw new BusinessCreditError(404, 'invitation_not_found', 'Invitation not found');
        const row = await this.invitationRow('token = ?', [token]);
        if (!row) throw new BusinessCreditError(404, 'invitation_not_found', 'Invitation not found');
        const customerId = Number(input?.customerId);
        const customer = await this.customerById(customerId);
        if (!customer) throw new BusinessCreditError(409, 'no_customer', `Customer ${customerId} does not exist`);
        const check = canAcceptInvitation({ status: String(row.status), expiresAt: row.expiresAt, email: String(row.email) }, input?.email || customer.emailAddress);
        if (!check.ok) {
            if (check.reason === 'email_mismatch') throw new BusinessCreditError(403, 'email_mismatch', 'This invitation was sent to a different e-mail address');
            throw new BusinessCreditError(409, check.reason === 'expired' ? 'invitation_expired' : 'invitation_not_pending', `Invitation is ${check.status}`, { status: check.status });
        }
        const inv = await this.mapInvitation(row);
        const cfg = await this.configService.getConfig(inv.channelId);
        const existing = await this.getAccountForCustomer(inv.channelId, customer.id);
        if (existing && existing.status !== 'closed') {
            throw new BusinessCreditError(409, 'account_exists', 'You already have a credit account in this channel', { accountId: existing.id });
        }
        const actor = 'invitation';
        let account: AccountRow;
        if (existing) {
            // Reopen the closed account on the invited terms.
            await this.db.query(`UPDATE ${T.account} SET status = 'suspended', closedAt = NULL, updatedAt = NOW(3) WHERE id = ?`, [existing.id]);
            await this.updateAccount(existing.id, { termsDays: inv.termsDays, companyName: inv.companyName || existing.companyName, billingEmail: existing.billingEmail || inv.email }, actor);
            await this.adjustLimit(existing.id, { newLimitMinor: inv.creditLimitMinor, kind: 'permanent', reason: `Invitation #${inv.id} accepted` }, actor);
            await this.setStatus(existing.id, 'active', `Invitation #${inv.id} accepted`, actor);
            const reviewAt = initialReviewAt(new Date(), cfg.reviewEveryMonths);
            await this.db.query(`UPDATE ${T.account} SET reviewAt = ?, approvedBy = ?, updatedAt = NOW(3) WHERE id = ?`, [reviewAt ? toSqlDateTime(reviewAt) : null, actor, existing.id]);
            account = await this.requireAccount(existing.id);
        } else {
            account = await this.createAccount({
                channelId: inv.channelId, customerId: customer.id, creditLimitMinor: inv.creditLimitMinor, termsDays: inv.termsDays,
                currencyCode: inv.currencyCode, companyName: inv.companyName, billingEmail: inv.email, status: 'active',
            }, actor);
        }
        await this.db.query(
            `UPDATE ${T.invitation} SET status = 'accepted', acceptedAt = NOW(3), accountId = ?, customerId = ?, updatedAt = NOW(3) WHERE id = ?`,
            [account.id, customer.id, inv.id],
        );
        await this.logEvent(inv.channelId, account.id, 'invitation.accepted', {
            invitationId: inv.id, accountId: account.id, accountRef: account.accountRef, email: inv.email, customerId: customer.id,
            customerEmail: customer.emailAddress, customerName: customerName(customer.firstName, customer.lastName), companyName: account.companyName,
            creditLimitMinor: account.creditLimitMinor, termsDays: account.termsDays, currencyCode: account.currencyCode,
            reviewAt: account.reviewAt, businessName: cfg.businessName, notifyEmail: cfg.notifyEmail,
        }, actor);
        Logger.info(`Credit invitation #${inv.id} accepted by ${customer.emailAddress} → account ${account.accountRef}`, loggerCtx);
        return { invitation: await this.requireInvitation(inv.id), account };
    }

    /** Daily sweep (dunning cron): pending invitations past `expiresAt` → `expired`. Returns how many. */
    async expireInvitations(now: Date = new Date()): Promise<number> {
        const rows: any[] = await this.db.query(
            `SELECT id, channelId, email, companyName FROM ${T.invitation} WHERE status = 'pending' AND expiresAt <= ?`, [toSqlDateTime(now)],
        );
        let n = 0;
        for (const r of rows ?? []) {
            try {
                await this.db.query(`UPDATE ${T.invitation} SET status = 'expired', updatedAt = NOW(3) WHERE id = ? AND status = 'pending'`, [Number(r.id)]);
                await this.logEvent(Number(r.channelId), null, 'invitation.expired', { invitationId: Number(r.id), email: r.email, companyName: r.companyName ?? null }, 'system');
                n++;
            } catch (e: any) {
                Logger.error(`Could not expire invitation ${r.id}: ${e.message}`, loggerCtx);
            }
        }
        return n;
    }

    // ── Reviews ─────────────────────────────────────────────────────────
    /** An admin completed a credit review: `reviewAt += reviewEveryMonths` (from now when that would still be in the past). Event `account.reviewed`. */
    async markReviewed(accountId: number, note: string | null | undefined, actor: string | null): Promise<AccountRow> {
        const acc = await this.requireAccount(accountId);
        if (acc.status === 'closed') throw new BusinessCreditError(409, 'account_closed', 'A closed account is not reviewed');
        const cfg = await this.configService.getConfig(acc.channelId);
        const now = new Date();
        const next = nextReviewAt(acc.reviewAt, now, cfg.reviewEveryMonths);
        const why = strOrNull(note, 500);
        await this.db.query(
            `UPDATE ${T.account} SET reviewAt = ?, reviewNote = ?, updatedAt = NOW(3) WHERE id = ?`, [next ? toSqlDateTime(next) : null, why, acc.id],
        );
        await this.logEvent(acc.channelId, acc.id, 'account.reviewed', {
            accountId: acc.id, accountRef: acc.accountRef, companyName: acc.companyName, customerEmail: acc.customerEmail, customerName: acc.customerName,
            note: why, previousReviewAt: acc.reviewAt, reviewAt: next ? next.toISOString() : null, reviewEveryMonths: cfg.reviewEveryMonths,
            creditLimitMinor: acc.creditLimitMinor, exposureMinor: acc.exposureMinor, overdueMinor: acc.overdueMinor, currencyCode: acc.currencyCode,
        }, actor);
        Logger.info(`Credit review done on ${acc.accountRef || acc.id}; next ${next ? next.toISOString().slice(0, 10) : 'never'}`, loggerCtx);
        return this.requireAccount(acc.id);
    }

    // ── Customer picker ─────────────────────────────────────────────────
    async searchCustomers(channelId: number, q: string, limit = 20): Promise<CustomerSearchRow[]> {
        const term = String(q || '').trim().toLowerCase();
        if (!term) return [];
        const like = `%${term}%`;
        const safe = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
        const byId = /^\d+$/.test(term) ? ' OR c.id = ?' : '';
        const rows: any[] = await this.db.query(
            `SELECT c.id, c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\`, a.id AS accountId, a.status AS accountStatus
             FROM customer c LEFT JOIN ${T.account} a ON a.customerId = c.id AND a.channelId = ?
             WHERE c.\`deletedAt\` IS NULL AND (LOWER(c.\`emailAddress\`) LIKE ? OR LOWER(CONCAT(COALESCE(c.\`firstName\`, ''), ' ', COALESCE(c.\`lastName\`, ''))) LIKE ?${byId})
             ORDER BY c.id DESC LIMIT ${safe}`,
            byId ? [Number(channelId), like, like, Number(term)] : [Number(channelId), like, like],
        );
        return (rows ?? []).map(r => ({
            id: Number(r.id), firstName: String(r.firstName || ''), lastName: String(r.lastName || ''),
            name: customerName(r.firstName, r.lastName, String(r.emailAddress || '')), emailAddress: String(r.emailAddress || ''),
            hasAccount: r.accountId != null, accountId: numOrNull(r.accountId), accountStatus: r.accountStatus ? (String(r.accountStatus) as AccountStatus) : null,
        }));
    }
}
