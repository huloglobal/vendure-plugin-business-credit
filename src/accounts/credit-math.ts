import { AccountStatus, InvoiceStatus, MemberRole } from '../schema';
import { addDays, clampNonNegative, daysBetween, formatMinor } from '../money';
import { AgingBuckets, Availability, CreditDecision } from './types';

/**
 * Pure credit maths — no DB, no Nest. Everything the services and the
 * payment handler decide with is computed here so it can be unit-tested.
 *
 * Definitions (all money integer minor units):
 *   balance(invoice)   = amount + lateFee − paid, floored at 0
 *   exposure           = Σ balance over open | part_paid | overdue invoices
 *   overdue            = Σ balance over invoices past due + grace (or already marked overdue)
 *   effectiveLimit     = tempLimit while tempLimitExpiresAt > now, else creditLimit
 *   available          = max(0, effectiveLimit − exposure + creditBalance)
 */

/** Invoice statuses that count towards exposure. */
export const OPEN_INVOICE_STATUSES: InvoiceStatus[] = ['open', 'part_paid', 'overdue'];

export interface InvoiceLike {
    amountMinor: number;
    paidMinor: number;
    lateFeeMinor: number;
    status: InvoiceStatus | string;
    dueAt: Date | string;
}

export interface InvoiceSummary {
    exposureMinor: number;
    overdueMinor: number;
    /** Days past due of the oldest overdue invoice (0 when none). */
    oldestOverdueDays: number;
    openCount: number;
    overdueCount: number;
    /** Open balance falling due within the next 7 days (not yet past due). */
    dueIn7Minor: number;
    dueIn7Count: number;
}

export interface AvailabilityInput {
    accountId: number;
    status: AccountStatus;
    currencyCode: string;
    creditLimitMinor: number;
    tempLimitMinor: number | null;
    tempLimitExpiresAt: Date | string | null;
    termsDays: number;
    graceDays: number;
    requirePurchaseOrder: boolean;
    invoices: InvoiceLike[];
    creditBalanceMinor: number;
}

export interface DecideCreditOptions {
    requirePo: boolean;
    poProvided: boolean;
    /** Currency of the order being paid; checked against the account when given. */
    orderCurrencyCode?: string | null;
    /** How the customer reaches the account (`resolveAccountForCustomer`); `viewer` members cannot buy. */
    role?: MemberRole | null;
}

function toDate(v: Date | string | null | undefined): Date | null {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

export function isOpenStatus(status: string): boolean {
    return OPEN_INVOICE_STATUSES.includes(status as InvoiceStatus);
}

export function invoiceBalance(inv: Pick<InvoiceLike, 'amountMinor' | 'paidMinor' | 'lateFeeMinor'>): number {
    return clampNonNegative(Number(inv.amountMinor || 0) + Number(inv.lateFeeMinor || 0) - Number(inv.paidMinor || 0));
}

/** Whole days past the due date (0 when not yet due). */
export function daysPastDue(inv: Pick<InvoiceLike, 'dueAt'>, now: Date = new Date()): number {
    const due = toDate(inv.dueAt);
    if (!due) return 0;
    return clampNonNegative(daysBetween(due, now));
}

/**
 * Overdue = already marked by the cron, or an open/part-paid invoice past
 * `dueAt + graceDays`. Grace only delays the marking; the due date itself
 * (and therefore `daysPastDue`) never moves.
 */
export function isInvoiceOverdue(inv: InvoiceLike, graceDays: number, now: Date = new Date()): boolean {
    if (inv.status === 'overdue') return true;
    if (inv.status !== 'open' && inv.status !== 'part_paid') return false;
    const due = toDate(inv.dueAt);
    if (!due) return false;
    return addDays(due, Math.max(0, Number(graceDays) || 0)).getTime() < now.getTime();
}

export function summariseInvoices(invoices: InvoiceLike[], graceDays: number, now: Date = new Date()): InvoiceSummary {
    const out: InvoiceSummary = {
        exposureMinor: 0, overdueMinor: 0, oldestOverdueDays: 0, openCount: 0, overdueCount: 0, dueIn7Minor: 0, dueIn7Count: 0,
    };
    const in7 = addDays(now, 7).getTime();
    for (const inv of invoices) {
        if (!isOpenStatus(String(inv.status))) continue;
        const balance = invoiceBalance(inv);
        if (balance <= 0) continue;
        out.openCount++;
        out.exposureMinor += balance;
        if (isInvoiceOverdue(inv, graceDays, now)) {
            out.overdueCount++;
            out.overdueMinor += balance;
            out.oldestOverdueDays = Math.max(out.oldestOverdueDays, daysPastDue(inv, now));
        } else {
            const due = toDate(inv.dueAt);
            if (due && due.getTime() >= now.getTime() && due.getTime() <= in7) {
                out.dueIn7Count++;
                out.dueIn7Minor += balance;
            }
        }
    }
    return out;
}

export function effectiveLimit(
    creditLimitMinor: number, tempLimitMinor: number | null | undefined, tempLimitExpiresAt: Date | string | null | undefined,
    now: Date = new Date(),
): number {
    const temp = tempLimitMinor == null ? null : Number(tempLimitMinor);
    const exp = toDate(tempLimitExpiresAt ?? null);
    if (temp != null && Number.isFinite(temp) && exp && exp.getTime() > now.getTime()) return temp;
    return Number(creditLimitMinor) || 0;
}

export function computeAvailability(input: AvailabilityInput, now: Date = new Date()): Availability {
    const summary = summariseInvoices(input.invoices, input.graceDays, now);
    const creditLimitMinor = Number(input.creditLimitMinor) || 0;
    const eff = effectiveLimit(creditLimitMinor, input.tempLimitMinor, input.tempLimitExpiresAt, now);
    const creditBalanceMinor = clampNonNegative(Number(input.creditBalanceMinor) || 0);
    const tempActive = eff !== creditLimitMinor || (input.tempLimitMinor != null && toDate(input.tempLimitExpiresAt) != null
        && (toDate(input.tempLimitExpiresAt) as Date).getTime() > now.getTime());
    return {
        accountId: Number(input.accountId),
        status: input.status,
        currencyCode: input.currencyCode,
        creditLimitMinor,
        effectiveLimitMinor: eff,
        tempLimitMinor: tempActive ? Number(input.tempLimitMinor) : null,
        tempLimitExpiresAt: tempActive && toDate(input.tempLimitExpiresAt) ? (toDate(input.tempLimitExpiresAt) as Date).toISOString() : null,
        exposureMinor: summary.exposureMinor,
        creditBalanceMinor,
        availableMinor: clampNonNegative(eff - summary.exposureMinor + creditBalanceMinor),
        overdueMinor: summary.overdueMinor,
        oldestOverdueDays: summary.oldestOverdueDays,
        overdueHold: summary.overdueMinor > 0,
        termsDays: Number(input.termsDays) || 0,
        graceDays: Number(input.graceDays) || 0,
        requirePurchaseOrder: !!input.requirePurchaseOrder,
    };
}

/**
 * May this account pay `amountMinor` on credit right now? Checks run in
 * the order a customer would want to hear about them: account state first,
 * then paperwork, then money.
 */
export function decideCredit(availability: Availability | null | undefined, amountMinor: number, opts: DecideCreditOptions): CreditDecision {
    if (!availability) {
        return { ok: false, reason: 'no_account', message: 'No business credit account is set up for this customer.' };
    }
    const cur = availability.currencyCode || 'GBP';
    if (opts.role === 'viewer') {
        return { ok: false, reason: 'member_viewer', message: 'Your account role does not allow placing orders on account.' };
    }
    if (availability.status === 'suspended') {
        return { ok: false, reason: 'suspended', message: 'Your business credit account is on hold. Please contact us to settle any outstanding invoices.' };
    }
    if (availability.status !== 'active') {
        const why = availability.status === 'pending' ? 'is awaiting approval' : 'is closed';
        return { ok: false, reason: 'not_active', message: `Your business credit account ${why}.` };
    }
    if (opts.orderCurrencyCode && String(opts.orderCurrencyCode).toUpperCase() !== String(cur).toUpperCase()) {
        return {
            ok: false, reason: 'currency_mismatch',
            message: `Your credit account is held in ${cur}; this order is in ${String(opts.orderCurrencyCode).toUpperCase()}.`,
        };
    }
    if (opts.requirePo && !opts.poProvided) {
        return { ok: false, reason: 'po_required', message: 'A purchase order number is required to pay on account.' };
    }
    if (availability.overdueHold) {
        return {
            ok: false, reason: 'overdue_hold',
            message: `Your account has overdue invoices (${formatMinor(availability.overdueMinor, cur)}). Please settle them before placing further orders on account.`,
        };
    }
    const amount = Math.max(0, Math.round(Number(amountMinor) || 0));
    if (amount > availability.availableMinor) {
        return {
            ok: false, reason: 'over_limit',
            message: `This order (${formatMinor(amount, cur)}) exceeds your available credit of ${formatMinor(availability.availableMinor, cur)}.`,
        };
    }
    return { ok: true };
}

/** Open balances bucketed by days past due (current = not yet due). */
export function agingBuckets(invoices: InvoiceLike[], now: Date = new Date()): AgingBuckets {
    const b: AgingBuckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
    for (const inv of invoices) {
        if (!isOpenStatus(String(inv.status))) continue;
        const balance = invoiceBalance(inv);
        if (balance <= 0) continue;
        const d = daysPastDue(inv, now);
        if (d <= 0) b.current += balance;
        else if (d <= 30) b.d1_30 += balance;
        else if (d <= 60) b.d31_60 += balance;
        else if (d <= 90) b.d61_90 += balance;
        else b.d90plus += balance;
    }
    return b;
}

/** `dueAt = issuedAt + termsDays` — grace is deliberately NOT added. */
export function invoiceDueDate(issuedAt: Date, termsDays: number): Date {
    // The whole due day counts: "due 25 October" means until the end of that day (UTC), not the moment of issue.
    const d = addDays(issuedAt, Math.max(0, Math.floor(Number(termsDays) || 0)));
    d.setUTCHours(23, 59, 59, 999);
    return d;
}

/** `INV-000042` — prefix straight from config, sequence zero-padded to 6. */
export function formatInvoiceNumber(prefix: string, seq: number): string {
    return `${prefix ?? ''}${String(Math.max(0, Math.floor(Number(seq) || 0))).padStart(6, '0')}`;
}

/** Parse `reminderSchedule` from its JSON/CSV column form into sorted unique ints. */
export function parseReminderSchedule(raw: unknown): number[] {
    let arr: unknown[] = [];
    if (Array.isArray(raw)) arr = raw;
    else if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) return [];
        try {
            const parsed = JSON.parse(s);
            arr = Array.isArray(parsed) ? parsed : [parsed];
        } catch {
            arr = s.split(/[,\s]+/);
        }
    }
    const nums = arr.map(v => Math.trunc(Number(v))).filter(n => Number.isFinite(n) && Math.abs(n) <= 365);
    return Array.from(new Set(nums)).sort((a, b) => a - b);
}
