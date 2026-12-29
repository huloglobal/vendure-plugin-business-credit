// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { StatementsService } from '../settlements/statements.service';
import { renderKind } from './templates';

describe('e-mails for an account with no fixed limit (0.9.0)', () => {
    const noLimit = { customerName: 'Dave', businessName: 'Shop', creditLimit: 'No fixed limit', availableCredit: 'No fixed limit', limitSuffix: '', termsDays: '30' };
    const capped = { customerName: 'Dave', businessName: 'Shop', creditLimit: '£500.00', availableCredit: '£380.00', limitSuffix: ' (limit £500.00)', termsDays: '30' };

    it('the approval says "No fixed limit" with the agreed terms instead of £0.00', () => {
        const { text } = renderKind('application_approved', noLimit as any);
        expect(text).toMatch(/Credit limit: No fixed limit/);
        expect(text).toMatch(/Payment terms: 30 days/);
        expect(text).not.toMatch(/£0\.00/);
    });
    it('invoice, payment and statement e-mails show "No fixed limit" without a "(limit …)" tail', () => {
        for (const kind of ['invoice_issued', 'settlement_received', 'statement'] as const) {
            const { text } = renderKind(kind, noLimit as any);
            expect(text).toMatch(/Available credit( now)?: No fixed limit\n/);
            expect(text).not.toMatch(/\(limit/);
        }
    });
    it('capped accounts read as before', () => {
        expect(renderKind('invoice_issued', capped as any).text).toMatch(/Available credit now: £380\.00 \(limit £500\.00\)/);
        expect(renderKind('settlement_received', capped as any).text).toMatch(/Available credit: £380\.00 \(limit £500\.00\)/);
        expect(renderKind('statement', capped as any).text).toMatch(/Available credit: £380\.00 \(limit £500\.00\)/);
    });
});

describe('statement page for a £0.00 limit (0.9.0)', () => {
    const st = (account: Record<string, unknown>): any => ({
        account: { id: 6, companyName: 'Flight Data Consulting', customerName: 'Dave', customerEmail: 'd@example.com', termsDays: 30, status: 'active', ...account },
        from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z', openingBalanceMinor: 0, lines: [], closingBalanceMinor: 0,
        totals: { debitMinor: 0, creditMinor: 0 }, aging: { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, totalMinor: 0 },
        openInvoices: [], currencyCode: 'GBP', generatedAt: '2026-12-29T00:00:00.000Z',
    });
    const html = (account: Record<string, unknown>, zeroLimitNoLimit: boolean) =>
        new StatementsService({} as any).renderStatementHtml(st(account), { businessName: 'Shop', zeroLimitNoLimit });

    it('says "no fixed limit" only where the channel says so', () => {
        expect(html({ creditLimitMinor: 0 }, true)).toContain('credit limit no fixed limit');
        expect(html({ creditLimitMinor: 0 }, false)).toContain('credit limit £0.00');
        expect(html({ creditLimitMinor: 50000 }, true)).toContain('credit limit £500.00');
    });
    it('a live temporary limit caps the account, so it is not "no fixed limit"', () => {
        const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
        const gone = new Date(Date.now() - 86_400_000).toISOString();
        expect(html({ creditLimitMinor: 0, tempLimitMinor: 20000, tempLimitExpiresAt: soon }, true)).toContain('credit limit £0.00');
        expect(html({ creditLimitMinor: 0, tempLimitMinor: 20000, tempLimitExpiresAt: gone }, true)).toContain('credit limit no fixed limit');
    });
});
