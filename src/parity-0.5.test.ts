// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';

import {
    computeAvailability, decideCredit, InvoiceLineError, normaliseInvoiceLines, OVERRIDABLE_CREDIT_REASONS, parseInvoiceLines,
} from './accounts/credit-math';
import { BusinessCreditService } from './business-credit.service';
import { formatInvoiceLines } from './dunning/dunning.service';
import { renderKind, sampleVars } from './dunning/templates';
import { RATE_LIMITS, RateLimiter } from './rate-limit';
import { configureBusinessCredit } from './runtime';

describe('admin-raised invoice lines (0.5.0)', () => {
    it('normalises lines, totals in minor units, rounds quantity to 3 decimals', () => {
        const r = normaliseInvoiceLines([
            { description: '  Consulting   day ', quantity: 2, unitPriceMinor: 45000 },
            { description: 'Cable', quantity: '1.5', unitPriceMinor: '999' },
            { description: 'Fixed fee', unitPriceMinor: 1000 }, // quantity defaults to 1
            { description: '', unitPriceMinor: '' }, // an empty form row is skipped
        ]);
        expect(r.lines).toEqual([
            { description: 'Consulting day', quantity: 2, unitPriceMinor: 45000, totalMinor: 90000 },
            { description: 'Cable', quantity: 1.5, unitPriceMinor: 999, totalMinor: 1499 },
            { description: 'Fixed fee', quantity: 1, unitPriceMinor: 1000, totalMinor: 1000 },
        ]);
        expect(r.totalMinor).toBe(92499);
    });

    it('accepts the WordPress field names qty / unit', () => {
        expect(normaliseInvoiceLines([{ description: 'Widget', qty: 3, unit: 250 }]).totalMinor).toBe(750);
    });

    it('refuses a mistyped quantity, a negative or fractional price and a missing description', () => {
        const bad = (lines: unknown[]) => () => normaliseInvoiceLines(lines);
        expect(bad([{ description: 'A', quantity: 'two', unitPriceMinor: 100 }])).toThrow(InvoiceLineError);
        expect(bad([{ description: 'A', quantity: 0, unitPriceMinor: 100 }])).toThrow(/Line 1/);
        expect(bad([{ description: 'A', quantity: 1, unitPriceMinor: -5 }])).toThrow(/Line 1/);
        expect(bad([{ description: 'A', quantity: 1, unitPriceMinor: 10.5 }])).toThrow(/whole-number/);
        expect(bad([{ quantity: 1, unitPriceMinor: 100 }])).toThrow(/description/);
    });

    it('refuses no lines, a zero total and too many lines', () => {
        expect(() => normaliseInvoiceLines([])).toThrow(expect.objectContaining({ code: 'no_lines' }));
        expect(() => normaliseInvoiceLines('nope')).toThrow(expect.objectContaining({ code: 'no_lines' }));
        expect(() => normaliseInvoiceLines([{ description: 'Free sample', quantity: 1, unitPriceMinor: 0 }])).toThrow(expect.objectContaining({ code: 'invalid_total' }));
        const many = Array.from({ length: 101 }, (_, i) => ({ description: `L${i}`, quantity: 1, unitPriceMinor: 1 }));
        expect(() => normaliseInvoiceLines(many)).toThrow(expect.objectContaining({ code: 'too_many_lines' }));
    });

    it('parses stored lines tolerantly (JSON string, array, junk)', () => {
        const stored = JSON.stringify([{ description: 'X', quantity: 2, unitPriceMinor: 50, totalMinor: 100 }]);
        expect(parseInvoiceLines(stored)).toEqual([{ description: 'X', quantity: 2, unitPriceMinor: 50, totalMinor: 100 }]);
        expect(parseInvoiceLines(null)).toBeNull();
        expect(parseInvoiceLines('')).toBeNull();
        expect(parseInvoiceLines('{bad')).toBeNull();
        expect(parseInvoiceLines('[]')).toBeNull();
    });

    it('renders lines for the invoice e-mail and the manual-invoice intro', () => {
        const text = formatInvoiceLines([{ description: 'Consulting day', quantity: 2, unitPriceMinor: 45000, totalMinor: 90000 }], 'GBP');
        expect(text).toBe('Consulting day — 2 × £450.00 = £900.00');
        expect(formatInvoiceLines(null, 'GBP')).toBe('');
        const mail = renderKind('invoice_issued', { ...sampleVars({ businessName: 'Acme', remittanceText: '', currencyCode: 'GBP' }, 'https://shop.test'), invoiceIntro: 'We have raised the invoice below on your credit account.', lineItems: text });
        expect(mail.text).toContain('We have raised the invoice below on your credit account.');
        expect(mail.text).toContain('Consulting day — 2 × £450.00 = £900.00');
        expect(mail.text).not.toMatch(/\n{3,}/);
    });
});

describe('exposure maths with invoices raised by hand', () => {
    const base = {
        accountId: 1, status: 'active' as const, currencyCode: 'GBP', creditLimitMinor: 100_000, tempLimitMinor: null, tempLimitExpiresAt: null,
        termsDays: 30, graceDays: 0, requirePurchaseOrder: false, creditBalanceMinor: 0,
    };
    const future = new Date(Date.now() + 10 * 86_400_000);
    const past = new Date(Date.now() - 10 * 86_400_000);

    it('an open manual invoice counts towards exposure exactly like an order invoice', () => {
        const order = { amountMinor: 30_000, paidMinor: 0, lateFeeMinor: 0, status: 'open', dueAt: future };
        const manual = { amountMinor: 50_000, paidMinor: 10_000, lateFeeMinor: 0, status: 'part_paid', dueAt: future };
        const a = computeAvailability({ ...base, invoices: [order, manual] });
        expect(a.exposureMinor).toBe(70_000);
        expect(a.availableMinor).toBe(30_000);
        // Paid, void and written-off manual invoices do not count.
        const b = computeAvailability({ ...base, invoices: [order, { ...manual, status: 'paid' }, { ...manual, status: 'void' }, { ...manual, status: 'written_off' }] });
        expect(b.exposureMinor).toBe(30_000);
        // Held funds raise availability; the result never goes below zero.
        const c = computeAvailability({ ...base, creditBalanceMinor: 5_000, invoices: [order, manual] });
        expect(c.availableMinor).toBe(35_000);
        const d = computeAvailability({ ...base, invoices: [{ ...order, amountMinor: 150_000 }] });
        expect(d.availableMinor).toBe(0);
    });

    it('decides the same way for a manual invoice and says which refusals an admin may override', () => {
        const a = computeAvailability({ ...base, invoices: [{ amountMinor: 90_000, paidMinor: 0, lateFeeMinor: 0, status: 'open', dueAt: future }] });
        expect(decideCredit(a, 10_000, { requirePo: false, poProvided: false }).ok).toBe(true);
        const over = decideCredit(a, 10_001, { requirePo: false, poProvided: false });
        expect(over).toMatchObject({ ok: false, reason: 'over_limit' });
        const overdue = computeAvailability({ ...base, invoices: [{ amountMinor: 1_000, paidMinor: 0, lateFeeMinor: 0, status: 'overdue', dueAt: past }] });
        expect(decideCredit(overdue, 1, { requirePo: false, poProvided: false }).reason).toBe('overdue_hold');
        expect(decideCredit(a, 1, { requirePo: true, poProvided: false }).reason).toBe('po_required');
        const suspended = computeAvailability({ ...base, status: 'suspended', invoices: [] });
        expect(decideCredit(suspended, 1, { requirePo: false, poProvided: false }).reason).toBe('suspended');
        expect([...OVERRIDABLE_CREDIT_REASONS].sort()).toEqual(['over_limit', 'overdue_hold', 'po_required']);
        expect(OVERRIDABLE_CREDIT_REASONS as readonly string[]).not.toContain('suspended');
        expect(OVERRIDABLE_CREDIT_REASONS as readonly string[]).not.toContain('not_active');
    });
});

describe('rate limits (apply, invite, token lookup)', () => {
    it('allows up to the limit in a window, then refuses with Retry-After, then resets', () => {
        let t = 1_000_000;
        const rl = new RateLimiter(() => t);
        for (let i = 0; i < 5; i++) expect(rl.hit(RATE_LIMITS.applyPerCustomer, 7).ok).toBe(true);
        const r = rl.hit(RATE_LIMITS.applyPerCustomer, 7);
        expect(r.ok).toBe(false);
        expect((r as any).retryAfterSeconds).toBe(3600);
        // Another customer has their own window.
        expect(rl.hit(RATE_LIMITS.applyPerCustomer, 8).ok).toBe(true);
        t += 3_600_000;
        expect(rl.hit(RATE_LIMITS.applyPerCustomer, 7).ok).toBe(true);
    });

    it('hitAll needs every rule to pass (hourly and daily invite caps per account)', () => {
        let t = 0;
        const rl = new RateLimiter(() => t);
        const both = () => rl.hitAll([[RATE_LIMITS.memberInviteHour, 3], [RATE_LIMITS.memberInviteDay, 3]]).ok;
        let sent = 0;
        for (let hour = 0; hour < 6; hour++) {
            for (let i = 0; i < 10; i++) if (both()) sent++;
            t += 3_600_000;
        }
        // 5 an hour, but never more than 20 in the day.
        expect(sent).toBe(20);
    });

    it('token lookups: 30 a minute per IP', () => {
        const rl = new RateLimiter(() => 0);
        let ok = 0;
        for (let i = 0; i < 40; i++) if (rl.hit(RATE_LIMITS.tokenLookupPerIp, '203.0.113.9').ok) ok++;
        expect(ok).toBe(30);
        expect(rl.hit(RATE_LIMITS.tokenLookupPerIp, '198.51.100.1').ok).toBe(true);
    });
});

describe('weekly report is premium (0.5.0)', () => {
    function svcWithTick() {
        const tick = vi.fn(async () => true);
        const svc = Object.create(BusinessCreditService.prototype) as BusinessCreditService;
        (svc as any).weeklyDigest = () => ({ tick });
        return { svc, tick };
    }

    it('the scheduler never sends without a licence or evaluation, and sends again once premium is back', async () => {
        const { svc, tick } = svcWithTick();
        configureBusinessCredit({ hasPremiumAccess: () => false });
        expect(await svc.gatedDigestTick(new Date())).toBe(false);
        expect(tick).not.toHaveBeenCalled();
        configureBusinessCredit({ hasPremiumAccess: () => true });
        expect(await svc.gatedDigestTick(new Date())).toBe(true);
        expect(tick).toHaveBeenCalledTimes(1);
        configureBusinessCredit({ hasPremiumAccess: () => false });
    });
});
