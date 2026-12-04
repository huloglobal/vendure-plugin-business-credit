// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { afterEach, describe, expect, it } from 'vitest';

import { bodyBlocks, emailBranding, renderLayout, safeAccent, safeHttpUrl } from './dunning/email-layout';
import { DEFAULT_TEMPLATES, HEADINGS, MERCHANT_KINDS, renderHeading, renderHtml, renderKind, sampleVars } from './dunning/templates';
import { EMAIL_KINDS } from './dunning/types';
import { configureBusinessCredit } from './runtime';

const cfg = { businessName: 'Acme Trade', emailFooter: 'Acme Trade Ltd, 1 High Street, Leeds', replyTo: 'accounts@acme.example', remittanceText: 'Pay by bank transfer to 12-34-56 12345678.' };

function withEmailOptions(email: any) {
    configureBusinessCredit({ getOptions: () => ({ publicBaseUrl: 'http://localhost:3000', email }) });
}

afterEach(() => configureBusinessCredit({ getOptions: () => ({ publicBaseUrl: 'http://localhost:3000' }) }));

describe('e-mail layout', () => {
    it('accepts only hex accents and http(s) logo URLs', () => {
        expect(safeAccent('#ABCDEF')).toBe('#abcdef');
        expect(safeAccent('#abc')).toBe('#abc');
        expect(safeAccent('red;background:url(x)')).toBe('#155dfc');
        expect(safeAccent(undefined)).toBe('#155dfc');
        expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
        expect(safeHttpUrl('https://cdn.example/logo.png')).toBe('https://cdn.example/logo.png');
    });

    it('uses the plugin email options for accent, logo and support address', () => {
        withEmailOptions({ accentColor: '#0a7d3b', logoUrl: 'https://cdn.example/logo.png', logoWidth: 180, supportEmail: 'help@acme.example' });
        const b = emailBranding(cfg);
        expect(b).toMatchObject({ accentColor: '#0a7d3b', logoUrl: 'https://cdn.example/logo.png', logoWidth: 180, supportEmail: 'help@acme.example' });
        const html = renderHtml('Hi Alex,\n\nBody.\n\nKind regards,\nAcme Trade', cfg, { heading: 'Hello', ctaUrl: 'https://shop.example/pay', ctaLabel: 'Pay' });
        expect(html).toContain('src="https://cdn.example/logo.png"');
        expect(html).toContain('width="180"');
        expect(html).toContain('border-bottom:3px solid #0a7d3b');
        expect(html).toContain('background-color:#0a7d3b');
        expect(html).toContain('mailto:help@acme.example');
    });

    it('falls back to the business name and the reply-to address', () => {
        const b = emailBranding(cfg);
        expect(b.logoUrl).toBeNull();
        expect(b.accentColor).toBe('#155dfc');
        expect(b.supportEmail).toBe('accounts@acme.example');
        const html = renderHtml('Hi,\n\nBody.', cfg, {});
        expect(html).toContain('>Acme Trade</span>');
    });

    it('matches the shared design: card, header bar, heading, footer strip, inline styles only', () => {
        const html = renderHtml('Hi Alex,\n\nBody.\n\nKind regards,\nAcme Trade', cfg, { heading: 'Invoice INV-1', ctaUrl: 'https://shop.example/x' });
        expect(html).toContain('background-color:#f3f4f6');
        expect(html).toMatch(/max-width:600px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:10px/);
        expect(html).toMatch(/font-size:22px;line-height:28px;font-weight:bold;color:#111827/);
        expect(html).toMatch(/font-size:11px;line-height:17px;color:#6b7280;">Acme Trade Ltd, 1 High Street, Leeds/);
        expect(html).not.toMatch(/<style/i);
        expect(html).not.toMatch(/class=/);
        // The sign-off follows the button.
        expect(html.indexOf('href="https://shop.example/x"')).toBeLessThan(html.indexOf('Kind regards,'));
    });

    it('escapes every interpolated value', () => {
        const evil = { businessName: '<img src=x onerror=alert(1)>', emailFooter: '<script>x</script>', replyTo: null, remittanceText: null };
        const html = renderHtml('Hi <b>Bob</b>,\n\nCompany: "Evil" <Ltd>', evil, { heading: '<h1>x</h1>', ctaUrl: 'https://a.example/?a=1&b="2"', ctaLabel: '<i>Go</i>' });
        expect(html).not.toContain('<img src=x');
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<b>Bob</b>');
        expect(html).not.toContain('<i>Go</i>');
        expect(html).toContain('&lt;h1&gt;x&lt;/h1&gt;');
        expect(html).toContain('href="https://a.example/?a=1&amp;b=&quot;2&quot;"');
    });

    it('turns label rows into an info box, Reason into a warning box and the remittance text into "How to pay"', () => {
        const html = bodyBlocks('Invoice number: INV-000123\nAmount: £1,234.56\n\nReason: Invoice INV-1 is 45 days overdue\n\nPay by bank transfer to 12-34-56 12345678.', '#155dfc', { remittanceText: cfg.remittanceText });
        expect(html).toContain('background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:8px');
        expect(html).toMatch(/font-family:Consolas, Menlo, monospace;[^"]*">INV-000123/);
        expect(html).toContain('background-color:#fffbeb;border:1px solid #fde68a');
        expect(html).toContain('>How to pay</div>');
        // URLs are not mistaken for label rows.
        expect(bodyBlocks('View it here:\nhttps://shop.example/x', '#155dfc')).not.toContain('#f9fafb');
    });

    it('renders a heading for every kind and the compact layout for merchant notices', () => {
        const vars = sampleVars({ businessName: 'Acme', remittanceText: '', currencyCode: 'GBP' } as any, 'https://shop.example');
        for (const kind of EMAIL_KINDS) {
            expect(HEADINGS[kind]).toBeTruthy();
            expect(renderHeading(kind, vars)).not.toMatch(/\{\{/);
            const { text } = renderKind(kind, vars);
            const html = renderHtml(text, cfg, { heading: renderHeading(kind, vars), compact: MERCHANT_KINDS.has(kind) });
            expect(html).toContain(renderHeading(kind, vars).replace(/&/g, '&amp;'));
            if (MERCHANT_KINDS.has(kind)) {
                expect(html).toContain('font-size:18px');
                expect(html).not.toContain('mailto:');
            }
        }
        expect(Object.keys(HEADINGS).sort()).toEqual(Object.keys(DEFAULT_TEMPLATES).sort());
    });

    it('layout without footer text shows the business name in the footer strip', () => {
        const html = renderLayout({ branding: { businessName: 'Acme', accentColor: '#155dfc', logoUrl: null, logoWidth: 140, supportEmail: null, footer: null }, contentHtml: '<p>x</p>' });
        expect(html).toMatch(/color:#6b7280;">Acme<\/td>/);
    });
});
