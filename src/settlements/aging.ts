// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { daysBetween } from '../money';
import type { AgingBuckets, LedgerRow, StatementLine } from './types';

/** Pure aging + statement-line maths (no DB). */

export interface AgeableInvoice {
    balanceMinor: number;
    dueAt: Date | string;
}

function toDate(v: Date | string): Date {
    return v instanceof Date ? v : new Date(v);
}

/** Whole days past due; 0 when not yet due or the date is unreadable. */
export function daysOverdue(dueAt: Date | string, now: Date = new Date()): number {
    const d = toDate(dueAt);
    if (Number.isNaN(d.getTime())) return 0;
    return Math.max(0, daysBetween(d, now));
}

/**
 * Buckets of open balance by days past due:
 * `current` (not yet due), 1–30, 31–60, 61–90, 90+.
 */
export function agingBuckets(invoices: AgeableInvoice[], now: Date = new Date()): AgingBuckets {
    const b: AgingBuckets = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, totalMinor: 0 };
    for (const inv of invoices) {
        const bal = Math.floor(Number(inv.balanceMinor) || 0);
        if (bal <= 0) continue;
        const days = daysOverdue(inv.dueAt, now);
        if (days <= 0) b.current += bal;
        else if (days <= 30) b.d1_30 += bal;
        else if (days <= 60) b.d31_60 += bal;
        else if (days <= 90) b.d61_90 += bal;
        else b.d90plus += bal;
        b.totalMinor += bal;
    }
    return b;
}

const METHOD_LABEL: Record<string, string> = {
    bank_transfer: 'bank transfer', card: 'card', direct_debit: 'direct debit', cheque: 'cheque', cash: 'cash',
    credit_note: 'credit note', write_off: 'write-off', other: 'payment',
};

export type StatementLedgerRow = Pick<LedgerRow, 'kind' | 'amountMinor' | 'createdAt' | 'reference' | 'note' | 'invoiceId' | 'settlementId'>
    & Partial<Pick<LedgerRow, 'invoiceNumber' | 'orderCode' | 'settlementMethod'>>;

/** Human description of a ledger row for statements and emails. */
export function describeLedgerRow(row: StatementLedgerRow): string {
    const inv = row.invoiceNumber ? `Invoice ${row.invoiceNumber}` : row.invoiceId ? `Invoice #${row.invoiceId}` : '';
    const order = row.orderCode ? ` (order ${row.orderCode})` : '';
    switch (row.kind) {
        case 'charge': return `${inv || 'Charge'}${order}`;
        case 'payment': {
            const via = row.settlementMethod ? METHOD_LABEL[row.settlementMethod] || row.settlementMethod : 'payment';
            return inv ? `Payment (${via}) — ${inv}` : `Payment (${via}) — credit on account`;
        }
        case 'credit_note': return inv ? `Credit note — ${inv}` : 'Credit note';
        case 'write_off': return inv ? `Write-off — ${inv}` : 'Write-off';
        case 'fee': return inv ? `Late fee — ${inv}` : 'Late fee';
        case 'refund': return inv ? `Refund — ${inv}` : 'Refund';
        case 'adjustment': return row.note || (inv ? `Adjustment — ${inv}` : 'Adjustment');
        default: return row.note || String(row.kind);
    }
}

/**
 * Running-balance statement lines from signed ledger rows (positive =
 * debit / owed more, negative = credit / owed less), in the order given.
 */
export function statementLines(openingBalanceMinor: number, rows: StatementLedgerRow[]): { lines: StatementLine[]; closingBalanceMinor: number; debitMinor: number; creditMinor: number } {
    let balance = Math.floor(Number(openingBalanceMinor) || 0);
    let debitMinor = 0;
    let creditMinor = 0;
    const lines: StatementLine[] = [];
    for (const r of rows) {
        const amt = Math.floor(Number(r.amountMinor) || 0);
        balance += amt;
        const debit = amt > 0 ? amt : 0;
        const credit = amt < 0 ? -amt : 0;
        debitMinor += debit;
        creditMinor += credit;
        const d = toDate(r.createdAt);
        lines.push({
            date: Number.isNaN(d.getTime()) ? String(r.createdAt) : d.toISOString(),
            type: r.kind,
            reference: r.reference ?? (r.invoiceNumber ?? null),
            description: describeLedgerRow(r),
            debitMinor: debit,
            creditMinor: credit,
            balanceMinor: balance,
            invoiceId: r.invoiceId ?? null,
            settlementId: r.settlementId ?? null,
        });
    }
    return { lines, closingBalanceMinor: balance, debitMinor, creditMinor };
}
