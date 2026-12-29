// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { InvoiceLine } from '../accounts/credit-math';
import type { InvoiceStatus, LedgerKind, PlanStatus, SettlementMethod, SettlementStatus } from '../schema';

/** Row of `business_credit_invoice` with the derived `balanceMinor` / `daysOverdue`. */
export interface InvoiceRow {
    id: number;
    accountId: number;
    channelId: number;
    customerId: number;
    orderId: number | null;
    orderCode: string | null;
    invoiceNumber: string;
    currencyCode: string;
    amountMinor: number;
    paidMinor: number;
    lateFeeMinor: number;
    /** `amountMinor + lateFeeMinor − paidMinor`; 0 for `paid`, `written_off` and `void`. */
    balanceMinor: number;
    status: InvoiceStatus;
    issuedAt: string;
    dueAt: string;
    paidAt: string | null;
    /** Whole days past `dueAt` (0 when not yet due). */
    daysOverdue: number;
    purchaseOrder: string | null;
    remindersSent: number[];
    lastReminderAt: string | null;
    lastFeeAppliedAt: string | null;
    payLinkRef: string | null;
    notes: string | null;
    /** `order` (raised by Pay on Account) or `manual` (raised by an admin, no order). */
    source: 'order' | 'manual';
    /** Lines of an admin-raised invoice (null for order invoices). */
    lines: InvoiceLine[] | null;
    createdAt: string;
    updatedAt: string;
    /** Joined from the account / customer for listings. */
    companyName?: string | null;
    customerName?: string | null;
    customerEmail?: string | null;
}

export interface SettlementAllocation {
    invoiceId: number;
    amountMinor: number;
    /** Set when part of this allocation was reversed by `refundSettlement`. */
    refundedMinor?: number;
}

export interface SettlementRow {
    id: number;
    accountId: number;
    channelId: number;
    method: SettlementMethod;
    status: SettlementStatus;
    amountMinor: number;
    currencyCode: string;
    reference: string | null;
    providerRef: string | null;
    receivedAt: string;
    allocations: SettlementAllocation[];
    unallocatedMinor: number;
    /** Sum of `refund` ledger rows against this settlement. */
    refundedMinor: number;
    note: string | null;
    actorName: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface LedgerRow {
    id: number;
    accountId: number;
    channelId: number;
    kind: LedgerKind;
    /** Signed: charges/fees/refunds positive, payments/credit notes/write-offs negative. */
    amountMinor: number;
    currencyCode: string;
    invoiceId: number | null;
    invoiceNumber?: string | null;
    orderCode?: string | null;
    settlementId: number | null;
    settlementMethod?: SettlementMethod | null;
    orderId: number | null;
    reference: string | null;
    note: string | null;
    actorName: string | null;
    createdAt: string;
}

export interface AllocationInput {
    invoiceId: number;
    amountMinor: number;
}

export interface RecordSettlementInput {
    method: SettlementMethod;
    amountMinor: number;
    reference?: string | null;
    /** Provider-side id (Stripe payment_intent). Never recorded twice. */
    providerRef?: string | null;
    receivedAt?: Date | string | null;
    /** Explicit per-invoice allocation, or `'auto'` / omitted for oldest-first. */
    allocations?: AllocationInput[] | 'auto';
    note?: string | null;
}

export interface RecordSettlementResult {
    settlement: SettlementRow;
    /** True when a settlement with the same `providerRef` already existed and nothing was written. */
    duplicate: boolean;
    paidInvoiceIds: number[];
}

export interface ApplyCreditResult {
    appliedMinor: number;
    allocations: Array<SettlementAllocation & { settlementId: number }>;
}

export interface Paged<T> {
    items: T[];
    total: number;
    page: number;
    pageSize: number;
}

export interface InvoiceFilters {
    accountId?: number;
    channelId?: number;
    customerId?: number;
    status?: InvoiceStatus | 'open_any';
    overdueOnly?: boolean;
    search?: string;
    page?: number;
    pageSize?: number;
}

export interface SettlementFilters {
    accountId?: number;
    channelId?: number;
    method?: SettlementMethod;
    status?: SettlementStatus;
    page?: number;
    pageSize?: number;
}

export interface PayLinkResult {
    url: string;
    sessionId: string;
    amountMinor: number;
    currencyCode: string;
    invoiceIds: number[];
}

export interface WebhookOutcome {
    handled: boolean;
    reason?: string;
    eventType?: string;
    settlementId?: number;
    duplicate?: boolean;
    invoiceIds?: number[];
    /** True when the session was a prepaid funds top-up rather than invoice payment. */
    topUp?: boolean;
}

export type ExportKind = 'invoices' | 'settlements' | 'ledger';

/** Filters accepted by `exportCsv`; `status` is interpreted per kind. */
export type ExportFilters = Omit<InvoiceFilters, 'status'> & Omit<SettlementFilters, 'status'> & { status?: string };

export interface AgingBuckets {
    current: number;
    d1_30: number;
    d31_60: number;
    d61_90: number;
    d90plus: number;
    totalMinor: number;
}

export interface StatementLine {
    date: string;
    type: LedgerKind;
    reference: string | null;
    description: string;
    debitMinor: number;
    creditMinor: number;
    balanceMinor: number;
    invoiceId: number | null;
    settlementId: number | null;
}

export interface StatementAccount {
    id: number;
    channelId: number;
    customerId: number;
    accountRef: string | null;
    companyName: string | null;
    customerName: string | null;
    customerEmail: string | null;
    billingEmail: string | null;
    status: string;
    creditLimitMinor: number;
    /** 0.9.0: so the statement can tell a £0.00 "no fixed limit" account from one with a temporary limit. */
    tempLimitMinor?: number | null;
    tempLimitExpiresAt?: Date | string | null;
    termsDays: number;
    currencyCode: string;
}

export interface Statement {
    account: StatementAccount;
    from: string;
    to: string;
    openingBalanceMinor: number;
    lines: StatementLine[];
    closingBalanceMinor: number;
    totals: { debitMinor: number; creditMinor: number };
    aging: AgingBuckets;
    openInvoices: InvoiceRow[];
    currencyCode: string;
    generatedAt: string;
}

/** Subset of the channel config the statement renderer reads (Module A owns the full type). */
export interface StatementBranding {
    businessName?: string | null;
    remittanceText?: string | null;
    emailFooter?: string | null;
    currencyCode?: string | null;
    /** A £0.00 limit means no fixed limit in this channel (shown as such on the statement). */
    zeroLimitNoLimit?: boolean | null;
}

// ── Payment plans ───────────────────────────────────────────────────
export type InstalmentStatus = 'due' | 'paid' | 'overdue';

/** One entry of `business_credit_plan.instalments` (JSON). */
export interface Instalment {
    n: number;
    /** ISO date-time. */
    dueAt: string;
    amountMinor: number;
    paidMinor: number;
    status: InstalmentStatus;
    /** Reminder schedule days already sent for this instalment (dunning). */
    remindersSent?: number[];
}

export interface InstalmentSpec {
    dueAt: string | Date;
    amountMinor: number;
}

export interface CreatePlanInput {
    /** Number of equal instalments, or an explicit schedule adding up to the balance. */
    instalments: number | InstalmentSpec[];
    /** First due date for an equal split (default `now + intervalDays`). */
    startAt?: string | Date | null;
    /** Days between equal instalments (default 30). */
    intervalDays?: number | null;
    note?: string | null;
}

export interface RequestPlanInput {
    instalments: number;
    message?: string | null;
}

export interface PlanRow {
    id: number;
    invoiceId: number;
    accountId: number;
    channelId: number;
    status: PlanStatus;
    instalments: Instalment[];
    note: string | null;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
    // ── derived ──
    totalMinor: number;
    paidMinor: number;
    remainingMinor: number;
    nextDueAt: string | null;
    nextInstalment: number | null;
    paidCount: number;
    overdueCount: number;
    // ── joined from the invoice / account for listings ──
    invoiceNumber?: string | null;
    currencyCode?: string | null;
    invoiceStatus?: InvoiceStatus | null;
    companyName?: string | null;
    customerEmail?: string | null;
}

export interface PlanFilters {
    channelId?: number;
    accountId?: number;
    invoiceId?: number;
    status?: PlanStatus | 'all';
    page?: number;
    pageSize?: number;
}

/** Thrown by the services; controllers map `status` straight to HTTP. */
export class SettlementsError extends Error {
    constructor(public readonly code: string, message: string, public readonly status: number = 400, public readonly extra?: Record<string, unknown>) {
        super(message);
        this.name = 'SettlementsError';
    }
    toJSON(): Record<string, unknown> {
        return { error: this.code, message: this.message, ...(this.extra || {}) };
    }
}
