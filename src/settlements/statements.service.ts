// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Logger, TransactionalConnection } from '@vendure/core';

import { effectiveLimit, isNoLimit } from '../accounts/credit-math';
import { formatMinor } from '../money';
import { T, ensureBusinessCreditSchema } from '../schema';
import { agingBuckets, statementLines } from './aging';
import { SettlementsService, toIso } from './settlements.service';
import { SettlementsError, Statement, StatementAccount, StatementBranding } from './types';

const loggerCtx = 'BusinessCredit:Statements';

/** `{from, to}` covering a calendar month in UTC (`to` = last millisecond of the month). */
export function monthlyPeriod(year: number, month: number): { from: Date; to: Date } {
    const y = Math.floor(Number(year));
    const m = Math.floor(Number(month));
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) throw new SettlementsError('invalid_period', 'year/month out of range', 400);
    const from = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const to = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - 1);
    return { from, to };
}

/** The calendar month before `now` (the statement the dunning cron emails). */
export function previousMonthPeriod(now: Date = new Date()): { from: Date; to: Date; year: number; month: number } {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth(); // 0-based → previous month is m (1-based m-1+1)
    const year = m === 0 ? y - 1 : y;
    const month = m === 0 ? 12 : m;
    return { ...monthlyPeriod(year, month), year, month };
}

/** Longest statement period served in one request (about 13 months). */
export const MAX_STATEMENT_DAYS = 400;

/**
 * Resolve a requested period exactly as `statement()` will and, when it
 * spans more than `maxDays`, pull `to` back to `from + maxDays`. The
 * returned `to` is what the statement then reports, so a caller asking for
 * five years of history gets the first 400 days and can page on from there.
 */
export function clampStatementPeriod(
    period: { from?: Date | string | null; to?: Date | string | null }, now: Date = new Date(), maxDays = MAX_STATEMENT_DAYS,
): { from?: Date | string | null; to?: Date | string | null; clamped: boolean } {
    const prev = previousMonthPeriod(now);
    const from = parsePeriodDate(period.from, false) ?? prev.from;
    const to = parsePeriodDate(period.to, true) ?? (period.from ? now : prev.to);
    const limit = from.getTime() + maxDays * 86_400_000;
    if (to.getTime() <= limit) return { from: period.from, to: period.to, clamped: false };
    return { from, to: new Date(limit), clamped: true };
}

/** Accepts `YYYY-MM-DD`, ISO datetime or Date. `endOfDay` pads a bare date to 23:59:59.999. */
export function parsePeriodDate(value: unknown, endOfDay: boolean): Date | null {
    if (value === undefined || value === null || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    const s = String(value).trim();
    const bare = /^\d{4}-\d{2}-\d{2}$/.test(s);
    const d = new Date(bare ? `${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : s);
    return Number.isNaN(d.getTime()) ? null : d;
}

function esc(s: unknown): string {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function dateOnly(iso: string): string {
    return iso ? iso.slice(0, 10) : '';
}

/**
 * Account statements: opening balance, the period's ledger lines with a
 * running balance, closing balance, aging of what is still open. Rendered
 * to HTML for the admin preview / customer page and to text for emails
 * (Module C sends them).
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class StatementsService implements OnModuleInit {
    constructor(private connection: TransactionalConnection, private settlements: SettlementsService) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e?.message || e}`, loggerCtx);
        }
    }

    private async loadAccount(accountId: number): Promise<StatementAccount> {
        const [r] = await this.db.query(
            `SELECT a.id, a.channelId, a.customerId, a.accountRef, a.companyName, a.billingEmail, a.status, a.creditLimitMinor, a.tempLimitMinor, a.tempLimitExpiresAt,
                    a.termsDays, a.currencyCode,
                    c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\`
             FROM ${T.account} a LEFT JOIN customer c ON c.id = a.customerId WHERE a.id = ?`, [accountId],
        );
        if (!r) throw new SettlementsError('account_not_found', `Account ${accountId} not found`, 404);
        const name = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
        return {
            id: Number(r.id), channelId: Number(r.channelId), customerId: Number(r.customerId),
            accountRef: r.accountRef ?? null, companyName: r.companyName ?? null,
            customerName: name || null, customerEmail: r.emailAddress ?? null, billingEmail: r.billingEmail ?? null,
            status: String(r.status), creditLimitMinor: Number(r.creditLimitMinor) || 0,
            tempLimitMinor: r.tempLimitMinor == null ? null : Number(r.tempLimitMinor), tempLimitExpiresAt: r.tempLimitExpiresAt ?? null,
            termsDays: Number(r.termsDays) || 0,
            currencyCode: String(r.currencyCode || 'GBP'),
        };
    }

    /** Statement for `[from, to]` (inclusive). Defaults: previous calendar month. */
    async statement(accountId: number, period: { from?: Date | string | null; to?: Date | string | null } = {}, now: Date = new Date()): Promise<Statement> {
        const prev = previousMonthPeriod(now);
        const from = parsePeriodDate(period.from, false) ?? prev.from;
        const to = parsePeriodDate(period.to, true) ?? (period.from ? now : prev.to);
        if (to.getTime() < from.getTime()) throw new SettlementsError('invalid_period', '`to` is before `from`', 400);
        const account = await this.loadAccount(accountId);
        const openingBalanceMinor = await this.settlements.ledgerBalanceBefore(accountId, from);
        const rows = await this.settlements.ledgerBetween(accountId, from, to);
        const { lines, closingBalanceMinor, debitMinor, creditMinor } = statementLines(openingBalanceMinor, rows);
        const openInvoices = await this.settlements.openInvoices(accountId);
        const agingAt = to.getTime() < now.getTime() ? to : now;
        const aging = agingBuckets(openInvoices, agingAt);
        return {
            account,
            from: from.toISOString(), to: to.toISOString(),
            openingBalanceMinor, lines, closingBalanceMinor,
            totals: { debitMinor, creditMinor },
            aging, openInvoices,
            currencyCode: account.currencyCode,
            generatedAt: (toIso(now) as string),
        };
    }

    renderStatementText(st: Statement, config: StatementBranding | null | undefined = null): string {
        const cur = st.currencyCode;
        const f = (n: number) => formatMinor(n, cur);
        const who = st.account.companyName || st.account.customerName || st.account.customerEmail || `Account ${st.account.id}`;
        const out: string[] = [];
        out.push(`${config?.businessName ? `${config.businessName} — ` : ''}Statement of account`);
        out.push(`Account: ${who}${st.account.accountRef ? ` (${st.account.accountRef})` : ''}`);
        out.push(`Period: ${dateOnly(st.from)} to ${dateOnly(st.to)}`);
        out.push('');
        out.push(`Opening balance: ${f(st.openingBalanceMinor)}`);
        for (const l of st.lines) {
            const amt = l.debitMinor ? `+${f(l.debitMinor)}` : `-${f(l.creditMinor)}`;
            out.push(`${dateOnly(l.date)}  ${l.description}${l.reference && l.reference !== l.description ? ` [${l.reference}]` : ''}  ${amt}  → ${f(l.balanceMinor)}`);
        }
        out.push(`Closing balance: ${f(st.closingBalanceMinor)}`);
        out.push('');
        if (st.openInvoices.length) {
            out.push('Open invoices:');
            for (const i of st.openInvoices) {
                out.push(`  ${i.invoiceNumber}  due ${dateOnly(i.dueAt)}  ${f(i.balanceMinor)}${i.daysOverdue > 0 ? `  (${i.daysOverdue} days overdue)` : ''}`);
            }
            out.push('');
        }
        out.push(`Aging — current ${f(st.aging.current)} | 1-30 ${f(st.aging.d1_30)} | 31-60 ${f(st.aging.d31_60)} | 61-90 ${f(st.aging.d61_90)} | 90+ ${f(st.aging.d90plus)} | total ${f(st.aging.totalMinor)}`);
        if (config?.remittanceText) { out.push(''); out.push(config.remittanceText); }
        if (config?.emailFooter) { out.push(''); out.push(config.emailFooter); }
        return out.join('\n');
    }

    /**
     * The statement as an e-mail block: inline styles and tables only (mail
     * clients drop <style>), sized for the 600px e-mail card. Remittance text
     * and footer are left to the e-mail layout.
     */
    renderStatementEmailHtml(st: Statement, accent = '#155dfc'): string {
        const cur = st.currencyCode;
        const f = (n: number) => formatMinor(n, cur);
        const F = 'font-family:Arial, Helvetica, sans-serif;';
        const th = `padding:6px 6px;${F}font-size:12px;line-height:16px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;font-weight:bold;border-bottom:1px solid #e5e7eb;`;
        const td = `padding:6px 6px;${F}font-size:13px;line-height:18px;color:#374151;border-bottom:1px solid #f3f4f6;vertical-align:top;`;
        const num = 'text-align:right;white-space:nowrap;';
        const mono = 'font-family:Consolas, Menlo, monospace;';
        const label = `${F}font-size:12px;line-height:16px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:bold;padding:18px 0 6px 0;`;
        const table = (head: string, body: string) =>
            `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;"><tr>${head}</tr>${body}</table>`;
        const lines = [
            `<tr><td style="${td}">${esc(dateOnly(st.from))}</td><td style="${td}">Opening balance</td><td style="${td}${num}"></td><td style="${td}${num}"></td><td style="${td}${num}">${esc(f(st.openingBalanceMinor))}</td></tr>`,
            ...st.lines.map(l => `<tr><td style="${td}white-space:nowrap;">${esc(dateOnly(l.date))}</td>`
                + `<td style="${td}">${esc(l.description)}${l.reference && l.reference !== l.description ? `<br><span style="${mono}font-size:12px;color:#6b7280;">${esc(l.reference)}</span>` : ''}</td>`
                + `<td style="${td}${num}">${l.debitMinor ? esc(f(l.debitMinor)) : ''}</td><td style="${td}${num}">${l.creditMinor ? esc(f(l.creditMinor)) : ''}</td>`
                + `<td style="${td}${num}">${esc(f(l.balanceMinor))}</td></tr>`),
            `<tr><td style="${td}font-weight:bold;color:#111827;">${esc(dateOnly(st.to))}</td><td style="${td}font-weight:bold;color:#111827;">Closing balance</td>`
                + `<td style="${td}${num}">${esc(f(st.totals.debitMinor))}</td><td style="${td}${num}">${esc(f(st.totals.creditMinor))}</td>`
                + `<td style="${td}${num}font-weight:bold;color:#111827;">${esc(f(st.closingBalanceMinor))}</td></tr>`,
        ].join('');
        const activity = table(
            `<td style="${th}">Date</td><td style="${th}">Description</td><td style="${th}${num}">Debit</td><td style="${th}${num}">Credit</td><td style="${th}${num}">Balance</td>`,
            lines);
        const open = st.openInvoices.length
            ? table(
                `<td style="${th}">Invoice</td><td style="${th}">Due</td><td style="${th}${num}">Balance</td><td style="${th}">Status</td>`,
                st.openInvoices.map(i => `<tr><td style="${td}${mono}">${esc(i.invoiceNumber)}</td><td style="${td}white-space:nowrap;">${esc(dateOnly(i.dueAt))}</td>`
                    + `<td style="${td}${num}">${esc(f(i.balanceMinor))}</td>`
                    + `<td style="${td}">${i.daysOverdue > 0 ? `<span style="color:#b42318;font-weight:bold;">${i.daysOverdue} days overdue</span>` : esc(i.status)}</td></tr>`).join(''))
            : `<p style="margin:0;${F}font-size:14px;line-height:22px;color:#6b7280;">Nothing outstanding.</p>`;
        const buckets: Array<[string, number]> = [
            ['Current', st.aging.current], ['1–30 days', st.aging.d1_30], ['31–60 days', st.aging.d31_60],
            ['61–90 days', st.aging.d61_90], ['90+ days', st.aging.d90plus],
        ];
        const aging = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">`
            + buckets.map(([k, v]) => `<tr><td style="padding:3px 0;${F}font-size:14px;color:#6b7280;">${esc(k)}</td><td align="right" style="padding:3px 0;${F}font-size:14px;color:#111827;">${esc(f(v))}</td></tr>`).join('')
            + `<tr><td style="padding:6px 0 0 0;${F}font-size:14px;color:#111827;font-weight:bold;border-top:1px solid #e5e7eb;">Total due</td><td align="right" style="padding:6px 0 0 0;${F}font-size:15px;color:${esc(accent)};font-weight:bold;border-top:1px solid #e5e7eb;">${esc(f(st.aging.totalMinor))}</td></tr></table>`;
        return `<div style="${label}">Account activity</div>${activity}`
            + `<div style="${label}">Open invoices</div>${open}`
            + `<div style="${label}">Aging</div>`
            + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:0 0 18px 0;"><tr><td style="padding:12px 16px;background-color:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;">${aging}</td></tr></table>`;
    }

    renderStatementHtml(st: Statement, config: StatementBranding | null | undefined = null): string {
        const cur = st.currencyCode;
        const f = (n: number) => formatMinor(n, cur);
        const who = st.account.companyName || st.account.customerName || st.account.customerEmail || `Account ${st.account.id}`;
        const rows = st.lines.map(l => `
            <tr>
                <td>${esc(dateOnly(l.date))}</td>
                <td>${esc(l.description)}</td>
                <td>${esc(l.reference || '')}</td>
                <td class="num">${l.debitMinor ? esc(f(l.debitMinor)) : ''}</td>
                <td class="num">${l.creditMinor ? esc(f(l.creditMinor)) : ''}</td>
                <td class="num">${esc(f(l.balanceMinor))}</td>
            </tr>`).join('');
        const open = st.openInvoices.map(i => `
            <tr>
                <td>${esc(i.invoiceNumber)}</td>
                <td>${esc(i.orderCode || '')}</td>
                <td>${esc(dateOnly(i.issuedAt))}</td>
                <td>${esc(dateOnly(i.dueAt))}</td>
                <td class="num">${esc(f(i.balanceMinor))}</td>
                <td>${i.daysOverdue > 0 ? `<span class="late">${i.daysOverdue} days overdue</span>` : esc(i.status)}</td>
            </tr>`).join('');
        return `<!doctype html>
<html><head><meta charset="utf-8"><title>Statement — ${esc(who)}</title>
<style>
 body{font:14px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1c1c;margin:0;padding:32px;background:#fff}
 h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:28px 0 8px} .muted{color:#666}
 table{border-collapse:collapse;width:100%;margin-top:8px} th,td{padding:6px 8px;border-bottom:1px solid #e5e5e5;text-align:left;vertical-align:top}
 th{font-weight:600;background:#f6f6f6} .num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
 .totals td{font-weight:600;border-top:2px solid #333} .late{color:#b42318;font-weight:600}
 .aging{display:flex;gap:12px;flex-wrap:wrap;margin-top:8px} .aging div{border:1px solid #e5e5e5;border-radius:6px;padding:8px 12px;min-width:110px}
 .aging b{display:block;font-size:12px;color:#666;font-weight:500} pre{white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:6px}
 .foot{margin-top:32px;color:#666;font-size:12px}
</style></head><body>
<h1>${esc(config?.businessName || 'Statement of account')}</h1>
<div class="muted">${config?.businessName ? 'Statement of account · ' : ''}${esc(dateOnly(st.from))} to ${esc(dateOnly(st.to))} · generated ${esc(dateOnly(st.generatedAt))}</div>
<h2>${esc(who)}${st.account.accountRef ? ` <span class="muted">(${esc(st.account.accountRef)})</span>` : ''}</h2>
<div class="muted">${esc(st.account.billingEmail || st.account.customerEmail || '')} · terms ${st.account.termsDays} days · credit limit ${isNoLimit(effectiveLimit(st.account.creditLimitMinor, st.account.tempLimitMinor, st.account.tempLimitExpiresAt), config?.zeroLimitNoLimit) ? 'no fixed limit' : esc(f(st.account.creditLimitMinor))} · status ${esc(st.account.status)}</div>
<table>
 <thead><tr><th>Date</th><th>Description</th><th>Reference</th><th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th></tr></thead>
 <tbody>
  <tr><td>${esc(dateOnly(st.from))}</td><td>Opening balance</td><td></td><td></td><td></td><td class="num">${esc(f(st.openingBalanceMinor))}</td></tr>
  ${rows}
  <tr class="totals"><td>${esc(dateOnly(st.to))}</td><td>Closing balance</td><td></td><td class="num">${esc(f(st.totals.debitMinor))}</td><td class="num">${esc(f(st.totals.creditMinor))}</td><td class="num">${esc(f(st.closingBalanceMinor))}</td></tr>
 </tbody>
</table>
<h2>Open invoices</h2>
${open ? `<table><thead><tr><th>Invoice</th><th>Order</th><th>Issued</th><th>Due</th><th class="num">Balance</th><th>Status</th></tr></thead><tbody>${open}</tbody></table>` : '<div class="muted">Nothing outstanding.</div>'}
<h2>Aging</h2>
<div class="aging">
 <div><b>Current</b>${esc(f(st.aging.current))}</div>
 <div><b>1–30 days</b>${esc(f(st.aging.d1_30))}</div>
 <div><b>31–60 days</b>${esc(f(st.aging.d31_60))}</div>
 <div><b>61–90 days</b>${esc(f(st.aging.d61_90))}</div>
 <div><b>90+ days</b>${esc(f(st.aging.d90plus))}</div>
 <div><b>Total due</b>${esc(f(st.aging.totalMinor))}</div>
</div>
${config?.remittanceText ? `<h2>How to pay</h2><pre>${esc(config.remittanceText)}</pre>` : ''}
${config?.emailFooter ? `<div class="foot">${esc(config.emailFooter)}</div>` : ''}
</body></html>`;
    }
}
