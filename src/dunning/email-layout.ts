// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * The e-mail layout every Business Credit message is sent in: a 600px white
 * card on a light grey background, the merchant's logo (or business name)
 * over a 3px accent bar, a heading, the rendered body, an optional button,
 * the sign-off and a footer strip with the channel's e-mail footer.
 *
 * Mail-client safe: table layout, inline styles only (no <style> block, which
 * some senders strip), explicit image widths, every interpolated value
 * escaped. The plain-text body stays the source of truth (it is also sent as
 * the text/plain alternative); this file only decides how it looks in HTML.
 */

import { getPluginOptions } from '../runtime';

export const DEFAULT_ACCENT = '#155dfc';
const FONT = 'Arial, Helvetica, sans-serif';
const MONO = 'Consolas, Menlo, monospace';

/** Optional `email` plugin option: how the customer e-mails look. */
export interface BusinessCreditEmailOptions {
    /** Accent colour for the header bar, buttons and links (`#rgb` or `#rrggbb`). Default `#155dfc`. */
    accentColor?: string;
    /** Absolute http(s) URL of the logo shown at the top. Without it the business name is shown as text. */
    logoUrl?: string;
    /** Logo width in pixels (40–300). Default 140. */
    logoWidth?: number;
    /** Support address shown under the sign-off of customer e-mails. Default: the channel's reply-to address. */
    supportEmail?: string;
}

export interface EmailBranding {
    businessName: string;
    accentColor: string;
    logoUrl: string | null;
    logoWidth: number;
    supportEmail: string | null;
    footer: string | null;
}

export function escapeHtml(s: unknown): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** A safe CSS colour: `#rgb` / `#rrggbb` only, anything else falls back to the default. */
export function safeAccent(value: unknown): string {
    const v = String(value ?? '').trim();
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(v) ? v.toLowerCase() : DEFAULT_ACCENT;
}

/** An absolute http(s) URL, or null. */
export function safeHttpUrl(value: unknown): string | null {
    const v = String(value ?? '').trim();
    if (!v) return null;
    try {
        const u = new URL(v);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    } catch {
        return null;
    }
}

function safeEmail(value: unknown): string | null {
    const v = String(value ?? '').trim();
    return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v) ? v : null;
}

/** Branding for one channel: plugin `email` options + the channel's business name, reply-to and footer. */
export function emailBranding(cfg: { businessName?: string | null; emailFooter?: string | null; replyTo?: string | null } | null | undefined): EmailBranding {
    let opts: BusinessCreditEmailOptions = {};
    try { opts = getPluginOptions().email || {}; } catch { /* defaults */ }
    const width = Math.round(Number(opts.logoWidth));
    return {
        businessName: String(cfg?.businessName || '').trim(),
        accentColor: safeAccent(opts.accentColor),
        logoUrl: safeHttpUrl(opts.logoUrl),
        logoWidth: Number.isFinite(width) && width >= 40 && width <= 300 ? width : 140,
        supportEmail: safeEmail(opts.supportEmail) || safeEmail(cfg?.replyTo),
        footer: cfg?.emailFooter ? String(cfg.emailFooter).trim() || null : null,
    };
}

// ── Building blocks ───────────────────────────────────────────────────

const P = `margin:0 0 14px 0;font-family:${FONT};font-size:14px;line-height:22px;color:#374151;`;

/** Bare URLs in already-escaped text become accent-coloured links. */
function linkify(escaped: string, accent: string): string {
    return escaped.replace(/(https?:\/\/[^\s<]+)/g, m =>
        `<a href="${m}" style="color:${accent};text-decoration:underline;word-break:break-all;">${m}</a>`);
}

function para(text: string, accent: string): string {
    return `<p style="${P}">${linkify(escapeHtml(text), accent).replace(/\n/g, '<br>')}</p>`;
}

/** Grey info box. `title` is a 12px uppercase label; `inner` is trusted HTML. */
export function infoBox(inner: string, title?: string | null): string {
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:0 0 16px 0;">
<tr><td style="padding:14px 16px;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-family:${FONT};">
${title ? `<div style="font-size:12px;line-height:16px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:bold;padding-bottom:6px;">${escapeHtml(title)}</div>` : ''}${inner}
</td></tr></table>`;
}

/** Amber warning box; `inner` is trusted HTML. */
export function warningBox(inner: string): string {
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:0 0 16px 0;">
<tr><td style="padding:14px 16px;background-color:#fffbeb;border:1px solid #fde68a;border-radius:8px;font-family:${FONT};font-size:14px;line-height:22px;color:#78350f;">${inner}</td></tr></table>`;
}

/** Label/value rows (the "Invoice number: INV-1" lines of a body). */
function rowsTable(rows: Array<[string, string]>, accent: string): string {
    const tr = rows.map(([label, value]) => {
        const v = value.trim();
        const code = /^[A-Z]{1,6}-?\d[\w-]*$/i.test(v);
        return `<tr><td valign="top" style="padding:3px 12px 3px 0;font-family:${FONT};font-size:14px;line-height:20px;color:#6b7280;">${escapeHtml(label)}</td>`
            + `<td valign="top" align="right" style="padding:3px 0;font-family:${code ? MONO : FONT};font-size:14px;line-height:20px;color:#111827;font-weight:bold;">${linkify(escapeHtml(value), accent)}</td></tr>`;
    }).join('');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${tr}</table>`;
}

/** Primary (filled) or secondary (outline) button. */
export function button(url: string, label: string, accent: string, variant: 'primary' | 'secondary' = 'primary'): string {
    const href = escapeHtml(url);
    const text = escapeHtml(label);
    const cell = variant === 'primary'
        ? `background-color:${accent};border:1px solid ${accent};`
        : `background-color:#ffffff;border:1px solid ${accent};`;
    const color = variant === 'primary' ? '#ffffff' : accent;
    return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:6px 0 20px 0;">
<tr><td align="center" style="${cell}border-radius:8px;">
<a href="${href}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:bold;color:${color};text-decoration:none;border-radius:8px;">${text}</a>
</td></tr></table>`;
}

const ROW_RE = /^([^:\n]{1,48}):[ \t]+(\S.*)$/;

/**
 * Plain-text body → HTML blocks. Paragraphs made only of `Label: value`
 * lines become an info box of rows, `Reason: …` a warning box, the
 * channel's remittance text a "How to pay" box; everything else stays a
 * paragraph with clickable links.
 */
export function bodyBlocks(text: string, accent: string, opts: { remittanceText?: string | null } = {}): string {
    const remit = String(opts.remittanceText || '').trim();
    const paragraphs = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
    return paragraphs.map(p => {
        if (remit && p === remit) return infoBox(`<div style="font-size:14px;line-height:22px;color:#111827;">${linkify(escapeHtml(p), accent).replace(/\n/g, '<br>')}</div>`, 'How to pay');
        const lines = p.split('\n').map(l => l.trim()).filter(Boolean);
        const rows = lines.map(l => ROW_RE.exec(l));
        if (rows.every(Boolean)) {
            const pairs = rows.map(m => [m![1].trim(), m![2].trim()] as [string, string]);
            if (pairs.length === 1 && /^reason$/i.test(pairs[0][0])) {
                return warningBox(`<strong style="color:#92400e;">${escapeHtml(pairs[0][0])}:</strong> ${escapeHtml(pairs[0][1])}`);
            }
            return infoBox(rowsTable(pairs, accent));
        }
        return para(p, accent);
    }).join('\n');
}

export interface LayoutInput {
    branding: EmailBranding;
    heading?: string | null;
    /** Hidden preview line shown by mail clients next to the subject. */
    preheader?: string | null;
    /** Trusted HTML for the body (built from escaped pieces). */
    contentHtml: string;
    cta?: { url: string; label: string } | null;
    /** Trusted HTML placed after the button (e.g. the statement table). */
    afterHtml?: string | null;
    /** Merchant notices: tighter spacing, smaller heading, no support line. */
    compact?: boolean;
    /** Show the support e-mail line under the body (customer e-mails). */
    showSupport?: boolean;
}

/** The full HTML document. */
export function renderLayout(input: LayoutInput): string {
    const b = input.branding;
    const accent = b.accentColor;
    const pad = input.compact ? '20px 24px' : '28px 28px';
    const name = b.businessName || '';
    const header = b.logoUrl
        ? `<img src="${escapeHtml(b.logoUrl)}" alt="${escapeHtml(name)}" width="${b.logoWidth}" style="display:block;border:0;outline:none;text-decoration:none;width:${b.logoWidth}px;max-width:100%;height:auto;">`
        : `<span style="font-family:${FONT};font-size:${input.compact ? 16 : 18}px;line-height:24px;font-weight:bold;color:#111827;">${escapeHtml(name || 'Credit account')}</span>`;
    const heading = input.heading
        ? `<h1 style="margin:0 0 14px 0;font-family:${FONT};font-size:${input.compact ? 18 : 22}px;line-height:${input.compact ? 24 : 28}px;font-weight:bold;color:#111827;">${escapeHtml(input.heading)}</h1>`
        : '';
    const cta = input.cta?.url ? button(input.cta.url, input.cta.label, accent) : '';
    const support = input.showSupport && !input.compact && b.supportEmail
        ? `<p style="${P}margin-top:-8px;">Questions? E-mail <a href="mailto:${escapeHtml(b.supportEmail)}" style="color:${accent};text-decoration:underline;">${escapeHtml(b.supportEmail)}</a></p>`
        : '';
    const footerText = b.footer ? escapeHtml(b.footer).replace(/\n/g, '<br>') : '';
    const footer = footerText || name
        ? `<tr><td style="padding:14px ${input.compact ? 24 : 28}px;background-color:#f9fafb;border-top:1px solid #e5e7eb;border-radius:0 0 10px 10px;font-family:${FONT};font-size:11px;line-height:17px;color:#6b7280;">${footerText || escapeHtml(name)}</td></tr>`
        : '';
    const pre = input.preheader
        ? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#f3f4f6;">${escapeHtml(input.preheader)}</div>`
        : '';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(input.heading || name)}</title></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;">
${pre}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f3f4f6;border-collapse:collapse;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:10px;border-collapse:separate;">
<tr><td style="padding:${input.compact ? '16px 24px' : '22px 28px'};border-bottom:3px solid ${accent};">${header}</td></tr>
<tr><td style="padding:${pad};font-family:${FONT};font-size:14px;line-height:22px;color:#374151;">
${heading}
${input.contentHtml}
${cta}
${input.afterHtml || ''}
${support}
</td></tr>
${footer}
</table>
</td></tr></table>
</body></html>`;
}
