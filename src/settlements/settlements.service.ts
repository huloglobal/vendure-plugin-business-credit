// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventBus, Logger, TransactionalConnection } from '@vendure/core';

import { AccountsService, BusinessCreditError, BusinessCreditEvent, ConfigService, PUBLISHED_EVENT_TYPES } from '../accounts';
import { INVOICE_STATUSES, InvoiceStatus, LedgerKind, PLAN_STATUSES, PlanStatus, SETTLEMENT_METHODS, SETTLEMENT_STATUSES, SettlementMethod, T, ensureBusinessCreditSchema } from '../schema';
import { getPluginOptions, hasPremium, noteLocked } from '../runtime';
import { getStripeKeyForChannelId } from '../stripe-key';
import { StripeSignatureError, verifyStripeSignature } from '../stripe-signature';
import { parseInvoiceLines } from '../accounts/credit-math';
import { daysOverdue } from './aging';
import { AllocationError, allocateExplicit, allocateOldestFirst, reverseProportionally } from './allocation';
import {
    PlanError, applyPaymentToInstalments, buildInstalments, markOverdueInstalments, parseInstalments, planProgress, reversePaymentFromInstalments,
} from './plans';
import {
    buildTopUpSessionParams,
    FetchLike, buildCheckoutSessionParams, createCheckoutSession, fromStripeAmount, parseBusinessCreditMetadata, resolveWebhookSecret,
} from './stripe-checkout';
import {
    AllocationInput, ApplyCreditResult, CreatePlanInput, ExportFilters, ExportKind, Instalment, InvoiceFilters, InvoiceRow, LedgerRow, Paged,
    PayLinkResult, PlanFilters, PlanRow, RecordSettlementInput, RecordSettlementResult, RequestPlanInput, SettlementAllocation, SettlementFilters,
    SettlementRow, SettlementsError, WebhookOutcome,
} from './types';

const loggerCtx = 'BusinessCredit:Settlements';

/** Invoice statuses that can still take money. */
export const OPEN_INVOICE_STATUSES: InvoiceStatus[] = ['open', 'part_paid', 'overdue'];

// ── Row helpers (tolerant of string/Date/bigint-as-string) ──────────
export function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value as any);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC — accepted by MariaDB DATETIME(3) and Postgres TIMESTAMP. */
export function toSqlDateTime(d: Date): string {
    return d.toISOString().slice(0, 23).replace('T', ' ');
}

function num(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function parseJson<T>(v: unknown, fallback: T): T {
    if (v === null || v === undefined || v === '') return fallback;
    if (typeof v !== 'string') return v as T;
    try { return JSON.parse(v) as T; } catch { return fallback; }
}

function clampPage(page?: number, pageSize?: number): { page: number; pageSize: number; offset: number } {
    const p = Math.max(1, Math.floor(num(page, 1)) || 1);
    const ps = Math.max(1, Math.min(500, Math.floor(num(pageSize, 50)) || 50));
    return { page: p, pageSize: ps, offset: (p - 1) * ps };
}

function placeholders(n: number): string {
    return Array.from({ length: n }, () => '?').join(', ');
}

export function csvEscape(v: unknown): string {
    if (v === null || v === undefined) return '';
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Text a spreadsheet would run as a formula (customer-entered company names,
    // purchase orders, references) gets a leading apostrophe; numbers stay numbers.
    if (typeof v !== 'number' && typeof v !== 'bigint' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function mapInvoiceRow(r: any, now: Date = new Date()): InvoiceRow {
    const status = String(r.status) as InvoiceStatus;
    const amount = num(r.amountMinor);
    const paid = num(r.paidMinor);
    const fee = num(r.lateFeeMinor);
    const settled = status === 'paid' || status === 'written_off' || status === 'void';
    const balance = settled ? 0 : Math.max(0, amount + fee - paid);
    const customerName = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
    return {
        id: num(r.id), accountId: num(r.accountId), channelId: num(r.channelId), customerId: num(r.customerId),
        orderId: r.orderId === null || r.orderId === undefined ? null : num(r.orderId),
        orderCode: r.orderCode ?? null,
        invoiceNumber: String(r.invoiceNumber),
        currencyCode: String(r.currencyCode || 'GBP'),
        amountMinor: amount, paidMinor: paid, lateFeeMinor: fee, balanceMinor: balance,
        status,
        issuedAt: toIso(r.issuedAt) || '', dueAt: toIso(r.dueAt) || '', paidAt: toIso(r.paidAt),
        daysOverdue: balance > 0 ? daysOverdue(r.dueAt, now) : 0,
        purchaseOrder: r.purchaseOrder ?? null,
        remindersSent: parseJson<number[]>(r.remindersSent, []),
        lastReminderAt: toIso(r.lastReminderAt), lastFeeAppliedAt: toIso(r.lastFeeAppliedAt),
        payLinkRef: r.payLinkRef ?? null, notes: r.notes ?? null,
        source: r.orderId === null || r.orderId === undefined ? 'manual' : 'order',
        lines: parseInvoiceLines(r.lineItems),
        createdAt: toIso(r.createdAt) || '', updatedAt: toIso(r.updatedAt) || '',
        ...(r.companyName !== undefined ? { companyName: r.companyName ?? null } : {}),
        ...(r.emailAddress !== undefined ? { customerName: customerName || null, customerEmail: r.emailAddress ?? null } : {}),
    };
}

export function mapSettlementRow(r: any): SettlementRow {
    return {
        id: num(r.id), accountId: num(r.accountId), channelId: num(r.channelId),
        method: String(r.method) as SettlementMethod, status: String(r.status) as SettlementRow['status'],
        amountMinor: num(r.amountMinor), currencyCode: String(r.currencyCode || 'GBP'),
        reference: r.reference ?? null, providerRef: r.providerRef ?? null,
        receivedAt: toIso(r.receivedAt) || '',
        allocations: parseJson<SettlementAllocation[]>(r.allocations, []),
        unallocatedMinor: num(r.unallocatedMinor),
        refundedMinor: num(r.refundedMinor),
        note: r.note ?? null, actorName: r.actorName ?? null,
        createdAt: toIso(r.createdAt) || '', updatedAt: toIso(r.updatedAt) || '',
    };
}

export function mapLedgerRow(r: any): LedgerRow {
    return {
        id: num(r.id), accountId: num(r.accountId), channelId: num(r.channelId),
        kind: String(r.kind) as LedgerKind, amountMinor: num(r.amountMinor), currencyCode: String(r.currencyCode || 'GBP'),
        invoiceId: r.invoiceId === null || r.invoiceId === undefined ? null : num(r.invoiceId),
        invoiceNumber: r.invoiceNumber ?? null, orderCode: r.orderCode ?? null,
        settlementId: r.settlementId === null || r.settlementId === undefined ? null : num(r.settlementId),
        settlementMethod: (r.settlementMethod ?? null) as SettlementMethod | null,
        orderId: r.orderId === null || r.orderId === undefined ? null : num(r.orderId),
        reference: r.reference ?? null, note: r.note ?? null, actorName: r.actorName ?? null,
        createdAt: toIso(r.createdAt) || '',
    };
}

export function mapPlanRow(r: any): PlanRow {
    const instalments = parseInstalments(r.instalments);
    const progress = planProgress(instalments);
    return {
        id: num(r.id), invoiceId: num(r.invoiceId), accountId: num(r.accountId), channelId: num(r.channelId),
        status: String(r.status) as PlanStatus, instalments,
        note: r.note ?? null, createdBy: r.createdBy ?? null,
        createdAt: toIso(r.createdAt) || '', updatedAt: toIso(r.updatedAt) || '',
        totalMinor: progress.totalMinor, paidMinor: progress.paidMinor, remainingMinor: progress.remainingMinor,
        nextDueAt: progress.nextDueAt, nextInstalment: progress.nextInstalment, paidCount: progress.paidCount, overdueCount: progress.overdueCount,
        ...(r.invoiceNumber !== undefined ? { invoiceNumber: r.invoiceNumber ?? null } : {}),
        ...(r.invoiceCurrency !== undefined ? { currencyCode: r.invoiceCurrency ?? null } : {}),
        ...(r.invoiceStatus !== undefined ? { invoiceStatus: (r.invoiceStatus ?? null) as InvoiceStatus | null } : {}),
        ...(r.companyName !== undefined ? { companyName: r.companyName ?? null } : {}),
        ...(r.emailAddress !== undefined ? { customerEmail: r.emailAddress ?? null } : {}),
    };
}

interface AccountLite {
    id: number; channelId: number; customerId: number; status: string; currencyCode: string;
    billingEmail: string | null; companyName: string | null; customerEmail: string | null;
}

/**
 * Money in: settlements, allocation to invoices, the ledger, write-offs,
 * fees, refunds, Stripe pay links + webhook, CSV exports.
 *
 * Ledger sign convention: `charge` and `fee` are positive (the customer
 * owes more), `payment` / `credit_note` / `write_off` negative, `refund`
 * positive (reverses a payment), `adjustment` either. The account balance
 * is the plain sum, so statements are a running total of this table.
 *
 * Unallocated money is a `payment` row with no invoice; when it is later
 * applied to an invoice the service writes a net-zero pair (`adjustment`
 * +X without invoice, `payment` −X against the invoice) so the invoice
 * history is complete and the account balance is unchanged.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class SettlementsService implements OnModuleInit {
    /** Test seam for the Stripe call. */
    fetchImpl: FetchLike | undefined;

    constructor(
        private connection: TransactionalConnection,
        private eventBus: EventBus,
        private accounts: AccountsService,
        private config: ConfigService,
    ) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e?.message || e}`, loggerCtx);
        }
        // Prepaid funds settle a new invoice the moment it is issued, so an
        // order paid "on account" against held funds is paid immediately.
        this.eventBus.ofType(BusinessCreditEvent).subscribe((event: any) => {
            if (event?.type !== 'invoice.issued' || !event.accountId) return;
            this.applyCreditBalance(Number(event.accountId), 'system').catch((e: any) =>
                Logger.warn(`applyCreditBalance after invoice.issued failed for account ${event.accountId}: ${e?.message || e}`, loggerCtx));
        });
    }

    // ── Reads ───────────────────────────────────────────────────────
    private async loadAccount(accountId: number): Promise<AccountLite> {
        const [r] = await this.db.query(
            `SELECT a.id, a.channelId, a.customerId, a.status, a.currencyCode, a.billingEmail, a.companyName, c.\`emailAddress\`
             FROM ${T.account} a LEFT JOIN customer c ON c.id = a.customerId WHERE a.id = ?`, [accountId],
        );
        if (!r) throw new SettlementsError('account_not_found', `Account ${accountId} not found`, 404);
        return {
            id: num(r.id), channelId: num(r.channelId), customerId: num(r.customerId), status: String(r.status),
            currencyCode: String(r.currencyCode || 'GBP'), billingEmail: r.billingEmail ?? null, companyName: r.companyName ?? null,
            customerEmail: r.emailAddress ?? null,
        };
    }

    /** Account id for a customer in a channel (shop scoping), or null. */
    async accountIdForCustomer(channelId: number, customerId: number): Promise<number | null> {
        const [r] = await this.db.query(`SELECT id FROM ${T.account} WHERE channelId = ? AND customerId = ?`, [channelId, customerId]);
        return r ? num(r.id) : null;
    }

    private async loadInvoiceRaw(invoiceId: number): Promise<InvoiceRow> {
        const [r] = await this.db.query(`SELECT * FROM ${T.invoice} WHERE id = ?`, [invoiceId]);
        if (!r) throw new SettlementsError('invoice_not_found', `Invoice ${invoiceId} not found`, 404);
        return mapInvoiceRow(r);
    }

    /** Invoices that can still take money, oldest due first. */
    async openInvoices(accountId: number, onlyIds?: number[]): Promise<InvoiceRow[]> {
        const params: any[] = [accountId];
        let extra = '';
        if (onlyIds && onlyIds.length) {
            extra = ` AND id IN (${placeholders(onlyIds.length)})`;
            params.push(...onlyIds);
        }
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.invoice} WHERE accountId = ? AND status IN ('open','part_paid','overdue')${extra} ORDER BY dueAt ASC, id ASC`,
            params,
        );
        return (rows || []).map(r => mapInvoiceRow(r));
    }

    async listInvoices(filters: InvoiceFilters = {}): Promise<Paged<InvoiceRow>> {
        const { page, pageSize, offset } = clampPage(filters.page, filters.pageSize);
        const where: string[] = [];
        const params: any[] = [];
        if (filters.accountId) { where.push('i.accountId = ?'); params.push(num(filters.accountId)); }
        if (filters.channelId) { where.push('i.channelId = ?'); params.push(num(filters.channelId)); }
        if (filters.customerId) { where.push('i.customerId = ?'); params.push(num(filters.customerId)); }
        if (filters.status === 'open_any') {
            where.push(`i.status IN ('open','part_paid','overdue')`);
        } else if (filters.status && (INVOICE_STATUSES as readonly string[]).includes(filters.status)) {
            where.push('i.status = ?'); params.push(filters.status);
        }
        if (filters.overdueOnly) where.push(`i.status IN ('open','part_paid','overdue') AND i.dueAt < NOW(3)`);
        if (filters.search && filters.search.trim()) {
            const like = `%${filters.search.trim().slice(0, 100)}%`;
            where.push('(i.invoiceNumber LIKE ? OR i.orderCode LIKE ? OR i.purchaseOrder LIKE ? OR a.companyName LIKE ? OR c.\`emailAddress\` LIKE ?)');
            params.push(like, like, like, like, like);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const from = `FROM ${T.invoice} i LEFT JOIN ${T.account} a ON a.id = i.accountId LEFT JOIN customer c ON c.id = i.customerId ${whereSql}`;
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n ${from}`, params);
        const rows: any[] = await this.db.query(
            `SELECT i.*, a.companyName AS companyName, c.\`firstName\` AS firstName, c.\`lastName\` AS lastName, c.\`emailAddress\` AS emailAddress
             ${from} ORDER BY i.issuedAt DESC, i.id DESC LIMIT ${pageSize} OFFSET ${offset}`, params,
        );
        const now = new Date();
        return { items: (rows || []).map(r => mapInvoiceRow(r, now)), total: num(cnt?.n), page, pageSize };
    }

    async getInvoice(invoiceId: number): Promise<{ invoice: InvoiceRow; ledger: LedgerRow[]; settlements: SettlementRow[]; plan: PlanRow | null }> {
        const [r] = await this.db.query(
            `SELECT i.*, a.companyName AS companyName, c.\`firstName\` AS firstName, c.\`lastName\` AS lastName, c.\`emailAddress\` AS emailAddress
             FROM ${T.invoice} i LEFT JOIN ${T.account} a ON a.id = i.accountId LEFT JOIN customer c ON c.id = i.customerId WHERE i.id = ?`,
            [invoiceId],
        );
        if (!r) throw new SettlementsError('invoice_not_found', `Invoice ${invoiceId} not found`, 404);
        const invoice = mapInvoiceRow(r);
        const ledger = await this.ledgerRows(`l.invoiceId = ?`, [invoiceId]);
        const settlementIds = [...new Set(ledger.map(l => l.settlementId).filter((x): x is number => x !== null))];
        let settlements: SettlementRow[] = [];
        if (settlementIds.length) {
            const rows: any[] = await this.db.query(
                `${this.settlementSelect()} WHERE s.id IN (${placeholders(settlementIds.length)}) ORDER BY s.receivedAt DESC, s.id DESC`, settlementIds,
            );
            settlements = (rows || []).map(mapSettlementRow);
        }
        const plan = await this.getPlanForInvoice(invoiceId);
        return { invoice, ledger, settlements, plan };
    }

    private settlementSelect(): string {
        return `SELECT s.*, (SELECT COALESCE(SUM(l.amountMinor), 0) FROM ${T.ledger} l WHERE l.settlementId = s.id AND l.kind = 'refund') AS refundedMinor
                FROM ${T.settlement} s`;
    }

    async getSettlement(settlementId: number): Promise<SettlementRow> {
        const [r] = await this.db.query(`${this.settlementSelect()} WHERE s.id = ?`, [settlementId]);
        if (!r) throw new SettlementsError('settlement_not_found', `Settlement ${settlementId} not found`, 404);
        return mapSettlementRow(r);
    }

    async findSettlementByProviderRef(providerRef: string): Promise<SettlementRow | null> {
        const [r] = await this.db.query(`${this.settlementSelect()} WHERE s.providerRef = ? ORDER BY s.id ASC LIMIT 1`, [providerRef]);
        return r ? mapSettlementRow(r) : null;
    }

    async listSettlements(filters: SettlementFilters = {}): Promise<Paged<SettlementRow>> {
        const { page, pageSize, offset } = clampPage(filters.page, filters.pageSize);
        const where: string[] = [];
        const params: any[] = [];
        if (filters.accountId) { where.push('s.accountId = ?'); params.push(num(filters.accountId)); }
        if (filters.channelId) { where.push('s.channelId = ?'); params.push(num(filters.channelId)); }
        if (filters.method && (SETTLEMENT_METHODS as readonly string[]).includes(filters.method)) { where.push('s.method = ?'); params.push(filters.method); }
        if (filters.status && (SETTLEMENT_STATUSES as readonly string[]).includes(filters.status)) { where.push('s.status = ?'); params.push(filters.status); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.settlement} s ${whereSql}`, params);
        const rows: any[] = await this.db.query(
            `${this.settlementSelect()} ${whereSql} ORDER BY s.receivedAt DESC, s.id DESC LIMIT ${pageSize} OFFSET ${offset}`, params,
        );
        return { items: (rows || []).map(mapSettlementRow), total: num(cnt?.n), page, pageSize };
    }

    private async ledgerRows(whereSql: string, params: any[], limitSql = ''): Promise<LedgerRow[]> {
        const rows: any[] = await this.db.query(
            `SELECT l.*, i.invoiceNumber AS invoiceNumber, i.orderCode AS orderCode, s.method AS settlementMethod
             FROM ${T.ledger} l LEFT JOIN ${T.invoice} i ON i.id = l.invoiceId LEFT JOIN ${T.settlement} s ON s.id = l.settlementId
             WHERE ${whereSql} ORDER BY l.createdAt ASC, l.id ASC ${limitSql}`, params,
        );
        return (rows || []).map(mapLedgerRow);
    }

    /** Account ledger, oldest first within the page (page 1 = most recent rows). */
    async ledger(accountId: number, page = 1, pageSize = 100): Promise<Paged<LedgerRow> & { balanceMinor: number }> {
        const p = clampPage(page, pageSize);
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n, COALESCE(SUM(amountMinor), 0) AS bal FROM ${T.ledger} WHERE accountId = ?`, [accountId]);
        const rows: any[] = await this.db.query(
            `SELECT l.*, i.invoiceNumber AS invoiceNumber, i.orderCode AS orderCode, s.method AS settlementMethod
             FROM ${T.ledger} l LEFT JOIN ${T.invoice} i ON i.id = l.invoiceId LEFT JOIN ${T.settlement} s ON s.id = l.settlementId
             WHERE l.accountId = ? ORDER BY l.createdAt DESC, l.id DESC LIMIT ${p.pageSize} OFFSET ${p.offset}`, [accountId],
        );
        return { items: (rows || []).map(mapLedgerRow), total: num(cnt?.n), page: p.page, pageSize: p.pageSize, balanceMinor: num(cnt?.bal) };
    }

    /** Ledger rows for a period — used by the statements service. */
    async ledgerBetween(accountId: number, from: Date, to: Date): Promise<LedgerRow[]> {
        return this.ledgerRows(`l.accountId = ? AND l.createdAt >= ? AND l.createdAt <= ?`, [accountId, toSqlDateTime(from), toSqlDateTime(to)]);
    }

    async ledgerBalanceBefore(accountId: number, before: Date): Promise<number> {
        const [r] = await this.db.query(`SELECT COALESCE(SUM(amountMinor), 0) AS bal FROM ${T.ledger} WHERE accountId = ? AND createdAt < ?`, [accountId, toSqlDateTime(before)]);
        return num(r?.bal);
    }

    // ── Writes ──────────────────────────────────────────────────────
    /** Money movements on one account run one at a time (cross-process lock, waits up to 30 s; then 409 `account_busy`). */
    private async underAccountLock<R>(accountId: number, fn: () => Promise<R>): Promise<R> {
        try {
            return await this.accounts.withAccountLock(accountId, fn, 30);
        } catch (e: any) {
            if (e instanceof BusinessCreditError && e.code === 'account_busy') {
                throw new SettlementsError('account_busy', 'Another payment on this account is being processed — please try again', 409);
            }
            throw e;
        }
    }

    private async insertLedger(row: {
        accountId: number; channelId: number; kind: LedgerKind; amountMinor: number; currencyCode: string;
        invoiceId?: number | null; settlementId?: number | null; orderId?: number | null; reference?: string | null; note?: string | null; actorName?: string | null;
    }): Promise<number> {
        const res = await this.db.query(
            `INSERT INTO ${T.ledger} (accountId, channelId, kind, amountMinor, currencyCode, invoiceId, settlementId, orderId, reference, note, actorName, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
            [row.accountId, row.channelId, row.kind, row.amountMinor, row.currencyCode, row.invoiceId ?? null, row.settlementId ?? null,
             row.orderId ?? null, row.reference ? String(row.reference).slice(0, 190) : null, row.note ? String(row.note).slice(0, 500) : null,
             row.actorName ? String(row.actorName).slice(0, 190) : null],
            { needInsertId: true },
        );
        return num(res?.insertId);
    }

    /** Apply `amountMinor` to an invoice's `paidMinor` and recompute its status. Returns true when it became paid. */
    private async creditInvoice(inv: InvoiceRow, amountMinor: number): Promise<{ paid: boolean; status: InvoiceStatus }> {
        // Incremental, decided by the database from the row's current values
        // (not the copy we loaded earlier), so two settlements landing on the
        // same invoice at once cannot overwrite each other's `paidMinor`.
        const openStatus: InvoiceStatus = inv.status === 'overdue' ? 'overdue' : 'part_paid';
        await this.db.query(
            `UPDATE ${T.invoice}
                SET paidMinor = paidMinor + ?,
                    status = CASE WHEN paidMinor + ? >= amountMinor + lateFeeMinor THEN 'paid' ELSE ? END,
                    paidAt = CASE WHEN paidMinor + ? >= amountMinor + lateFeeMinor THEN NOW(3) ELSE NULL END,
                    updatedAt = NOW(3)
              WHERE id = ?`,
            [amountMinor, amountMinor, openStatus, amountMinor, inv.id],
        );
        const [after] = await this.db.query(`SELECT status, paidMinor FROM ${T.invoice} WHERE id = ?`, [inv.id]);
        let status: InvoiceStatus = (after?.status as InvoiceStatus) || openStatus;
        inv.paidMinor = num(after?.paidMinor, inv.paidMinor + amountMinor);
        // A planned invoice: move the money through the instalments and let
        // the plan decide whether the invoice is still overdue.
        const planned = await this.syncPlanAfterPayment(inv.id, amountMinor, status);
        if (planned && planned !== status) status = planned;
        return { paid: status === 'paid', status };
    }

    private async publish(type: string, channelId: number, accountId: number | null, payload: Record<string, unknown>, actor: string): Promise<void> {
        try {
            await this.accounts.logEvent(channelId, accountId, type, payload, actor);
        } catch (e: any) {
            Logger.error(`logEvent(${type}) failed: ${e?.message || e}`, loggerCtx);
        }
        // `logEvent` already publishes the types listed in PUBLISHED_EVENT_TYPES — do not send those twice.
        if (PUBLISHED_EVENT_TYPES.has(type)) return;
        try {
            await this.eventBus.publish(new BusinessCreditEvent(type, channelId, accountId, payload, actor));
        } catch (e: any) {
            Logger.error(`publish(${type}) failed: ${e?.message || e}`, loggerCtx);
        }
    }

    /**
     * Record money received (or a credit note / write-off) against an account
     * and allocate it. Idempotent on `providerRef`. Previously unallocated
     * credit is left alone — call `applyCreditBalance` for that.
     */
    async recordSettlement(accountId: number, input: RecordSettlementInput, actor = 'admin'): Promise<RecordSettlementResult> {
        // Same per-account lock as applyCreditBalance: the open balances the
        // allocation is planned from cannot change underneath it.
        return this.underAccountLock(accountId, () => this.recordSettlementLocked(accountId, input, actor));
    }

    private async recordSettlementLocked(accountId: number, input: RecordSettlementInput, actor: string): Promise<RecordSettlementResult> {
        const method = String(input?.method || '') as SettlementMethod;
        if (!(SETTLEMENT_METHODS as readonly string[]).includes(method)) {
            throw new SettlementsError('invalid_method', `Unknown settlement method "${input?.method}"`, 400, { methods: SETTLEMENT_METHODS });
        }
        const amountMinor = Math.floor(num(input.amountMinor, NaN));
        if (!Number.isFinite(amountMinor) || amountMinor <= 0) throw new SettlementsError('invalid_amount', 'amountMinor must be a positive integer', 400);
        const providerRef = input.providerRef ? String(input.providerRef).trim().slice(0, 190) : null;
        if (providerRef) {
            const existing = await this.findSettlementByProviderRef(providerRef);
            if (existing) return { settlement: existing, duplicate: true, paidInvoiceIds: [] };
        }
        const account = await this.loadAccount(accountId);
        const receivedAt = input.receivedAt ? new Date(input.receivedAt as any) : new Date();
        if (Number.isNaN(receivedAt.getTime())) throw new SettlementsError('invalid_date', 'receivedAt is not a date', 400);

        const open = await this.openInvoices(accountId);
        let allocation;
        try {
            allocation = Array.isArray(input.allocations)
                ? allocateExplicit(amountMinor, input.allocations as AllocationInput[], open)
                : allocateOldestFirst(amountMinor, open);
        } catch (e: any) {
            if (e instanceof AllocationError) throw new SettlementsError(e.code, e.message, 400, { invoiceId: e.invoiceId });
            throw e;
        }
        if (method === 'write_off' && allocation.unallocatedMinor > 0) {
            throw new SettlementsError('write_off_requires_allocation', 'A write-off must be allocated in full to invoices', 400);
        }

        let res: any;
        try {
            res = await this.db.query(
            `INSERT INTO ${T.settlement} (accountId, channelId, method, status, amountMinor, currencyCode, reference, providerRef, receivedAt, allocations, unallocatedMinor, note, actorName, createdAt, updatedAt)
             VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3), NOW(3))`,
            [accountId, account.channelId, method, amountMinor, account.currencyCode,
             input.reference ? String(input.reference).slice(0, 190) : null, providerRef, toSqlDateTime(receivedAt),
             JSON.stringify(allocation.allocations), allocation.unallocatedMinor, input.note ? String(input.note).slice(0, 500) : null, actor.slice(0, 190)],
            { needInsertId: true },
            );
        } catch (e: any) {
            // Same provider reference inserted by a concurrent webhook delivery: the unique index wins.
            if (providerRef && /duplicate|unique/i.test(String(e?.message || ''))) {
                const existing = await this.findSettlementByProviderRef(providerRef);
                if (existing) return { settlement: existing, duplicate: true, paidInvoiceIds: [] };
            }
            throw e;
        }
        const settlementId = num(res?.insertId);
        const ledgerKind: LedgerKind = method === 'credit_note' ? 'credit_note' : method === 'write_off' ? 'write_off' : 'payment';
        const byId = new Map(open.map(i => [i.id, i]));
        const paidInvoiceIds: number[] = [];
        for (const a of allocation.allocations) {
            const inv = byId.get(a.invoiceId)!;
            await this.insertLedger({
                accountId, channelId: account.channelId, kind: ledgerKind, amountMinor: -a.amountMinor, currencyCode: account.currencyCode,
                invoiceId: inv.id, settlementId, orderId: inv.orderId, reference: input.reference ?? null, note: input.note ?? null, actorName: actor,
            });
            const r = await this.creditInvoice(inv, a.amountMinor);
            if (r.paid) {
                paidInvoiceIds.push(inv.id);
                await this.publish('invoice.paid', account.channelId, accountId, {
                    invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, settlementId, method, amountMinor: inv.amountMinor + inv.lateFeeMinor,
                }, actor);
            }
        }
        if (allocation.unallocatedMinor > 0) {
            await this.insertLedger({
                accountId, channelId: account.channelId, kind: ledgerKind, amountMinor: -allocation.unallocatedMinor, currencyCode: account.currencyCode,
                settlementId, reference: input.reference ?? null, note: 'Unallocated — credit on account', actorName: actor,
            });
        }
        await this.publish('settlement.recorded', account.channelId, accountId, {
            settlementId, method, amountMinor, currencyCode: account.currencyCode, reference: input.reference ?? null, providerRef,
            allocations: allocation.allocations, unallocatedMinor: allocation.unallocatedMinor, paidInvoiceIds,
        }, actor);
        Logger.info(`Settlement #${settlementId} ${method} ${amountMinor} ${account.currencyCode} recorded on account ${accountId} (${allocation.allocations.length} allocation(s), ${allocation.unallocatedMinor} unallocated)`, loggerCtx);
        return { settlement: await this.getSettlement(settlementId), duplicate: false, paidInvoiceIds };
    }

    /**
     * Move unallocated settlement money onto open invoices, oldest first.
     *
     * Runs under the per-account lock (the invoice.issued subscriber, a
     * deposit, a top-up webhook, the daily pass and the admin button can all
     * fire together), and each settlement's money is claimed with a
     * conditional decrement before anything is booked, so the same held
     * funds can never settle more than their amount.
     */
    async applyCreditBalance(accountId: number, actor = 'system'): Promise<ApplyCreditResult> {
        return this.underAccountLock(accountId, () => this.applyCreditBalanceLocked(accountId, actor));
    }

    private async applyCreditBalanceLocked(accountId: number, actor: string): Promise<ApplyCreditResult> {
        const result: ApplyCreditResult = { appliedMinor: 0, allocations: [] };
        const credits: any[] = await this.db.query(
            `SELECT * FROM ${T.settlement} WHERE accountId = ? AND status = 'completed' AND unallocatedMinor > 0 ORDER BY receivedAt ASC, id ASC`, [accountId],
        );
        if (!credits?.length) return result;
        let open = await this.openInvoices(accountId);
        if (!open.length) return result;
        const account = await this.loadAccount(accountId);
        for (const raw of credits) {
            const s = mapSettlementRow(raw);
            const alloc = allocateOldestFirst(s.unallocatedMinor, open);
            if (!alloc.allocations.length) break;
            // Claim the money first: only a row that still holds it moves on.
            const take = alloc.allocations.reduce((sum, a) => sum + a.amountMinor, 0);
            const claim = await this.db.query(
                `UPDATE ${T.settlement} SET unallocatedMinor = unallocatedMinor - ?, updatedAt = NOW(3) WHERE id = ? AND status = 'completed' AND unallocatedMinor >= ?`,
                [take, s.id, take], { needAffected: true },
            );
            if (Number(claim?.affectedRows ?? claim?.rowCount ?? 1) === 0) {
                Logger.warn(`Settlement #${s.id} no longer holds ${take}; skipped (applied elsewhere)`, loggerCtx);
                continue;
            }
            const byId = new Map(open.map(i => [i.id, i]));
            for (const a of alloc.allocations) {
                const inv = byId.get(a.invoiceId)!;
                await this.insertLedger({
                    accountId, channelId: account.channelId, kind: 'adjustment', amountMinor: a.amountMinor, currencyCode: account.currencyCode,
                    settlementId: s.id, note: `Credit applied from settlement #${s.id}`, actorName: actor,
                });
                await this.insertLedger({
                    accountId, channelId: account.channelId, kind: 'payment', amountMinor: -a.amountMinor, currencyCode: account.currencyCode,
                    invoiceId: inv.id, settlementId: s.id, orderId: inv.orderId, reference: s.reference, note: `Credit applied from settlement #${s.id}`, actorName: actor,
                });
                const r = await this.creditInvoice(inv, a.amountMinor);
                if (r.paid) {
                    await this.publish('invoice.paid', account.channelId, accountId, {
                        invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, settlementId: s.id, method: s.method, amountMinor: inv.amountMinor + inv.lateFeeMinor, viaCredit: true,
                    }, actor);
                }
                result.allocations.push({ settlementId: s.id, invoiceId: inv.id, amountMinor: a.amountMinor });
                result.appliedMinor += a.amountMinor;
            }
            const merged = [...s.allocations];
            for (const a of alloc.allocations) {
                const existing = merged.find(m => m.invoiceId === a.invoiceId);
                if (existing) existing.amountMinor += a.amountMinor; else merged.push({ invoiceId: a.invoiceId, amountMinor: a.amountMinor });
            }
            await this.db.query(
                `UPDATE ${T.settlement} SET allocations = ?, updatedAt = NOW(3) WHERE id = ?`,
                [JSON.stringify(merged), s.id],
            );
            await this.publish('settlement.credit_applied', account.channelId, accountId, {
                settlementId: s.id, allocations: alloc.allocations, remainingUnallocatedMinor: alloc.unallocatedMinor,
            }, actor);
            open = await this.openInvoices(accountId);
            if (!open.length) break;
        }
        return result;
    }

    /**
     * Write off the open balance of an invoice (records a `write_off` settlement + ledger row).
     * Under the account lock, so a double click or a card payment landing at the same moment
     * cannot book the same balance twice (two write-offs, or a payment plus a write-off).
     */
    async writeOffInvoice(invoiceId: number, note: string | null | undefined, actor = 'admin'): Promise<InvoiceRow> {
        const { accountId } = await this.loadInvoiceRaw(invoiceId);
        return this.underAccountLock(accountId, () => this.writeOffInvoiceLocked(invoiceId, note, actor));
    }

    private async writeOffInvoiceLocked(invoiceId: number, note: string | null | undefined, actor: string): Promise<InvoiceRow> {
        const inv = await this.loadInvoiceRaw(invoiceId);
        if (!OPEN_INVOICE_STATUSES.includes(inv.status)) throw new SettlementsError('invoice_not_open', `Invoice ${inv.invoiceNumber} is ${inv.status}`, 409);
        const account = await this.loadAccount(inv.accountId);
        const balance = inv.balanceMinor;
        let settlementId: number | null = null;
        if (balance > 0) {
            const res = await this.db.query(
                `INSERT INTO ${T.settlement} (accountId, channelId, method, status, amountMinor, currencyCode, reference, providerRef, receivedAt, allocations, unallocatedMinor, note, actorName, createdAt, updatedAt)
                 VALUES (?, ?, 'write_off', 'completed', ?, ?, ?, NULL, NOW(3), ?, 0, ?, ?, NOW(3), NOW(3))`,
                [inv.accountId, inv.channelId, balance, inv.currencyCode, inv.invoiceNumber, JSON.stringify([{ invoiceId: inv.id, amountMinor: balance }]),
                 note ? String(note).slice(0, 500) : null, actor.slice(0, 190)],
                { needInsertId: true },
            );
            settlementId = num(res?.insertId);
            await this.insertLedger({
                accountId: inv.accountId, channelId: inv.channelId, kind: 'write_off', amountMinor: -balance, currencyCode: inv.currencyCode,
                invoiceId: inv.id, settlementId, orderId: inv.orderId, reference: inv.invoiceNumber, note: note ?? null, actorName: actor,
            });
        }
        await this.db.query(
            `UPDATE ${T.invoice} SET status = 'written_off', notes = ?, updatedAt = NOW(3) WHERE id = ?`,
            [[inv.notes, note ? `Written off: ${note}` : 'Written off'].filter(Boolean).join('\n'), inv.id],
        );
        await this.closeActivePlan(inv.id, 'cancelled', `Invoice ${inv.invoiceNumber} written off`, actor);
        await this.publish('invoice.written_off', account.channelId, inv.accountId, {
            invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amountMinor: balance, settlementId, note: note ?? null,
        }, actor);
        return this.loadInvoiceRaw(inv.id);
    }

    /** Void an invoice nothing has been paid against (reverses the charge + fees in the ledger). Under the account lock, like write-off. */
    async voidInvoice(invoiceId: number, note: string | null | undefined, actor = 'admin'): Promise<InvoiceRow> {
        const { accountId } = await this.loadInvoiceRaw(invoiceId);
        return this.underAccountLock(accountId, () => this.voidInvoiceLocked(invoiceId, note, actor));
    }

    private async voidInvoiceLocked(invoiceId: number, note: string | null | undefined, actor: string): Promise<InvoiceRow> {
        const inv = await this.loadInvoiceRaw(invoiceId);
        if (!OPEN_INVOICE_STATUSES.includes(inv.status)) throw new SettlementsError('invoice_not_open', `Invoice ${inv.invoiceNumber} is ${inv.status}`, 409);
        if (inv.paidMinor > 0) throw new SettlementsError('invoice_has_payments', `Invoice ${inv.invoiceNumber} has ${inv.paidMinor} paid against it — refund or write off instead`, 409);
        const reverse = inv.amountMinor + inv.lateFeeMinor;
        if (reverse > 0) {
            await this.insertLedger({
                accountId: inv.accountId, channelId: inv.channelId, kind: 'adjustment', amountMinor: -reverse, currencyCode: inv.currencyCode,
                invoiceId: inv.id, orderId: inv.orderId, reference: inv.invoiceNumber, note: `Void — ${inv.invoiceNumber}${note ? `: ${note}` : ''}`, actorName: actor,
            });
        }
        await this.db.query(
            `UPDATE ${T.invoice} SET status = 'void', payLinkRef = NULL, notes = ?, updatedAt = NOW(3) WHERE id = ?`,
            [[inv.notes, note ? `Voided: ${note}` : 'Voided'].filter(Boolean).join('\n'), inv.id],
        );
        await this.closeActivePlan(inv.id, 'cancelled', `Invoice ${inv.invoiceNumber} voided`, actor);
        await this.publish('invoice.voided', inv.channelId, inv.accountId, { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amountMinor: reverse, note: note ?? null }, actor);
        return this.loadInvoiceRaw(inv.id);
    }

    /** Add a fee (late fee or other charge) to an open invoice. */
    async addFee(
        invoiceId: number, amountMinor: number, note: string | null | undefined, actor = 'admin',
        opts: { notAppliedSince?: Date; appliedAt?: Date } = {},
    ): Promise<InvoiceRow> {
        const fee = Math.floor(num(amountMinor, NaN));
        if (!Number.isFinite(fee) || fee <= 0) throw new SettlementsError('invalid_amount', 'Fee must be a positive integer in minor units', 400);
        const inv = await this.loadInvoiceRaw(invoiceId);
        if (!OPEN_INVOICE_STATUSES.includes(inv.status)) throw new SettlementsError('invoice_not_open', `Invoice ${inv.invoiceNumber} is ${inv.status}`, 409);
        // The periodic (dunning) fee is claimed conditionally: whoever moves
        // `lastFeeAppliedAt` past the guard wins, so a second process running
        // the same day cannot charge the period twice.
        const guard = opts.notAppliedSince ? ' AND (lastFeeAppliedAt IS NULL OR lastFeeAppliedAt < ?)' : '';
        const appliedAt = opts.appliedAt ? toSqlDateTime(opts.appliedAt) : null;
        const res = await this.db.query(
            `UPDATE ${T.invoice} SET lateFeeMinor = lateFeeMinor + ?, lastFeeAppliedAt = ${appliedAt ? '?' : 'NOW(3)'}, updatedAt = NOW(3) WHERE id = ?${guard}`,
            [fee, ...(appliedAt ? [appliedAt] : []), inv.id, ...(opts.notAppliedSince ? [toSqlDateTime(opts.notAppliedSince)] : [])],
            { needAffected: true },
        );
        if (opts.notAppliedSince && Number(res?.affectedRows ?? res?.rowCount ?? 1) === 0) {
            throw new SettlementsError('fee_already_applied', `Invoice ${inv.invoiceNumber} already has a fee for this period`, 409);
        }
        await this.insertLedger({
            accountId: inv.accountId, channelId: inv.channelId, kind: 'fee', amountMinor: fee, currencyCode: inv.currencyCode,
            invoiceId: inv.id, orderId: inv.orderId, reference: inv.invoiceNumber, note: note ?? 'Late fee', actorName: actor,
        });
        await this.publish('fee.applied', inv.channelId, inv.accountId, { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amountMinor: fee, note: note ?? null }, actor);
        return this.loadInvoiceRaw(inv.id);
    }

    /**
     * Reverse (part of) a settlement in the ledger: unallocated credit is
     * taken first, then invoice allocations proportionally; the invoices'
     * `paidMinor` and status are wound back. Money leaves through the
     * provider out of band (Stripe dashboard, bank) — this only books it.
     */
    async refundSettlement(settlementId: number, amountMinor: number, note: string | null | undefined, actor = 'admin'): Promise<SettlementRow> {
        const amount = Math.floor(num(amountMinor, NaN));
        if (!Number.isFinite(amount) || amount <= 0) throw new SettlementsError('invalid_amount', 'Refund must be a positive integer in minor units', 400);
        const { accountId } = await this.getSettlement(settlementId);
        return this.underAccountLock(accountId, () => this.refundSettlementLocked(settlementId, amount, note, actor));
    }

    private async refundSettlementLocked(settlementId: number, amount: number, note: string | null | undefined, actor: string): Promise<SettlementRow> {
        const s = await this.getSettlement(settlementId);
        if (s.status !== 'completed') throw new SettlementsError('settlement_not_refundable', `Settlement ${s.id} is ${s.status}`, 409);
        if (s.method === 'write_off') throw new SettlementsError('settlement_not_refundable', 'A write-off cannot be refunded', 409);
        const remaining = s.amountMinor - s.refundedMinor;
        if (amount > remaining) throw new SettlementsError('over_amount', `Refund ${amount} exceeds the ${remaining} still held from settlement ${s.id}`, 400, { remainingMinor: remaining });
        const account = await this.loadAccount(s.accountId);

        let left = amount;
        const fromCredit = Math.min(left, s.unallocatedMinor);
        if (fromCredit > 0) {
            await this.insertLedger({
                accountId: s.accountId, channelId: s.channelId, kind: 'refund', amountMinor: fromCredit, currencyCode: s.currencyCode,
                settlementId: s.id, reference: s.reference, note: note ?? 'Refund of unallocated credit', actorName: actor,
            });
            left -= fromCredit;
        }
        const live = s.allocations.map(a => ({ key: a.invoiceId, amountMinor: a.amountMinor - (a.refundedMinor || 0) }));
        const reversed = left > 0 ? reverseProportionally(left, live) : [];
        const reversedByInvoice = new Map(reversed.map(r => [r.key, r.amountMinor]));
        for (const r of reversed) {
            const inv = await this.loadInvoiceRaw(r.key);
            await this.insertLedger({
                accountId: s.accountId, channelId: s.channelId, kind: 'refund', amountMinor: r.amountMinor, currencyCode: s.currencyCode,
                invoiceId: inv.id, settlementId: s.id, orderId: inv.orderId, reference: s.reference, note: note ?? 'Refund', actorName: actor,
            });
            if (inv.status === 'written_off' || inv.status === 'void') continue; // paid history only; status stays
            const newPaid = Math.max(0, inv.paidMinor - r.amountMinor);
            const total = inv.amountMinor + inv.lateFeeMinor;
            const pastDue = new Date(inv.dueAt).getTime() < Date.now();
            const status: InvoiceStatus = newPaid >= total ? 'paid' : newPaid > 0 ? (pastDue ? 'overdue' : 'part_paid') : (pastDue ? 'overdue' : 'open');
            await this.db.query(
                `UPDATE ${T.invoice} SET paidMinor = ?, status = ?, paidAt = ${status === 'paid' ? 'paidAt' : 'NULL'}, updatedAt = NOW(3) WHERE id = ?`,
                [newPaid, status, inv.id],
            );
            await this.syncPlanAfterPayment(inv.id, -r.amountMinor, status);
        }
        const allocations = s.allocations.map(a => ({ ...a, refundedMinor: (a.refundedMinor || 0) + (reversedByInvoice.get(a.invoiceId) || 0) }));
        const fullyRefunded = s.refundedMinor + amount >= s.amountMinor;
        await this.db.query(
            `UPDATE ${T.settlement} SET unallocatedMinor = ?, allocations = ?, status = ?, updatedAt = NOW(3) WHERE id = ?`,
            [s.unallocatedMinor - fromCredit, JSON.stringify(allocations), fullyRefunded ? 'refunded' : 'completed', s.id],
        );
        await this.publish('settlement.refunded', account.channelId, s.accountId, {
            settlementId: s.id, amountMinor: amount, fromCreditMinor: fromCredit, reversed, fullyRefunded, note: note ?? null,
        }, actor);
        return this.getSettlement(s.id);
    }

    // ── Card pay links (premium) ────────────────────────────────────
    private premiumOr402(feature: 'card_pay_links' | 'exports' | 'payment_plans'): void {
        if (hasPremium()) return;
        noteLocked(feature);
        throw new SettlementsError('licence_required', `${feature} needs a licence`, 402, { feature });
    }

    /**
     * Create a Stripe Checkout Session collecting the open balance of the
     * given invoices (one account). Paying ONE invoice online is free
     * (0.5.0); a link covering several invoices at once is premium
     * `card_pay_links`.
     */
    async createPayLink(invoiceIds: number[], opts: { successUrl: string; cancelUrl: string; accountId?: number; actor?: string }): Promise<PayLinkResult> {
        const ids = [...new Set((invoiceIds || []).map(n => Math.floor(num(n, NaN))).filter(n => Number.isInteger(n) && n > 0))];
        if (!ids.length) throw new SettlementsError('no_invoices', 'invoiceIds is empty', 400);
        if (ids.length > 1) this.premiumOr402('card_pay_links');
        if (!opts?.successUrl || !opts?.cancelUrl) throw new SettlementsError('missing_urls', 'successUrl and cancelUrl are required', 400);
        const rows: any[] = await this.db.query(`SELECT * FROM ${T.invoice} WHERE id IN (${placeholders(ids.length)}) ORDER BY dueAt ASC, id ASC`, ids);
        const invoices = (rows || []).map(r => mapInvoiceRow(r));
        if (invoices.length !== ids.length) throw new SettlementsError('invoice_not_found', 'One or more invoices do not exist', 404);
        const accountId = invoices[0].accountId;
        if (opts.accountId !== undefined && accountId !== opts.accountId) throw new SettlementsError('forbidden', 'Invoice does not belong to this account', 403);
        if (invoices.some(i => i.accountId !== accountId)) throw new SettlementsError('mixed_accounts', 'All invoices must belong to one account', 400);
        const notOpen = invoices.filter(i => !OPEN_INVOICE_STATUSES.includes(i.status) || i.balanceMinor <= 0);
        if (notOpen.length) throw new SettlementsError('invoice_not_open', `Invoice ${notOpen[0].invoiceNumber} has nothing to pay`, 409, { invoiceId: notOpen[0].id });
        const account = await this.loadAccount(accountId);
        const cfg: any = await this.config.getConfig(account.channelId);
        if (cfg && cfg.cardSettlements !== undefined && cfg.cardSettlements !== null && !Number(cfg.cardSettlements)) {
            throw new SettlementsError('card_settlements_disabled', 'Card settlements are switched off for this channel', 409);
        }
        const apiKey = await getStripeKeyForChannelId(this.connection, account.channelId);
        if (!apiKey) throw new SettlementsError('stripe_not_configured', 'No Stripe payment method with an API key in this channel', 409);
        const params = buildCheckoutSessionParams({
            invoices: invoices.map(i => ({ invoiceId: i.id, invoiceNumber: i.invoiceNumber, amountMinor: i.balanceMinor, orderCode: i.orderCode })),
            accountId, channelId: account.channelId, currencyCode: account.currencyCode,
            successUrl: opts.successUrl, cancelUrl: opts.cancelUrl,
            customerEmail: account.billingEmail || account.customerEmail, businessName: cfg?.businessName || null,
        });
        let session;
        try {
            // A double-click within the same minute returns the same session instead of a second one.
            const idempotencyKey = `bc-pay-${accountId}-${[...ids].sort((a, b) => a - b).join('_')}-${Math.floor(Date.now() / 60_000)}`;
            session = await createCheckoutSession(apiKey, params, { fetchImpl: this.fetchImpl, idempotencyKey });
        } catch (e: any) {
            Logger.error(`Stripe checkout session failed for account ${accountId}: ${e?.message || e}`, loggerCtx);
            throw new SettlementsError('stripe_error', e?.message || 'Stripe request failed', 502);
        }
        if (!session?.id || !session.url) throw new SettlementsError('stripe_error', 'Stripe returned no checkout URL', 502);
        await this.db.query(`UPDATE ${T.invoice} SET payLinkRef = ?, updatedAt = NOW(3) WHERE id IN (${placeholders(ids.length)})`, [session.id, ...ids]);
        const amountMinor = invoices.reduce((s, i) => s + i.balanceMinor, 0);
        await this.publish('paylink.created', account.channelId, accountId, { sessionId: session.id, invoiceIds: ids, amountMinor }, opts.actor || 'customer');
        return { url: session.url, sessionId: session.id, amountMinor, currencyCode: account.currencyCode, invoiceIds: ids };
    }

    // ── Prepaid funds (money held on the account before any invoice) ──

    /** Stripe Checkout Session that adds prepaid funds to the account. */
    async createTopUpLink(accountId: number, amountMinor: number, opts: { successUrl: string; cancelUrl: string; actor?: string }): Promise<{ url: string; sessionId: string; amountMinor: number; currencyCode: string }> {
        this.premiumOr402('card_pay_links');
        const amount = Math.floor(num(amountMinor, NaN));
        if (!Number.isInteger(amount) || amount <= 0) throw new SettlementsError('invalid_amount', 'amountMinor must be a positive integer', 400);
        if (amount > 50_000_00 * 20) throw new SettlementsError('invalid_amount', 'Top-up amount too large', 400);
        if (!opts?.successUrl || !opts?.cancelUrl) throw new SettlementsError('missing_urls', 'successUrl and cancelUrl are required', 400);
        const account = await this.loadAccount(accountId);
        if (account.status === 'closed') throw new SettlementsError('account_closed', 'This account is closed', 409);
        const cfg: any = await this.config.getConfig(account.channelId);
        if (cfg && cfg.cardSettlements !== undefined && cfg.cardSettlements !== null && !Number(cfg.cardSettlements)) {
            throw new SettlementsError('card_settlements_disabled', 'Card settlements are switched off for this channel', 409);
        }
        const apiKey = await getStripeKeyForChannelId(this.connection, account.channelId);
        if (!apiKey) throw new SettlementsError('stripe_not_configured', 'No Stripe payment method with an API key in this channel', 409);
        const params = buildTopUpSessionParams({
            accountId, channelId: account.channelId, amountMinor: amount, currencyCode: account.currencyCode,
            successUrl: opts.successUrl, cancelUrl: opts.cancelUrl,
            customerEmail: account.billingEmail || account.customerEmail, businessName: cfg?.businessName || null,
        });
        let session;
        try {
            const idempotencyKey = `bc-topup-${accountId}-${amount}-${Math.floor(Date.now() / 60_000)}`;
            session = await createCheckoutSession(apiKey, params, { fetchImpl: this.fetchImpl, idempotencyKey });
        } catch (e: any) {
            Logger.error(`Stripe top-up session failed for account ${accountId}: ${e?.message || e}`, loggerCtx);
            throw new SettlementsError('stripe_error', e?.message || 'Stripe request failed', 502);
        }
        if (!session?.id || !session.url) throw new SettlementsError('stripe_error', 'Stripe returned no checkout URL', 502);
        await this.publish('topup.created', account.channelId, accountId, { sessionId: session.id, amountMinor: amount }, opts.actor || 'customer');
        return { url: session.url, sessionId: session.id, amountMinor: amount, currencyCode: account.currencyCode };
    }

    /** Record money received without an invoice (bank transfer, cheque, ...):
     *  held as account funds and immediately applied to anything open. */
    async depositFunds(accountId: number, input: { method: SettlementMethod; amountMinor: number; reference?: string | null; receivedAt?: Date | string | null; note?: string | null }, actor = 'admin'): Promise<RecordSettlementResult & { applied: ApplyCreditResult }> {
        if (input.method === 'credit_note' || input.method === 'write_off') throw new SettlementsError('invalid_method', 'A deposit must be a real payment method', 400);
        const result = await this.recordSettlement(accountId, { ...input, allocations: [], note: input.note ?? 'Funds deposit' }, actor);
        const applied = result.duplicate ? { appliedMinor: 0, allocations: [] } : await this.applyCreditBalance(accountId, actor);
        return { ...result, applied };
    }

    /** Return unallocated funds to the customer (booked in the ledger; the
     *  money itself is sent back out of band or through the provider). */
    async withdrawFunds(accountId: number, amountMinor: number, note: string | undefined, actor = 'admin'): Promise<{ withdrawnMinor: number; settlements: number[] }> {
        const amount = Math.floor(num(amountMinor, NaN));
        if (!Number.isInteger(amount) || amount <= 0) throw new SettlementsError('invalid_amount', 'amountMinor must be a positive integer', 400);
        const rows: any[] = await this.db.query(
            `SELECT id, unallocatedMinor FROM ${T.settlement} WHERE accountId = ? AND status = 'completed' AND unallocatedMinor > 0 ORDER BY receivedAt DESC, id DESC`, [accountId],
        );
        const available = (rows || []).reduce((s, r) => s + num(r.unallocatedMinor), 0);
        if (amount > available) throw new SettlementsError('insufficient_funds', `Only ${available} is held as funds on this account`, 409, { availableMinor: available });
        let remaining = amount; const touched: number[] = [];
        for (const r of rows || []) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, num(r.unallocatedMinor));
            await this.refundSettlement(Number(r.id), take, note || 'Funds withdrawal', actor);
            touched.push(Number(r.id)); remaining -= take;
        }
        await this.publish('funds.withdrawn', (await this.loadAccount(accountId)).channelId, accountId, { amountMinor: amount, settlementIds: touched, note: note || null }, actor);
        return { withdrawnMinor: amount, settlements: touched };
    }

    /** Channel of an account (404 when the account does not exist). */
    /** The channel of an account / invoice / settlement (admin channel check); null when there is none. */
    async channelOfRecord(kind: 'account' | 'invoice' | 'settlement', id: number): Promise<number | null> {
        return this.accounts.channelOfRecord(kind, id);
    }

    async channelIdForAccount(accountId: number): Promise<number> {
        return (await this.loadAccount(accountId)).channelId;
    }

    /** Funds currently held (unallocated settlement money) on an account. */
    async fundsHeld(accountId: number): Promise<number> {
        const [r] = await this.db.query(`SELECT COALESCE(SUM(unallocatedMinor), 0) AS held FROM ${T.settlement} WHERE accountId = ? AND status = 'completed'`, [accountId]);
        return num(r?.held);
    }

    /** Env `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>` → plugin option `stripeWebhookSecret`. */
    async resolveWebhookSecretForChannel(channelId: number | null | undefined): Promise<string | undefined> {
        let code: string | undefined;
        if (channelId) {
            const [r] = await this.db.query(`SELECT code FROM channel WHERE id = ?`, [channelId]).catch(() => [] as any[]);
            code = r?.code ? String(r.code) : undefined;
        }
        return resolveWebhookSecret(code, getPluginOptions().stripeWebhookSecret);
    }

    /**
     * Stripe webhook: verify, then on `checkout.session.completed` /
     * `checkout.session.async_payment_succeeded` for one of our sessions
     * record a `card` settlement (idempotent on the payment_intent).
     * Throws `SettlementsError` (400) for bad input; anything else is a
     * genuine failure the controller answers with 5xx so Stripe retries.
     */
    async handleStripeWebhook(
        rawBody: Buffer | string | undefined,
        signature: string | undefined,
        secretResolver?: (channelId: number | null, channelCode: string | undefined) => Promise<string | undefined> | string | undefined,
    ): Promise<WebhookOutcome> {
        if (!rawBody || !rawBody.length) throw new SettlementsError('missing_body', 'Raw body unavailable', 400);
        if (!signature) throw new SettlementsError('missing_signature', 'Missing stripe-signature header', 400);
        let event: any;
        try {
            event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
        } catch {
            throw new SettlementsError('invalid_json', 'Invalid JSON', 400);
        }
        // Parsed unverified purely to pick the channel's secret; nothing is
        // acted on until the signature passes.
        const object = event?.data?.object || {};
        const meta = parseBusinessCreditMetadata(object.metadata);
        const channelId = meta?.channelId ?? null;
        let secret: string | undefined;
        if (secretResolver) {
            let code: string | undefined;
            if (channelId) {
                const [r] = await this.db.query(`SELECT code FROM channel WHERE id = ?`, [channelId]).catch(() => [] as any[]);
                code = r?.code ? String(r.code) : undefined;
            }
            secret = await secretResolver(channelId, code);
        } else {
            secret = await this.resolveWebhookSecretForChannel(channelId);
        }
        if (!secret) {
            Logger.error(`No Stripe webhook secret configured${channelId ? ` for channel ${channelId}` : ''} (options.stripeWebhookSecret or env BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>)`, loggerCtx);
            throw new SettlementsError('secret_not_configured', 'Webhook secret not configured', 400);
        }
        try {
            verifyStripeSignature(rawBody, signature, secret);
        } catch (e: any) {
            const reason = e instanceof StripeSignatureError ? e.reason : 'error';
            Logger.error(`Stripe webhook signature rejected (${reason})`, loggerCtx);
            throw new SettlementsError('bad_signature', 'Error verifying Stripe webhook signature', 400, { reason });
        }

        const type = String(event?.type || '');
        if (type !== 'checkout.session.completed' && type !== 'checkout.session.async_payment_succeeded') {
            return { handled: false, reason: 'ignored_event_type', eventType: type };
        }
        if (!meta) return { handled: false, reason: 'not_business_credit', eventType: type };
        if (object.payment_status && object.payment_status !== 'paid') {
            return { handled: false, reason: `payment_status_${object.payment_status}`, eventType: type };
        }
        const paymentIntent = typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent?.id;
        const providerRef = String(paymentIntent || object.id || '');
        if (!providerRef) return { handled: false, reason: 'no_provider_ref', eventType: type };
        const existing = await this.findSettlementByProviderRef(providerRef);
        if (existing) return { handled: true, duplicate: true, settlementId: existing.id, eventType: type, invoiceIds: meta.invoiceIds };

        const currency = String(object.currency || '').toUpperCase();
        const amountMinor = fromStripeAmount(num(object.amount_total), currency);
        if (amountMinor <= 0) return { handled: false, reason: 'zero_amount', eventType: type };
        if (meta.topUp) {
            // Prepaid funds: hold the whole amount as account credit, then let
            // it settle whatever is currently open (oldest first).
            const held = await this.recordSettlement(meta.accountId, {
                method: 'card', amountMinor, reference: String(object.id || ''), providerRef,
                receivedAt: object.created ? new Date(num(object.created) * 1000) : new Date(),
                allocations: [], note: `Funds top-up via Stripe Checkout ${object.id || ''}`.trim(),
            }, 'stripe');
            if (!held.duplicate) await this.applyCreditBalance(meta.accountId, 'stripe').catch(() => undefined);
            return { handled: true, duplicate: held.duplicate, settlementId: held.settlement.id, eventType: type, invoiceIds: [], topUp: true };
        }
        // Explicit allocation to the linked invoices in due-date order; any
        // excess (an invoice settled by other means meanwhile) becomes credit.
        const targets = await this.openInvoices(meta.accountId, meta.invoiceIds);
        const plan = allocateOldestFirst(amountMinor, targets);
        const result = await this.recordSettlement(meta.accountId, {
            method: 'card', amountMinor, reference: String(object.id || ''), providerRef,
            receivedAt: object.created ? new Date(num(object.created) * 1000) : new Date(),
            allocations: plan.allocations, note: `Stripe Checkout ${object.id || ''}`.trim(),
        }, 'stripe');
        await this.db.query(`UPDATE ${T.invoice} SET payLinkRef = NULL, updatedAt = NOW(3) WHERE id IN (${placeholders(meta.invoiceIds.length)}) AND payLinkRef = ?`,
            [...meta.invoiceIds, String(object.id || '')]).catch(() => undefined);
        return { handled: true, duplicate: result.duplicate, settlementId: result.settlement.id, eventType: type, invoiceIds: meta.invoiceIds };
    }

    // ── Payment plans (premium `payment_plans`) ─────────────────────
    private planSelect(): string {
        return `SELECT p.*, i.invoiceNumber AS invoiceNumber, i.currencyCode AS invoiceCurrency, i.status AS invoiceStatus,
                       a.companyName AS companyName, c.\`emailAddress\` AS emailAddress
                FROM ${T.plan} p
                LEFT JOIN ${T.invoice} i ON i.id = p.invoiceId
                LEFT JOIN ${T.account} a ON a.id = p.accountId
                LEFT JOIN customer c ON c.id = a.customerId`;
    }

    async getPlan(planId: number): Promise<PlanRow> {
        const [r] = await this.db.query(`${this.planSelect()} WHERE p.id = ?`, [planId]);
        if (!r) throw new SettlementsError('plan_not_found', `Plan ${planId} not found`, 404);
        return mapPlanRow(r);
    }

    /** The invoice's active plan, else its most recent one, else null. */
    async getPlanForInvoice(invoiceId: number): Promise<PlanRow | null> {
        const rows: any[] = await this.db.query(
            `${this.planSelect()} WHERE p.invoiceId = ? ORDER BY (CASE WHEN p.status = 'active' THEN 0 ELSE 1 END), p.id DESC LIMIT 1`, [invoiceId],
        );
        return rows?.length ? mapPlanRow(rows[0]) : null;
    }

    /** Active plans for a whole channel (dunning), keyed by invoice id. */
    async activePlansForChannel(channelId: number): Promise<Map<number, PlanRow>> {
        const rows: any[] = await this.db.query(`${this.planSelect()} WHERE p.channelId = ? AND p.status = 'active' ORDER BY p.id ASC`, [channelId]);
        const map = new Map<number, PlanRow>();
        for (const r of rows || []) { const p = mapPlanRow(r); map.set(p.invoiceId, p); }
        return map;
    }

    async listPlans(filters: PlanFilters = {}): Promise<Paged<PlanRow>> {
        const { page, pageSize, offset } = clampPage(filters.page, filters.pageSize);
        const where: string[] = [];
        const params: any[] = [];
        if (filters.channelId) { where.push('p.channelId = ?'); params.push(num(filters.channelId)); }
        if (filters.accountId) { where.push('p.accountId = ?'); params.push(num(filters.accountId)); }
        if (filters.invoiceId) { where.push('p.invoiceId = ?'); params.push(num(filters.invoiceId)); }
        if (filters.status && filters.status !== 'all' && (PLAN_STATUSES as readonly string[]).includes(filters.status)) { where.push('p.status = ?'); params.push(filters.status); }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.plan} p ${whereSql}`, params);
        const rows: any[] = await this.db.query(
            `${this.planSelect()} ${whereSql} ORDER BY (CASE WHEN p.status = 'active' THEN 0 ELSE 1 END), p.createdAt DESC, p.id DESC LIMIT ${pageSize} OFFSET ${offset}`, params,
        );
        return { items: (rows || []).map(mapPlanRow), total: num(cnt?.n), page, pageSize };
    }

    private async persistInstalments(planId: number, instalments: Instalment[], status?: PlanStatus): Promise<void> {
        await this.db.query(
            `UPDATE ${T.plan} SET instalments = ?${status ? ', status = ?' : ''}, updatedAt = NOW(3) WHERE id = ?`,
            status ? [JSON.stringify(instalments), status, planId] : [JSON.stringify(instalments), planId],
        );
    }

    /**
     * Split the open balance of an invoice into instalments. The invoice
     * stops being overdue (its next instalment is what falls due now) and
     * accrues no further late fees while the plan is active.
     */
    async createPlan(invoiceId: number, input: CreatePlanInput, actor = 'admin'): Promise<PlanRow> {
        this.premiumOr402('payment_plans');
        const inv = await this.loadInvoiceRaw(invoiceId);
        if (!OPEN_INVOICE_STATUSES.includes(inv.status) || inv.balanceMinor <= 0) {
            throw new SettlementsError('invoice_not_open', `Invoice ${inv.invoiceNumber} has nothing left to plan`, 409, { invoiceId: inv.id, status: inv.status });
        }
        const existing = await this.getPlanForInvoice(inv.id);
        if (existing && existing.status === 'active') throw new SettlementsError('plan_exists', `Invoice ${inv.invoiceNumber} already has an active plan`, 409, { planId: existing.id });
        let instalments: Instalment[];
        try {
            instalments = buildInstalments(inv.balanceMinor, input?.instalments as any, { startAt: input?.startAt, intervalDays: input?.intervalDays });
        } catch (e: any) {
            if (e instanceof PlanError) throw new SettlementsError(e.code, e.message, 400);
            throw e;
        }
        const account = await this.loadAccount(inv.accountId);
        const note = input?.note ? String(input.note).slice(0, 500) : null;
        const res = await this.db.query(
            `INSERT INTO ${T.plan} (invoiceId, accountId, channelId, status, instalments, note, createdBy, createdAt, updatedAt)
             VALUES (?, ?, ?, 'active', ?, ?, ?, NOW(3), NOW(3))`,
            [inv.id, inv.accountId, inv.channelId, JSON.stringify(instalments), note, actor.slice(0, 190)],
            { needInsertId: true },
        );
        const planId = num(res?.insertId);
        if (inv.status === 'overdue') {
            await this.db.query(`UPDATE ${T.invoice} SET status = ?, updatedAt = NOW(3) WHERE id = ? AND status = 'overdue'`, [inv.paidMinor > 0 ? 'part_paid' : 'open', inv.id]);
        }
        const plan = await this.getPlan(planId);
        await this.publish('plan.created', inv.channelId, inv.accountId, {
            planId, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, orderCode: inv.orderCode, currencyCode: inv.currencyCode,
            balanceMinor: inv.balanceMinor, instalments, count: instalments.length, firstDueAt: instalments[0]?.dueAt ?? null,
            lastDueAt: instalments[instalments.length - 1]?.dueAt ?? null, note,
            customerEmail: account.billingEmail || account.customerEmail, companyName: account.companyName,
        }, actor);
        Logger.info(`Payment plan #${planId} (${instalments.length} instalments) created on ${inv.invoiceNumber} for ${inv.balanceMinor} ${inv.currencyCode}`, loggerCtx);
        return plan;
    }

    /** Cancel an active plan; the invoice becomes overdue again when it is past its original due date. */
    async cancelPlan(planId: number, note: string | null | undefined, actor = 'admin'): Promise<PlanRow> {
        const plan = await this.getPlan(planId);
        if (plan.status !== 'active') throw new SettlementsError('plan_not_active', `Plan ${plan.id} is ${plan.status}`, 409);
        const why = note ? String(note).slice(0, 500) : null;
        await this.db.query(
            `UPDATE ${T.plan} SET status = 'cancelled', note = ?, updatedAt = NOW(3) WHERE id = ?`,
            [[plan.note, why ? `Cancelled: ${why}` : 'Cancelled'].filter(Boolean).join('\n').slice(0, 500), plan.id],
        );
        const inv = await this.loadInvoiceRaw(plan.invoiceId);
        if (OPEN_INVOICE_STATUSES.includes(inv.status) && inv.balanceMinor > 0 && new Date(inv.dueAt).getTime() < Date.now()) {
            await this.db.query(`UPDATE ${T.invoice} SET status = 'overdue', updatedAt = NOW(3) WHERE id = ? AND status IN ('open','part_paid')`, [inv.id]);
        }
        await this.publish('plan.cancelled', plan.channelId, plan.accountId, {
            planId: plan.id, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, remainingMinor: plan.remainingMinor, note: why,
        }, actor);
        return this.getPlan(plan.id);
    }

    /** Internal: cancel/default the active plan of an invoice (write-off, void). */
    private async closeActivePlan(invoiceId: number, status: 'cancelled' | 'defaulted', note: string, actor: string): Promise<void> {
        const plan = await this.getPlanForInvoice(invoiceId);
        if (!plan || plan.status !== 'active') return;
        await this.db.query(
            `UPDATE ${T.plan} SET status = ?, note = ?, updatedAt = NOW(3) WHERE id = ? AND status = 'active'`,
            [status, [plan.note, note].filter(Boolean).join('\n').slice(0, 500), plan.id],
        );
        await this.publish(`plan.${status}`, plan.channelId, plan.accountId, { planId: plan.id, invoiceId, note, remainingMinor: plan.remainingMinor }, actor);
    }

    /**
     * Customer asks for a plan on one of their invoices (shop). Nothing is
     * created — the merchant is notified (`plan.requested` → email to
     * `notifyEmail`) and decides in the admin.
     */
    async requestPlan(invoiceId: number, input: RequestPlanInput, customerId: number, opts: { accountId?: number | null } = {}): Promise<{ ok: true; invoiceId: number; invoiceNumber: string; instalments: number; message: string | null; requestedAt: string }> {
        this.premiumOr402('payment_plans');
        const inv = await this.loadInvoiceRaw(invoiceId);
        const owns = inv.customerId === Number(customerId) || (opts.accountId != null && inv.accountId === Number(opts.accountId));
        if (!owns) throw new SettlementsError('invoice_not_found', `Invoice ${invoiceId} not found`, 404);
        const cfg = await this.config.getConfig(inv.channelId);
        if (!(await this.customerPlanRequestsAllowed(cfg, inv.channelId))) {
            throw new SettlementsError('plan_requests_disabled', 'Payment plan requests are not open in this channel', 403);
        }
        if (!OPEN_INVOICE_STATUSES.includes(inv.status) || inv.balanceMinor <= 0) {
            throw new SettlementsError('invoice_not_open', `Invoice ${inv.invoiceNumber} has nothing left to plan`, 409, { invoiceId: inv.id, status: inv.status });
        }
        const existing = await this.getPlanForInvoice(inv.id);
        if (existing && existing.status === 'active') throw new SettlementsError('plan_exists', `Invoice ${inv.invoiceNumber} already has a payment plan`, 409, { planId: existing.id });
        const count = Math.trunc(Number(input?.instalments));
        if (!Number.isInteger(count) || count < 2 || count > 60) throw new SettlementsError('invalid_instalments', 'instalments must be between 2 and 60', 400);
        const message = input?.message ? String(input.message).trim().slice(0, 2000) : null;
        const account = await this.loadAccount(inv.accountId);
        const requestedAt = new Date().toISOString();
        await this.publish('plan.requested', inv.channelId, inv.accountId, {
            invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, orderCode: inv.orderCode, balanceMinor: inv.balanceMinor, currencyCode: inv.currencyCode,
            dueAt: inv.dueAt, instalments: count, message, customerId: Number(customerId),
            customerEmail: account.billingEmail || account.customerEmail, companyName: account.companyName, notifyEmail: cfg.notifyEmail ?? null, requestedAt,
        }, 'customer');
        Logger.info(`Payment plan requested by customer ${customerId} on ${inv.invoiceNumber} (${count} instalments)`, loggerCtx);
        return { ok: true, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, instalments: count, message, requestedAt };
    }

    /** `config.allowCustomerPlanRequests` (mapped by Module A2; falls back to the raw column). */
    private async customerPlanRequestsAllowed(cfg: any, channelId: number): Promise<boolean> {
        if (cfg && cfg.allowCustomerPlanRequests !== undefined && cfg.allowCustomerPlanRequests !== null) return !!Number(cfg.allowCustomerPlanRequests) || cfg.allowCustomerPlanRequests === true;
        const [r] = await this.db.query(`SELECT allowCustomerPlanRequests AS v FROM ${T.config} WHERE channelId = ?`, [channelId]).catch(() => [] as any[]);
        return r?.v === undefined || r?.v === null ? true : !!Number(r.v);
    }

    /**
     * Keep the active plan in step with the invoice after money moved:
     * positive `deltaMinor` walks the instalments forward, negative winds
     * them back (refunds). Completes the plan when the invoice is paid and
     * clears an `overdue` invoice status once no instalment is late. Returns
     * the invoice status it settled on (null when the invoice has no plan).
     */
    private async syncPlanAfterPayment(invoiceId: number, deltaMinor: number, invoiceStatus: InvoiceStatus): Promise<InvoiceStatus | null> {
        const plan = await this.getPlanForInvoice(invoiceId);
        if (!plan || (plan.status !== 'active' && !(plan.status === 'completed' && deltaMinor < 0))) return null;
        let instalments = plan.instalments;
        if (deltaMinor > 0) instalments = applyPaymentToInstalments(instalments, deltaMinor).instalments;
        else if (deltaMinor < 0) instalments = reversePaymentFromInstalments(instalments, -deltaMinor).instalments;
        let status: InvoiceStatus = invoiceStatus;
        if (invoiceStatus === 'paid') {
            await this.persistInstalments(plan.id, instalments, 'completed');
            await this.publish('plan.completed', plan.channelId, plan.accountId, { planId: plan.id, invoiceId, totalMinor: plan.totalMinor }, 'system');
            return status;
        }
        // Still open: lateness comes from the instalments, not the invoice's own
        // due date (grace is the dunning run's business — here 0 only decides
        // whether an `overdue` invoice can drop back to open/part_paid).
        const marked = markOverdueInstalments(instalments, 0, new Date());
        if (invoiceStatus === 'overdue' && !marked.overdue) {
            const [row] = await this.db.query(`SELECT paidMinor FROM ${T.invoice} WHERE id = ?`, [invoiceId]);
            status = num(row?.paidMinor) > 0 ? 'part_paid' : 'open';
            await this.db.query(`UPDATE ${T.invoice} SET status = ?, updatedAt = NOW(3) WHERE id = ? AND status = 'overdue'`, [status, invoiceId]);
        }
        await this.persistInstalments(plan.id, instalments, plan.status === 'completed' ? 'active' : undefined);
        if (plan.status === 'completed') await this.publish('plan.reopened', plan.channelId, plan.accountId, { planId: plan.id, invoiceId, reversedMinor: -deltaMinor }, 'system');
        return status;
    }

    /** Dunning: persist instalment statuses / reminder bookkeeping computed by the daily run. */
    async updatePlanInstalments(planId: number, instalments: Instalment[]): Promise<void> {
        await this.persistInstalments(planId, instalments);
    }

    // ── CSV export (premium) ────────────────────────────────────────
    async exportCsv(kind: ExportKind, filters: ExportFilters = {}): Promise<string> {
        this.premiumOr402('exports');
        const big: any = { ...filters, page: 1, pageSize: 500 };
        const lines: string[] = [];
        const push = (cols: unknown[]) => lines.push(cols.map(csvEscape).join(','));
        if (kind === 'invoices') {
            push(['id', 'invoiceNumber', 'accountId', 'companyName', 'customerEmail', 'orderCode', 'purchaseOrder', 'currencyCode', 'amountMinor', 'lateFeeMinor', 'paidMinor', 'balanceMinor', 'status', 'issuedAt', 'dueAt', 'paidAt', 'daysOverdue']);
            for (let page = 1; ; page++) {
                const r = await this.listInvoices({ ...big, page });
                for (const i of r.items) push([i.id, i.invoiceNumber, i.accountId, i.companyName ?? '', i.customerEmail ?? '', i.orderCode, i.purchaseOrder, i.currencyCode, i.amountMinor, i.lateFeeMinor, i.paidMinor, i.balanceMinor, i.status, i.issuedAt, i.dueAt, i.paidAt, i.daysOverdue]);
                if (r.items.length < r.pageSize || page * r.pageSize >= r.total) break;
            }
        } else if (kind === 'settlements') {
            push(['id', 'accountId', 'method', 'status', 'currencyCode', 'amountMinor', 'unallocatedMinor', 'refundedMinor', 'reference', 'providerRef', 'receivedAt', 'allocations', 'note', 'actorName']);
            for (let page = 1; ; page++) {
                const r = await this.listSettlements({ ...big, page });
                for (const s of r.items) push([s.id, s.accountId, s.method, s.status, s.currencyCode, s.amountMinor, s.unallocatedMinor, s.refundedMinor, s.reference, s.providerRef, s.receivedAt, s.allocations.map(a => `${a.invoiceId}:${a.amountMinor}`).join(';'), s.note, s.actorName]);
                if (r.items.length < r.pageSize || page * r.pageSize >= r.total) break;
            }
        } else if (kind === 'ledger') {
            if (!filters.accountId) throw new SettlementsError('account_required', 'accountId is required for a ledger export', 400);
            push(['id', 'createdAt', 'kind', 'amountMinor', 'currencyCode', 'invoiceId', 'invoiceNumber', 'orderCode', 'settlementId', 'settlementMethod', 'reference', 'note', 'actorName', 'balanceMinor']);
            const rows = await this.ledgerRows('l.accountId = ?', [num(filters.accountId)]);
            let bal = 0;
            for (const l of rows) {
                bal += l.amountMinor;
                push([l.id, l.createdAt, l.kind, l.amountMinor, l.currencyCode, l.invoiceId, l.invoiceNumber, l.orderCode, l.settlementId, l.settlementMethod, l.reference, l.note, l.actorName, bal]);
            }
        } else {
            throw new SettlementsError('invalid_kind', `Unknown export kind "${kind}"`, 400);
        }
        return lines.join('\r\n') + '\r\n';
    }
}
