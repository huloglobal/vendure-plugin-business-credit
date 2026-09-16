import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventBus, Logger, Order, RequestContext, TransactionalConnection } from '@vendure/core';

import { ACCOUNT_STATUSES, AccountStatus, ApplicationStatus, ensureBusinessCreditSchema, T } from '../schema';
import { hasPremium, noteLocked } from '../runtime';
import { ConfigService } from './config.service';
import {
    agingBuckets, computeAvailability, daysPastDue, effectiveLimit, invoiceBalance, invoiceDueDate, InvoiceLike, isInvoiceOverdue,
    OPEN_INVOICE_STATUSES, summariseInvoices,
} from './credit-math';
import { BusinessCreditEvent, PUBLISHED_EVENT_TYPES, writeEventRow } from './events';
import {
    AccountRow, AdjustLimitInput, ApplicationRow, ApproveApplicationInput, Availability, BusinessCreditError, CreateAccountInput,
    CustomerSearchRow, Dashboard, EventRow, InvoiceRow, LimitChangeRow, ListAccountsParams, Paged, SubmitApplicationInput,
    UpdateAccountPatch,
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

const ACCOUNT_SELECT = `a.*, c.firstName AS customerFirstName, c.lastName AS customerLastName, c.emailAddress AS customerEmail`;
const ACCOUNT_FROM = `${T.account} a LEFT JOIN customer c ON c.id = a.customerId`;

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
 */
@Injectable()
export class AccountsService implements OnModuleInit {
    constructor(
        private connection: TransactionalConnection,
        private configService: ConfigService,
        private eventBus: EventBus,
    ) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e.message}`, loggerCtx);
        }
    }

    // ── Mapping ─────────────────────────────────────────────────────────
    private baseAccount(row: any): Omit<AccountRow, 'exposureMinor' | 'creditBalanceMinor' | 'effectiveLimitMinor' | 'availableMinor' | 'overdueMinor' | 'oldestOverdueDays' | 'openInvoiceCount'> {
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
        const [invoices, credits] = await Promise.all([this.openInvoicesFor(ids), this.creditBalancesFor(ids)]);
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
                overdueMinor: summary.overdueMinor,
                oldestOverdueDays: summary.oldestOverdueDays,
                openInvoiceCount: summary.openCount,
            };
        });
    }

    // ── Accounts: read ──────────────────────────────────────────────────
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
            where.push(`(LOWER(COALESCE(a.companyName, '')) LIKE ? OR LOWER(COALESCE(a.accountRef, '')) LIKE ? OR LOWER(COALESCE(c.emailAddress, '')) LIKE ?
                OR LOWER(CONCAT(COALESCE(c.firstName, ''), ' ', COALESCE(c.lastName, ''))) LIKE ? OR LOWER(COALESCE(a.billingEmail, '')) LIKE ?)`);
            sqlParams.push(like, like, like, like, like);
        }
        if (params.overdueOnly) {
            // Grace is applied in JS below; this prefilter only avoids loading accounts with nothing past due at all.
            where.push(`EXISTS (SELECT 1 FROM ${T.invoice} i WHERE i.accountId = a.id AND (i.status = 'overdue'
                OR (i.status IN ('open', 'part_paid') AND i.dueAt < NOW(3))))`);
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
        };
    }

    // ── Accounts: write ─────────────────────────────────────────────────
    private async customerById(customerId: number): Promise<{ id: number; firstName: string; lastName: string; emailAddress: string } | null> {
        const rows = await this.db.query(
            `SELECT id, firstName, lastName, emailAddress FROM customer WHERE id = ? AND deletedAt IS NULL`, [Number(customerId)],
        );
        if (!rows?.length) return null;
        const r = rows[0];
        return { id: Number(r.id), firstName: String(r.firstName || ''), lastName: String(r.lastName || ''), emailAddress: String(r.emailAddress || '') };
    }

    private async customerByEmail(email: string): Promise<{ id: number; firstName: string; lastName: string; emailAddress: string } | null> {
        const e = String(email || '').trim().toLowerCase();
        if (!e) return null;
        const rows = await this.db.query(
            `SELECT id, firstName, lastName, emailAddress FROM customer WHERE LOWER(emailAddress) = ? AND deletedAt IS NULL ORDER BY id DESC LIMIT 1`, [e],
        );
        if (!rows?.length) return null;
        const r = rows[0];
        return { id: Number(r.id), firstName: String(r.firstName || ''), lastName: String(r.lastName || ''), emailAddress: String(r.emailAddress || '') };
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
        const res = await this.db.query(
            `INSERT INTO ${T.account} (channelId, customerId, status, currencyCode, creditLimitMinor, termsDays, graceDays, requirePurchaseOrder,
                companyName, companyNumber, vatNumber, billingEmail, notes, approvedAt, approvedBy, createdAt, updatedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${status === 'active' ? 'NOW(3)' : 'NULL'}, ?, NOW(3), NOW(3))`,
            [channelId, customerId, status, currency, creditLimitMinor, termsDays, graceDays, requirePo ? 1 : 0,
             strOrNull(input.companyName, 191), strOrNull(input.companyNumber, 64), strOrNull(input.vatNumber, 64),
             strOrNull(input.billingEmail, 191)?.toLowerCase() ?? null, strOrNull(input.notes, 4000), status === 'active' ? actor : null],
            { needInsertId: true },
        );
        const id = Number(res.insertId);
        const accountRef = `BC-${String(id).padStart(6, '0')}`;
        await this.db.query(`UPDATE ${T.account} SET accountRef = ? WHERE id = ?`, [accountRef, id]);
        await this.logEvent(channelId, id, 'account.created', {
            customerId, customerEmail: customer.emailAddress, status, creditLimitMinor, termsDays, currencyCode: currency, accountRef,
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
            await this.db.query(
                `UPDATE ${T.account} SET status = 'active', holdReason = NULL, suspendedAt = NULL,
                    approvedAt = COALESCE(approvedAt, NOW(3)), approvedBy = COALESCE(approvedBy, ?), updatedAt = NOW(3) WHERE id = ?`,
                [actor, acc.id],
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
            `SELECT a.id, a.channelId, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt, c.emailAddress AS customerEmail,
                    a.billingEmail, a.companyName, a.currencyCode, c.firstName, c.lastName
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
     * a premium feature and can be switched off per channel; admins can
     * always create one on a customer's behalf (`byAdmin`).
     */
    async submitApplication(
        channelId: number, input: SubmitApplicationInput,
        opts: { customerId?: number | null; ip?: string | null; byAdmin?: boolean; actor?: string | null } = {},
    ): Promise<ApplicationRow> {
        const chId = Number(channelId);
        if (!chId) throw new BusinessCreditError(400, 'bad_channel', 'channelId is required');
        const cfg = await this.configService.getConfig(chId);
        if (!opts.byAdmin) {
            if (!hasPremium()) {
                noteLocked('storefront_applications');
                throw new BusinessCreditError(402, 'licence_required', 'Storefront credit applications need a licence', { feature: 'storefront_applications' });
            }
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
            `SELECT id FROM ${T.application} WHERE channelId = ? AND status = 'pending' AND (LOWER(email) = ? ${customerId ? 'OR customerId = ?' : ''}) LIMIT 1`,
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
        return (await this.getApplication(id)) as ApplicationRow;
    }

    /** Approve: creates the account (or updates an existing one) and activates it. */
    async approveApplication(id: number, input: ApproveApplicationInput, actor: string | null): Promise<{ application: ApplicationRow; account: AccountRow }> {
        const app = await this.requireApplication(id);
        if (app.status !== 'pending') throw new BusinessCreditError(409, 'not_pending', `Application is ${app.status}`);
        const customer = app.customerId ? await this.customerById(app.customerId) : await this.customerByEmail(app.email);
        if (!customer) throw new BusinessCreditError(409, 'no_customer', `No customer exists for ${app.email} — ask them to register first`);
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
        await this.logEvent(app.channelId, account.id, 'application.approved', {
            applicationId: app.id, accountId: account.id, accountRef: account.accountRef, email: app.email, customerEmail: customer.emailAddress,
            customerName: customerName(customer.firstName, customer.lastName, app.contactName || ''), companyName: app.companyName,
            creditLimitMinor: limit, termsDays: terms, currencyCode: account.currencyCode, note,
        }, actor);
        Logger.info(`Credit application #${app.id} approved → account ${account.accountRef} (limit ${limit})`, loggerCtx);
        return { application: (await this.getApplication(app.id)) as ApplicationRow, account };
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
    async dashboard(channelId?: number | null, now: Date = new Date()): Promise<Dashboard> {
        const chWhere = channelId ? 'WHERE a.channelId = ?' : '';
        const chParams = channelId ? [Number(channelId)] : [];
        const statusRows: any[] = await this.db.query(`SELECT a.status, COUNT(*) AS n FROM ${T.account} a ${chWhere} GROUP BY a.status`, chParams);
        const accountsByStatus: Record<AccountStatus, number> = { pending: 0, active: 0, suspended: 0, closed: 0 };
        for (const r of statusRows ?? []) if (r.status in accountsByStatus) accountsByStatus[r.status as AccountStatus] = Number(r.n || 0);
        const totalAccounts = Object.values(accountsByStatus).reduce((s, n) => s + n, 0);

        const invRows: any[] = await this.db.query(
            `SELECT i.id, i.accountId, i.amountMinor, i.paidMinor, i.lateFeeMinor, i.status, i.dueAt, a.graceDays, a.accountRef, a.companyName,
                    a.creditLimitMinor, a.status AS accountStatus, a.currencyCode, c.firstName, c.lastName, c.emailAddress
             FROM ${T.invoice} i JOIN ${T.account} a ON a.id = i.accountId LEFT JOIN customer c ON c.id = a.customerId
             WHERE i.status IN ('open', 'part_paid', 'overdue') ${channelId ? 'AND i.channelId = ?' : ''}
             LIMIT 20000`,
            chParams,
        );
        const invoices: Array<InvoiceLike & { accountId: number; graceDays: number }> = (invRows ?? []).map(r => ({
            accountId: Number(r.accountId), amountMinor: money(r.amountMinor), paidMinor: money(r.paidMinor), lateFeeMinor: money(r.lateFeeMinor),
            status: String(r.status), dueAt: r.dueAt, graceDays: Number(r.graceDays || 0),
        }));
        let totalExposureMinor = 0, totalOverdueMinor = 0, openInvoiceCount = 0, overdueInvoiceCount = 0;
        const due7 = { count: 0, amountMinor: 0 };
        const perAccount = new Map<number, { exposureMinor: number; overdueMinor: number; row: any }>();
        invoices.forEach((inv, idx) => {
            const balance = invoiceBalance(inv);
            if (balance <= 0) return;
            openInvoiceCount++;
            totalExposureMinor += balance;
            const overdue = isInvoiceOverdue(inv, inv.graceDays, now);
            if (overdue) { overdueInvoiceCount++; totalOverdueMinor += balance; }
            const s = summariseInvoices([inv], inv.graceDays, now);
            due7.count += s.dueIn7Count; due7.amountMinor += s.dueIn7Minor;
            const agg = perAccount.get(inv.accountId) || { exposureMinor: 0, overdueMinor: 0, row: invRows[idx] };
            agg.exposureMinor += balance;
            if (overdue) agg.overdueMinor += balance;
            perAccount.set(inv.accountId, agg);
        });
        const topExposures = Array.from(perAccount.entries())
            .sort((x, y) => y[1].exposureMinor - x[1].exposureMinor)
            .slice(0, 10)
            .map(([accountId, agg]) => ({
                accountId, accountRef: agg.row.accountRef ?? null, companyName: agg.row.companyName ?? null,
                customerName: customerName(agg.row.firstName, agg.row.lastName, agg.row.emailAddress || ''), customerEmail: agg.row.emailAddress ?? null,
                exposureMinor: agg.exposureMinor, overdueMinor: agg.overdueMinor, creditLimitMinor: money(agg.row.creditLimitMinor),
                status: String(agg.row.accountStatus) as AccountStatus,
            }));

        const [creditRow] = await this.db.query(
            `SELECT SUM(s.unallocatedMinor) AS credit FROM ${T.settlement} s JOIN ${T.account} a ON a.id = s.accountId
             WHERE s.status = 'completed' ${channelId ? 'AND a.channelId = ?' : ''}`, chParams,
        ).catch(() => [{ credit: 0 }]);
        const [pendingRow] = await this.db.query(
            `SELECT COUNT(*) AS n FROM ${T.application} WHERE status = 'pending' ${channelId ? 'AND channelId = ?' : ''}`, chParams,
        );
        let currencyCode = 'GBP';
        if (channelId) {
            try { currencyCode = (await this.configService.getConfig(Number(channelId))).currencyCode; } catch { /* default */ }
        } else if (invRows?.length) {
            currencyCode = String(invRows[0].currencyCode || 'GBP');
        }
        return {
            channelId: channelId ? Number(channelId) : null,
            accountsByStatus, totalAccounts,
            totalExposureMinor, totalOverdueMinor,
            creditBalanceHeldMinor: money(creditRow?.credit),
            dueIn7Days: due7,
            openInvoiceCount, overdueInvoiceCount,
            pendingApplications: Number(pendingRow?.n || 0),
            aging: agingBuckets(invoices, now),
            topExposures,
            currencyCode,
        };
    }

    // ── Customer picker ─────────────────────────────────────────────────
    async searchCustomers(channelId: number, q: string, limit = 20): Promise<CustomerSearchRow[]> {
        const term = String(q || '').trim().toLowerCase();
        if (!term) return [];
        const like = `%${term}%`;
        const safe = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
        const byId = /^\d+$/.test(term) ? ' OR c.id = ?' : '';
        const rows: any[] = await this.db.query(
            `SELECT c.id, c.firstName, c.lastName, c.emailAddress, a.id AS accountId, a.status AS accountStatus
             FROM customer c LEFT JOIN ${T.account} a ON a.customerId = c.id AND a.channelId = ?
             WHERE c.deletedAt IS NULL AND (LOWER(c.emailAddress) LIKE ? OR LOWER(CONCAT(COALESCE(c.firstName, ''), ' ', COALESCE(c.lastName, ''))) LIKE ?${byId})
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
