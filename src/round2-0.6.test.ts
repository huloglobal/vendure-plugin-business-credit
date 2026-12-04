// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { RATE_LIMITS, RateLimiter } from './rate-limit';
import { csvEscape } from './settlements/settlements.service';
import { storefrontReturnUrl } from './settlements/shop-settlements.controller';
import { StatementsService } from './settlements/statements.service';
import { SettlementsError } from './settlements/types';

describe('CSV exports cannot smuggle spreadsheet formulas (0.6.0)', () => {
    it('prefixes text that starts with = + - @ tab or CR', () => {
        expect(csvEscape('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
        expect(csvEscape('+44 113')).toBe("'+44 113");
        expect(csvEscape('-cmd')).toBe("'-cmd");
        expect(csvEscape('@SUM(A1)')).toBe("'@SUM(A1)");
        expect(csvEscape('\tx')).toBe("'\tx");
    });

    it('leaves numbers (including negative amounts) and ordinary text alone', () => {
        expect(csvEscape(-1500)).toBe('-1500');
        expect(csvEscape(0)).toBe('0');
        expect(csvEscape('Acme Ltd')).toBe('Acme Ltd');
        expect(csvEscape('a,b')).toBe('"a,b"');
        expect(csvEscape(null)).toBe('');
    });
});

describe('storefront pay-link return URLs (0.6.0)', () => {
    it('defaults when empty, accepts http(s), refuses anything else', () => {
        expect(storefrontReturnUrl('', 'https://shop.example/account/credit')).toBe('https://shop.example/account/credit');
        expect(storefrontReturnUrl(undefined, 'https://d')).toBe('https://d');
        expect(storefrontReturnUrl('https://shop.example/ok', 'x')).toBe('https://shop.example/ok');
        expect(() => storefrontReturnUrl('javascript:alert(1)', 'x')).toThrow(SettlementsError);
        expect(() => storefrontReturnUrl('/relative', 'x')).toThrow(/absolute http/);
    });
});

describe('storefront pay-link and plan-request limits (0.6.0)', () => {
    it('20 pay links / top-ups per 10 minutes per customer', () => {
        let t = 0;
        const rl = new RateLimiter(() => t);
        for (let i = 0; i < 20; i++) expect(rl.hit(RATE_LIMITS.payLinkPerCustomer, 7).ok).toBe(true);
        const r = rl.hit(RATE_LIMITS.payLinkPerCustomer, 7);
        expect(r.ok).toBe(false);
        expect(rl.hit(RATE_LIMITS.payLinkPerCustomer, 8).ok).toBe(true);
        t += 600_001;
        expect(rl.hit(RATE_LIMITS.payLinkPerCustomer, 7).ok).toBe(true);
    });

    it('5 payment-plan requests an hour per account', () => {
        const rl = new RateLimiter(() => 0);
        for (let i = 0; i < 5; i++) expect(rl.hit(RATE_LIMITS.planRequestPerAccount, 3).ok).toBe(true);
        expect(rl.hit(RATE_LIMITS.planRequestPerAccount, 3).ok).toBe(false);
    });
});

describe('statement e-mail block (0.6.0)', () => {
    const st: any = {
        account: { id: 1, companyName: 'Acme <Ltd>', customerName: 'A', customerEmail: 'a@example.com', termsDays: 30, creditLimitMinor: 100000, status: 'active' },
        from: '2026-10-01T00:00:00.000Z', to: '2026-10-31T23:59:59.999Z',
        openingBalanceMinor: 1000,
        lines: [{ date: '2026-10-03T10:00:00.000Z', description: 'Invoice <b>INV-1</b>', reference: 'INV-1', debitMinor: 5000, creditMinor: 0, balanceMinor: 6000 }],
        closingBalanceMinor: 6000,
        totals: { debitMinor: 5000, creditMinor: 0 },
        aging: { current: 5000, d1_30: 1000, d31_60: 0, d61_90: 0, d90plus: 0, totalMinor: 6000 },
        openInvoices: [{ invoiceNumber: 'INV-1', dueAt: '2026-11-02T00:00:00.000Z', balanceMinor: 5000, daysOverdue: 3, status: 'overdue' }],
        currencyCode: 'GBP', generatedAt: '2026-11-01T00:00:00.000Z',
    };

    it('is inline-styled (no classes or <style>), escaped, and shows activity, open invoices and aging', () => {
        const html = new StatementsService({} as any).renderStatementEmailHtml(st, '#0a7d3b');
        expect(html).not.toMatch(/class=|<style/i);
        expect(html).toContain('Invoice &lt;b&gt;INV-1&lt;/b&gt;');
        expect(html).toContain('Account activity');
        expect(html).toContain('3 days overdue');
        expect(html).toContain('£60.00');
        expect(html).toContain('color:#0a7d3b');
    });
});
