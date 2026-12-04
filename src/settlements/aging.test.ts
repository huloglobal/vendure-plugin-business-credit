// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { agingBuckets, daysOverdue, describeLedgerRow, statementLines } from './aging';

const now = new Date('2026-09-16T12:00:00.000Z');

describe('daysOverdue', () => {
    it('is zero before and on the due date, whole days after', () => {
        expect(daysOverdue('2026-09-20T00:00:00.000Z', now)).toBe(0);
        expect(daysOverdue('2026-09-16T00:00:00.000Z', now)).toBe(0);
        expect(daysOverdue('2026-09-15T11:00:00.000Z', now)).toBe(1);
        expect(daysOverdue('2026-08-01T12:00:00.000Z', now)).toBe(46);
        expect(daysOverdue('not a date', now)).toBe(0);
    });
});

describe('agingBuckets', () => {
    it('places balances by days past due and ignores non-positive balances', () => {
        const b = agingBuckets([
            { balanceMinor: 100, dueAt: '2026-10-01T00:00:00.000Z' },   // current
            { balanceMinor: 200, dueAt: '2026-09-10T00:00:00.000Z' },   // 6 days
            { balanceMinor: 300, dueAt: '2026-08-17T00:00:00.000Z' },   // 30 days → d1_30
            { balanceMinor: 400, dueAt: '2026-08-16T00:00:00.000Z' },   // 31 days → d31_60
            { balanceMinor: 500, dueAt: '2026-07-01T00:00:00.000Z' },   // 77 days → d61_90
            { balanceMinor: 600, dueAt: '2026-01-01T00:00:00.000Z' },   // 258 days → d90plus
            { balanceMinor: 0, dueAt: '2026-01-01T00:00:00.000Z' },
            { balanceMinor: -50, dueAt: '2026-01-01T00:00:00.000Z' },
        ], now);
        expect(b).toEqual({ current: 100, d1_30: 500, d31_60: 400, d61_90: 500, d90plus: 600, totalMinor: 2100 });
    });
});

describe('statementLines', () => {
    it('keeps a running balance and totals debits/credits', () => {
        const r = statementLines(1000, [
            { kind: 'charge', amountMinor: 12000, createdAt: '2026-09-01T10:00:00.000Z', reference: null, note: null, invoiceId: 7, settlementId: null, invoiceNumber: 'INV-000007', orderCode: 'ABC' },
            { kind: 'payment', amountMinor: -5000, createdAt: '2026-09-05T10:00:00.000Z', reference: 'BACS 123', note: null, invoiceId: 7, settlementId: 3, invoiceNumber: 'INV-000007', settlementMethod: 'bank_transfer' },
            { kind: 'fee', amountMinor: 250, createdAt: '2026-09-10T10:00:00.000Z', reference: null, note: null, invoiceId: 7, settlementId: null, invoiceNumber: 'INV-000007' },
        ]);
        expect(r.closingBalanceMinor).toBe(1000 + 12000 - 5000 + 250);
        expect(r.debitMinor).toBe(12250);
        expect(r.creditMinor).toBe(5000);
        expect(r.lines.map(l => l.balanceMinor)).toEqual([13000, 8000, 8250]);
        expect(r.lines[0]).toMatchObject({ description: 'Invoice INV-000007 (order ABC)', debitMinor: 12000, creditMinor: 0, reference: 'INV-000007' });
        expect(r.lines[1]).toMatchObject({ description: 'Payment (bank transfer) — Invoice INV-000007', debitMinor: 0, creditMinor: 5000, reference: 'BACS 123' });
        expect(r.lines[2].description).toBe('Late fee — Invoice INV-000007');
    });

    it('describes every kind', () => {
        const base = { amountMinor: 0, createdAt: now.toISOString(), reference: null, note: null, invoiceId: null, settlementId: null };
        expect(describeLedgerRow({ ...base, kind: 'payment', settlementMethod: 'card' })).toBe('Payment (card) — credit on account');
        expect(describeLedgerRow({ ...base, kind: 'credit_note', invoiceId: 2 })).toBe('Credit note — Invoice #2');
        expect(describeLedgerRow({ ...base, kind: 'write_off', invoiceNumber: 'INV-1' })).toBe('Write-off — Invoice INV-1');
        expect(describeLedgerRow({ ...base, kind: 'refund' })).toBe('Refund');
        expect(describeLedgerRow({ ...base, kind: 'adjustment', note: 'Credit applied from settlement #4' })).toBe('Credit applied from settlement #4');
        expect(describeLedgerRow({ ...base, kind: 'charge' })).toBe('Charge');
    });
});
