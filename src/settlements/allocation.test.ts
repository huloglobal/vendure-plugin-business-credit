// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { AllocationError, allocateExplicit, allocateOldestFirst, reverseProportionally, sortOldestFirst } from './allocation';

const invoices = [
    { id: 3, balanceMinor: 5000, dueAt: '2026-03-01T00:00:00.000Z' },
    { id: 1, balanceMinor: 12000, dueAt: '2026-01-15T00:00:00.000Z' },
    { id: 2, balanceMinor: 0, dueAt: '2026-02-01T00:00:00.000Z' },
    { id: 4, balanceMinor: 800, dueAt: '2026-01-15T00:00:00.000Z' },
];

describe('allocateOldestFirst', () => {
    it('orders by due date then id and skips zero balances', () => {
        expect(sortOldestFirst(invoices).map(i => i.id)).toEqual([1, 4, 2, 3]);
        const r = allocateOldestFirst(13000, invoices);
        expect(r.allocations).toEqual([
            { invoiceId: 1, amountMinor: 12000 },
            { invoiceId: 4, amountMinor: 800 },
            { invoiceId: 3, amountMinor: 200 },
        ]);
        expect(r.unallocatedMinor).toBe(0);
    });

    it('leaves the remainder unallocated when invoices are exhausted', () => {
        const r = allocateOldestFirst(20000, invoices);
        expect(r.allocations.reduce((s, a) => s + a.amountMinor, 0)).toBe(17800);
        expect(r.unallocatedMinor).toBe(2200);
    });

    it('partially pays the oldest invoice', () => {
        expect(allocateOldestFirst(100, invoices)).toEqual({ allocations: [{ invoiceId: 1, amountMinor: 100 }], unallocatedMinor: 0 });
    });

    it('handles no invoices and zero amount', () => {
        expect(allocateOldestFirst(500, [])).toEqual({ allocations: [], unallocatedMinor: 500 });
        expect(allocateOldestFirst(0, invoices)).toEqual({ allocations: [], unallocatedMinor: 0 });
    });

    it('rejects negative or fractional amounts', () => {
        expect(() => allocateOldestFirst(-1, invoices)).toThrow(AllocationError);
        expect(() => allocateOldestFirst(10.5, invoices)).toThrow(/non-negative integer/);
    });
});

describe('allocateExplicit', () => {
    it('accepts a valid request and reports the unallocated remainder', () => {
        const r = allocateExplicit(6000, [{ invoiceId: 3, amountMinor: 5000 }, { invoiceId: 4, amountMinor: 500 }], invoices);
        expect(r).toEqual({ allocations: [{ invoiceId: 3, amountMinor: 5000 }, { invoiceId: 4, amountMinor: 500 }], unallocatedMinor: 500 });
    });

    it('rejects unknown, duplicate, non-positive, over-balance and over-amount allocations', () => {
        const codeOf = (fn: () => unknown) => {
            try { fn(); } catch (e) { return (e as AllocationError).code; }
            return 'no_error';
        };
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 99, amountMinor: 10 }], invoices))).toBe('unknown_invoice');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 1, amountMinor: 10 }, { invoiceId: 1, amountMinor: 10 }], invoices))).toBe('duplicate_invoice');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 1, amountMinor: 0 }], invoices))).toBe('invalid_allocation_amount');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 1, amountMinor: 1.5 }], invoices))).toBe('invalid_allocation_amount');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 4, amountMinor: 801 }], invoices))).toBe('over_balance');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 1, amountMinor: 1001 }], invoices))).toBe('over_amount');
        expect(codeOf(() => allocateExplicit(1000, [{ invoiceId: 4, amountMinor: 800 }, { invoiceId: 3, amountMinor: 300 }], invoices))).toBe('over_amount');
    });

    it('an invoice with zero balance cannot be allocated to', () => {
        expect(() => allocateExplicit(1000, [{ invoiceId: 2, amountMinor: 1 }], invoices)).toThrow(/exceeds the balance 0/);
    });
});

describe('reverseProportionally', () => {
    it('splits proportionally and sums exactly', () => {
        const parts = [{ key: 1, amountMinor: 1000 }, { key: 2, amountMinor: 3000 }, { key: 3, amountMinor: 1 }];
        const r = reverseProportionally(1000, parts);
        expect(r.reduce((s, p) => s + p.amountMinor, 0)).toBe(1000);
        expect(r.find(p => p.key === 2)!.amountMinor).toBeGreaterThan(r.find(p => p.key === 1)!.amountMinor);
    });

    it('takes everything when the reversal covers the total', () => {
        expect(reverseProportionally(5000, [{ key: 1, amountMinor: 2000 }, { key: 2, amountMinor: 3000 }]))
            .toEqual([{ key: 1, amountMinor: 2000 }, { key: 2, amountMinor: 3000 }]);
    });

    it('returns nothing for a zero reversal or no live parts', () => {
        expect(reverseProportionally(0, [{ key: 1, amountMinor: 10 }])).toEqual([]);
        expect(reverseProportionally(10, [{ key: 1, amountMinor: 0 }])).toEqual([]);
    });
});
