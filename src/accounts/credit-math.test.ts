// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    agingBuckets, computeAvailability, decideCredit, effectiveLimit, formatInvoiceNumber, invoiceBalance, invoiceDueDate,
    isInvoiceOverdue, isNoLimit, parseReminderSchedule, summariseInvoices,
} from './credit-math';
import { Availability } from './types';

const NOW = new Date('2026-09-16T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const daysAhead = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

function inv(p: { amount: number; paid?: number; fee?: number; status?: string; due: Date }) {
    return { amountMinor: p.amount, paidMinor: p.paid ?? 0, lateFeeMinor: p.fee ?? 0, status: p.status ?? 'open', dueAt: p.due };
}

function baseAvailability(over: Partial<Availability> = {}): Availability {
    return {
        accountId: 1, status: 'active', currencyCode: 'GBP', creditLimitMinor: 50000, effectiveLimitMinor: 50000,
        tempLimitMinor: null, tempLimitExpiresAt: null, exposureMinor: 0, creditBalanceMinor: 0, availableMinor: 50000,
        overdueMinor: 0, oldestOverdueDays: 0, overdueHold: false, termsDays: 30, graceDays: 0, requirePurchaseOrder: false,
        noLimit: false,
        ...over,
    };
}

describe('invoiceBalance', () => {
    it('is amount + lateFee − paid, floored at zero', () => {
        expect(invoiceBalance({ amountMinor: 1000, paidMinor: 0, lateFeeMinor: 0 })).toBe(1000);
        expect(invoiceBalance({ amountMinor: 1000, paidMinor: 400, lateFeeMinor: 50 })).toBe(650);
        expect(invoiceBalance({ amountMinor: 1000, paidMinor: 2000, lateFeeMinor: 0 })).toBe(0);
    });
});

describe('isInvoiceOverdue', () => {
    it('honours grace days for open invoices but not for marked ones', () => {
        expect(isInvoiceOverdue(inv({ amount: 1, due: daysAgo(2) }), 0, NOW)).toBe(true);
        expect(isInvoiceOverdue(inv({ amount: 1, due: daysAgo(2) }), 5, NOW)).toBe(false);
        expect(isInvoiceOverdue(inv({ amount: 1, due: daysAgo(6) }), 5, NOW)).toBe(true);
        expect(isInvoiceOverdue(inv({ amount: 1, due: daysAhead(1), status: 'overdue' }), 30, NOW)).toBe(true);
        expect(isInvoiceOverdue(inv({ amount: 1, due: daysAgo(90), status: 'paid' }), 0, NOW)).toBe(false);
    });
});

describe('summariseInvoices', () => {
    it('sums exposure, overdue and oldest days, skipping settled invoices', () => {
        const s = summariseInvoices([
            inv({ amount: 12000, due: daysAhead(20) }),
            inv({ amount: 8000, paid: 3000, status: 'part_paid', due: daysAgo(10) }),
            inv({ amount: 5000, fee: 100, status: 'overdue', due: daysAgo(45) }),
            inv({ amount: 9999, status: 'paid', paid: 9999, due: daysAgo(3) }),
            inv({ amount: 700, status: 'void', due: daysAgo(3) }),
            inv({ amount: 300, due: daysAhead(3) }),
        ], 0, NOW);
        expect(s.exposureMinor).toBe(12000 + 5000 + 5100 + 300);
        expect(s.overdueMinor).toBe(5000 + 5100);
        expect(s.oldestOverdueDays).toBe(45);
        expect(s.openCount).toBe(4);
        expect(s.overdueCount).toBe(2);
        expect(s.dueIn7Minor).toBe(300);
        expect(s.dueIn7Count).toBe(1);
    });
    it('returns zeros for no invoices', () => {
        expect(summariseInvoices([], 0, NOW)).toEqual({
            exposureMinor: 0, overdueMinor: 0, oldestOverdueDays: 0, openCount: 0, overdueCount: 0, dueIn7Minor: 0, dueIn7Count: 0,
        });
    });
});

describe('effectiveLimit', () => {
    it('uses the temporary limit only while unexpired', () => {
        expect(effectiveLimit(50000, 80000, daysAhead(1), NOW)).toBe(80000);
        expect(effectiveLimit(50000, 80000, daysAgo(1), NOW)).toBe(50000);
        expect(effectiveLimit(50000, null, null, NOW)).toBe(50000);
        expect(effectiveLimit(50000, 80000, null, NOW)).toBe(50000);
    });
});

describe('computeAvailability', () => {
    it('available = limit − exposure + credit balance, never negative', () => {
        const av = computeAvailability({
            accountId: 7, status: 'active', currencyCode: 'GBP', creditLimitMinor: 50000, tempLimitMinor: null, tempLimitExpiresAt: null,
            termsDays: 30, graceDays: 0, requirePurchaseOrder: false, creditBalanceMinor: 2500,
            invoices: [inv({ amount: 12000, due: daysAhead(10) })],
        }, NOW);
        expect(av.exposureMinor).toBe(12000);
        expect(av.availableMinor).toBe(50000 - 12000 + 2500);
        expect(av.overdueHold).toBe(false);
        expect(av.tempLimitMinor).toBeNull();

        const over = computeAvailability({
            accountId: 7, status: 'active', currencyCode: 'GBP', creditLimitMinor: 1000, tempLimitMinor: null, tempLimitExpiresAt: null,
            termsDays: 30, graceDays: 0, requirePurchaseOrder: false, creditBalanceMinor: 0,
            invoices: [inv({ amount: 5000, due: daysAhead(10) })],
        }, NOW);
        expect(over.availableMinor).toBe(0);
    });
    it('reports the temporary limit while active and flags overdue holds', () => {
        const av = computeAvailability({
            accountId: 7, status: 'active', currencyCode: 'GBP', creditLimitMinor: 50000, tempLimitMinor: 90000, tempLimitExpiresAt: daysAhead(5),
            termsDays: 30, graceDays: 3, requirePurchaseOrder: true, creditBalanceMinor: 0,
            invoices: [inv({ amount: 4000, due: daysAgo(10) })],
        }, NOW);
        expect(av.effectiveLimitMinor).toBe(90000);
        expect(av.tempLimitMinor).toBe(90000);
        expect(av.tempLimitExpiresAt).toBe(daysAhead(5).toISOString());
        expect(av.availableMinor).toBe(86000);
        expect(av.overdueMinor).toBe(4000);
        expect(av.oldestOverdueDays).toBe(10);
        expect(av.overdueHold).toBe(true);
        expect(av.requirePurchaseOrder).toBe(true);
    });
});

describe('decideCredit', () => {
    it('declines without an account', () => {
        expect(decideCredit(null, 100, { requirePo: false, poProvided: false })).toMatchObject({ ok: false, reason: 'no_account' });
    });
    it('checks account state before anything else', () => {
        expect(decideCredit(baseAvailability({ status: 'suspended', overdueHold: true }), 1, { requirePo: true, poProvided: false }))
            .toMatchObject({ ok: false, reason: 'suspended' });
        expect(decideCredit(baseAvailability({ status: 'pending' }), 1, { requirePo: false, poProvided: false }))
            .toMatchObject({ ok: false, reason: 'not_active' });
        expect(decideCredit(baseAvailability({ status: 'closed' }), 1, { requirePo: false, poProvided: false }))
            .toMatchObject({ ok: false, reason: 'not_active' });
    });
    it('declines viewer members before anything else; owners and buyers pass through', () => {
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, role: 'viewer' }))
            .toMatchObject({ ok: false, reason: 'member_viewer', message: 'Your account role does not allow placing orders on account.' });
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, role: 'buyer' })).toEqual({ ok: true });
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, role: 'owner' })).toEqual({ ok: true });
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, role: null })).toEqual({ ok: true });
        // No account at all still wins over the role.
        expect(decideCredit(null, 100, { requirePo: false, poProvided: false, role: 'viewer' })).toMatchObject({ ok: false, reason: 'no_account' });
    });
    it('rejects currency mismatches and missing purchase orders', () => {
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, orderCurrencyCode: 'EUR' }))
            .toMatchObject({ ok: false, reason: 'currency_mismatch' });
        expect(decideCredit(baseAvailability(), 100, { requirePo: false, poProvided: false, orderCurrencyCode: 'gbp' })).toEqual({ ok: true });
        expect(decideCredit(baseAvailability(), 100, { requirePo: true, poProvided: false }))
            .toMatchObject({ ok: false, reason: 'po_required' });
        expect(decideCredit(baseAvailability(), 100, { requirePo: true, poProvided: true })).toEqual({ ok: true });
    });
    it('holds on overdue and declines over the limit', () => {
        const held = decideCredit(baseAvailability({ overdueHold: true, overdueMinor: 500 }), 100, { requirePo: false, poProvided: false });
        expect(held).toMatchObject({ ok: false, reason: 'overdue_hold' });
        expect(held.message).toContain('£5.00');
        const over = decideCredit(baseAvailability({ availableMinor: 38000 }), 40000, { requirePo: false, poProvided: false });
        expect(over).toMatchObject({ ok: false, reason: 'over_limit' });
        expect(over.message).toContain('£400.00');
        expect(over.message).toContain('£380.00');
        expect(decideCredit(baseAvailability({ availableMinor: 38000 }), 38000, { requirePo: false, poProvided: false })).toEqual({ ok: true });
        expect(decideCredit(baseAvailability({ availableMinor: 38000 }), 12000, { requirePo: false, poProvided: false })).toEqual({ ok: true });
    });
});

describe('a £0.00 limit (0.9.0)', () => {
    const zeroLimit = (over: Record<string, unknown> = {}) => ({
        accountId: 6, status: 'active' as const, currencyCode: 'GBP', creditLimitMinor: 0, tempLimitMinor: null, tempLimitExpiresAt: null,
        termsDays: 30, graceDays: 0, requirePurchaseOrder: false, creditBalanceMinor: 0, invoices: [] as ReturnType<typeof inv>[],
        ...over,
    });

    it('means no fixed limit only where the channel says so, and only while the effective limit is 0', () => {
        expect(isNoLimit(0, true)).toBe(true);
        expect(isNoLimit(0, false)).toBe(false);
        expect(isNoLimit(0, undefined)).toBe(false);
        expect(isNoLimit(50000, true)).toBe(false);
        expect(computeAvailability(zeroLimit(), NOW).noLimit).toBe(false);
        expect(computeAvailability(zeroLimit({ zeroLimitNoLimit: true }), NOW).noLimit).toBe(true);
        expect(computeAvailability({ ...zeroLimit({ zeroLimitNoLimit: true }), creditLimitMinor: 50000 }, NOW).noLimit).toBe(false);
        // An active temporary limit caps the account while it lasts; once it expires the £0.00 limit is "no fixed limit" again.
        expect(computeAvailability(zeroLimit({ zeroLimitNoLimit: true, tempLimitMinor: 20000, tempLimitExpiresAt: daysAhead(3) }), NOW).noLimit).toBe(false);
        expect(computeAvailability(zeroLimit({ zeroLimitNoLimit: true, tempLimitMinor: 20000, tempLimitExpiresAt: daysAgo(1) }), NOW).noLimit).toBe(true);
    });

    it('with no fixed limit, orders of any size go on account on the agreed terms', () => {
        const av = computeAvailability(zeroLimit({ zeroLimitNoLimit: true, invoices: [inv({ amount: 120000, due: daysAhead(20) })] }), NOW);
        expect(av.availableMinor).toBe(0);
        expect(av.termsDays).toBe(30);
        expect(decideCredit(av, 250000, { requirePo: false, poProvided: false })).toEqual({ ok: true });
        // Prepaid-only (the setting off) still refuses the same order.
        const prepaid = computeAvailability(zeroLimit({ invoices: [inv({ amount: 120000, due: daysAhead(20) })] }), NOW);
        expect(decideCredit(prepaid, 250000, { requirePo: false, poProvided: false })).toMatchObject({ ok: false, reason: 'over_limit' });
    });

    it('with no fixed limit, overdue invoices, suspension, viewers, currency and the PO rule still stop the order', () => {
        const overdue = computeAvailability(zeroLimit({ zeroLimitNoLimit: true, invoices: [inv({ amount: 5000, due: daysAgo(2) })] }), NOW);
        expect(overdue.noLimit).toBe(true);
        expect(decideCredit(overdue, 100, { requirePo: false, poProvided: false })).toMatchObject({ ok: false, reason: 'overdue_hold' });
        const ok = baseAvailability({ creditLimitMinor: 0, effectiveLimitMinor: 0, availableMinor: 0, noLimit: true });
        expect(decideCredit({ ...ok, status: 'suspended' }, 100, { requirePo: false, poProvided: false })).toMatchObject({ ok: false, reason: 'suspended' });
        expect(decideCredit(ok, 100, { requirePo: false, poProvided: false, role: 'viewer' })).toMatchObject({ ok: false, reason: 'member_viewer' });
        expect(decideCredit(ok, 100, { requirePo: false, poProvided: false, orderCurrencyCode: 'EUR' })).toMatchObject({ ok: false, reason: 'currency_mismatch' });
        expect(decideCredit(ok, 100, { requirePo: true, poProvided: false })).toMatchObject({ ok: false, reason: 'po_required' });
        expect(decideCredit(ok, 100, { requirePo: true, poProvided: true })).toEqual({ ok: true });
    });
});

describe('agingBuckets', () => {
    it('buckets open balances by days past due', () => {
        const b = agingBuckets([
            inv({ amount: 100, due: daysAhead(5) }),
            inv({ amount: 200, due: daysAgo(1) }),
            inv({ amount: 300, due: daysAgo(30) }),
            inv({ amount: 400, due: daysAgo(31) }),
            inv({ amount: 500, due: daysAgo(60), status: 'overdue' }),
            inv({ amount: 600, due: daysAgo(61) }),
            inv({ amount: 700, due: daysAgo(90) }),
            inv({ amount: 800, due: daysAgo(91) }),
            inv({ amount: 9000, due: daysAgo(200), status: 'written_off' }),
            inv({ amount: 50, paid: 50, due: daysAgo(200), status: 'paid' }),
        ], NOW);
        expect(b).toEqual({ current: 100, d1_30: 500, d31_60: 900, d61_90: 1300, d90plus: 800 });
    });
});

describe('invoice numbering and due dates', () => {
    it('formats INV-000042', () => {
        expect(formatInvoiceNumber('INV-', 42)).toBe('INV-000042');
        expect(formatInvoiceNumber('', 1)).toBe('000001');
        expect(formatInvoiceNumber('ACME/', 1234567)).toBe('ACME/1234567');
    });
    it('dueAt = issuedAt + termsDays (grace not added)', () => {
        const endOfDay = (d: Date) => { const x = new Date(d); x.setUTCHours(23, 59, 59, 999); return x; };
        expect(invoiceDueDate(NOW, 30).toISOString()).toBe(endOfDay(daysAhead(30)).toISOString());
        expect(invoiceDueDate(NOW, 0).toISOString()).toBe(endOfDay(NOW).toISOString());
        expect(invoiceDueDate(NOW, -5).toISOString()).toBe(endOfDay(NOW).toISOString());
        expect(invoiceDueDate(NOW, 30).getTime()).toBeGreaterThan(daysAhead(30).getTime());
    });
});

describe('parseReminderSchedule', () => {
    it('accepts JSON, CSV and arrays; sorts, dedupes, drops junk', () => {
        expect(parseReminderSchedule('[-3,0,7,14,30]')).toEqual([-3, 0, 7, 14, 30]);
        expect(parseReminderSchedule('7, -3,0,7')).toEqual([-3, 0, 7]);
        expect(parseReminderSchedule([14, 'x', 1000, 7])).toEqual([7, 14]);
        expect(parseReminderSchedule('')).toEqual([]);
        expect(parseReminderSchedule(null)).toEqual([]);
    });
});
