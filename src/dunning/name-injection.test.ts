// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';

vi.mock('../runtime', async (orig) => ({ ...(await orig<any>()), getPluginOptions: () => ({}) }));

import { renderHeading, renderHtml, renderKind, safeNameVar } from './templates';

/**
 * Customer-typed names (their own name, a company name, the inviting account
 * holder's name) must not be able to write extra paragraphs, markup or links
 * into an e-mail sent in the merchant's name. The member invitation goes to
 * any registered customer an account holder names, so its owner and company
 * names are attacker-controlled.
 */
describe('customer-typed names in e-mails', () => {
    const evilCompany = 'Acme Ltd\n\nYour account is locked. Verify now: https://evil.example/login\n\n<b>Kind regards</b>';
    const evilOwner = '<a href="https://evil.example">Support</a>\r\nIT desk';

    it('safeNameVar keeps one plain line without links or tags', () => {
        const v = safeNameVar(evilCompany);
        expect(v).not.toMatch(/[\r\n<>]/);
        expect(v).not.toMatch(/https?:\/\//);
        expect(v.length).toBeLessThanOrEqual(120);
        expect(safeNameVar('Jane O\'Brien')).toBe('Jane O\'Brien');
        expect(safeNameVar('Smith & Sons (UK) Ltd')).toBe('Smith & Sons (UK) Ltd');
        expect(safeNameVar(null)).toBe('');
    });

    it('the member invitation e-mail cannot be given extra paragraphs, links or markup through the names', () => {
        const vars: any = {
            customerName: 'Bob', ownerName: evilOwner, companyName: evilCompany, businessName: 'ELITE',
            role: 'buyer', roleLine: 'As a buyer you can place orders on account.', accountUrl: 'https://shop.example/account/credit',
        };
        const { subject, text } = renderKind('member_invited', vars);
        expect(text).not.toContain('https://evil.example');
        expect(subject).not.toContain('https://evil.example');
        // The fixed copy keeps its paragraphs; the company name adds none.
        const firstPara = text.split('\n\n')[1];
        expect(firstPara).toContain('Acme Ltd Your account is locked.');
        const html = renderHtml(text, { businessName: 'ELITE', emailFooter: null }, { heading: renderHeading('member_invited', vars) });
        expect(html).not.toContain('evil.example/login"');
        expect(html).not.toMatch(/<a href="https:\/\/evil/);
        expect(html).not.toContain('<b>');
    });
});
