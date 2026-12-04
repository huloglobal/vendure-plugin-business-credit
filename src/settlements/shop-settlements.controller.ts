// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { Ctx, CustomerService, RequestContext } from '@vendure/core';
import type { Response } from 'express';

import { AccountsService, ConfigService } from '../accounts';
import type { MemberRole } from '../schema';
import { hasPremium, noteLocked } from '../runtime';
import { sendError } from './settlements.controller';
import { SettlementsService } from './settlements.service';
import { MAX_STATEMENT_DAYS, StatementsService, clampStatementPeriod } from './statements.service';
import { InvoiceStatus } from '../schema';
import { SettlementsError, type PlanRow } from './types';
import { RATE_LIMITS, rateLimiter } from '../rate-limit';

function limited(r: { ok: true } | { ok: false; retryAfterSeconds: number }, message: string): void {
    if (!r.ok) throw new SettlementsError('rate_limited', message, 429, { retryAfterSeconds: r.retryAfterSeconds });
}

/**
 * A return URL sent by the storefront: empty → the default, otherwise an
 * absolute http(s) URL (anything else is refused rather than handed to Stripe).
 */
export function storefrontReturnUrl(value: unknown, fallback: string): string {
    const v = String(value ?? '').trim();
    if (!v) return fallback;
    try {
        const u = new URL(v);
        if (u.protocol === 'https:' || u.protocol === 'http:') return v;
    } catch { /* refused below */ }
    throw new SettlementsError('invalid_url', 'successUrl and cancelUrl must be absolute http(s) URLs', 400);
}

/** The customer-visible slice of a plan (no internal note / actor). */
function publicPlan(p: PlanRow) {
    const { note, createdBy, companyName, customerEmail, ...rest } = p;
    return { ...rest, instalments: p.instalments.map(({ remindersSent, ...i }) => i) };
}

/**
 * Storefront "my invoices" under `/business-credit/my` (shared prefix with
 * the shop accounts controller). Every query is scoped to the logged-in
 * customer's account in the request's channel.
 *
 *   GET  invoices?status=open|part_paid|paid|overdue|written_off|void|open_any&page&pageSize
 *   GET  invoices/:id        (+ `plan` when the invoice has a payment plan)
 *   POST invoices/:id/plan/request { instalments, message? }   (premium `payment_plans`; config `allowCustomerPlanRequests`; 5 an hour per account)
 *   POST invoices/pay-link   { invoiceIds, successUrl?, cancelUrl? }   (one invoice: free; several at once: premium `card_pay_links`;
 *                            return URLs default to the storefront's /account/credit; 20 links / top-ups per 10 minutes per customer)
 *   GET  statement?from&to   (+ `format=html` for the rendered page)
 *   GET  ledger?page&pageSize
 */
@Controller('business-credit/my')
export class ShopSettlementsController {
    constructor(
        private settlements: SettlementsService,
        private statements: StatementsService,
        private config: ConfigService,
        private customerService: CustomerService,
        private accounts: AccountsService,
    ) {}

    /**
     * 401 without a session, `{accountId:null}` when the customer has no
     * account. "Their account" is their own or the one they are a member
     * of (`AccountsService.resolveAccountForCustomer`); `role` tells which.
     */
    private async resolveAccount(ctx: RequestContext, res: Response): Promise<{ accountId: number | null; customerId: number; role: MemberRole | null } | null> {
        if (!ctx.activeUserId) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId);
        if (!customer) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        const customerId = Number(customer.id);
        const resolved = await this.accounts.resolveAccountForCustomer(Number(ctx.channelId), customerId);
        return { accountId: resolved?.account.id ?? null, customerId, role: resolved?.role ?? null };
    }

    private async storefrontBase(channelId: number): Promise<string> {
        try { return String((await this.config.resolveStorefrontBaseUrl(channelId)) || '').replace(/\/+$/, ''); } catch { return ''; }
    }

    @Get('invoices')
    async invoices(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('status') status?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.json({ account: null, items: [], total: 0, page: 1, pageSize: 50 });
        try {
            const r = await this.settlements.listInvoices({
                accountId: who.accountId, status: (status || undefined) as InvoiceStatus | 'open_any' | undefined,
                page: Number(page) || 1, pageSize: Math.min(200, Number(pageSize) || 50),
            });
            // One invoice can always be paid online; several at once in one link need a licence.
            return res.json({ ...r, cardPayLinks: true, multiInvoicePayLinks: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    /** Declared before `invoices/:id` so Nest does not treat `pay-link` as an id. */
    /** Prepaid funds: a Stripe Checkout Session for an arbitrary amount (premium `card_pay_links`). */
    @Post('top-up')
    async topUp(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { amountMinor?: number; successUrl?: string; cancelUrl?: string }) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!hasPremium()) {
            noteLocked('card_pay_links');
            return res.status(402).json({ error: 'licence_required', feature: 'card_pay_links' });
        }
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        if (who.role === 'viewer') return res.status(403).json({ error: 'forbidden', message: 'Viewers cannot add funds' });
        try {
            limited(rateLimiter.hit(RATE_LIMITS.payLinkPerCustomer, who.customerId), 'Too many payment links — please try again in a few minutes');
            const base = await this.storefrontBase(Number(ctx.channelId));
            const link = await this.settlements.createTopUpLink(who.accountId, Number(body?.amountMinor), {
                successUrl: storefrontReturnUrl(body?.successUrl, `${base}/account/credit?topup=success`),
                cancelUrl: storefrontReturnUrl(body?.cancelUrl, `${base}/account/credit?topup=cancelled`), actor: 'customer',
            });
            return res.json({ ok: true, ...link });
        } catch (e) { sendError(res, e); }
    }

    /** Payments and top-ups on my account, newest first. */
    @Get('settlements')
    async mySettlements(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.json({ account: null, items: [], total: 0, page: 1, pageSize: 50, fundsHeldMinor: 0 });
        try {
            const r = await this.settlements.listSettlements({ accountId: who.accountId, page: Number(page) || 1, pageSize: Math.min(200, Number(pageSize) || 50) });
            const items = (r.items as any[]).map(({ providerRef, actorName, notes, note, ...rest }) => rest);
            return res.json({ ...r, items, fundsHeldMinor: await this.settlements.fundsHeld(who.accountId) });
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/pay-link')
    async payLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { invoiceIds?: number[]; successUrl?: string; cancelUrl?: string }) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        if (who.role === 'viewer') return res.status(403).json({ error: 'forbidden', message: 'Viewers cannot pay invoices' });
        try {
            limited(rateLimiter.hit(RATE_LIMITS.payLinkPerCustomer, who.customerId), 'Too many payment links — please try again in a few minutes');
            const ids = (Array.isArray(body?.invoiceIds) ? body!.invoiceIds! : []).map(Number);
            // Without return URLs the customer comes back to their credit account page (it used to be a 400).
            const base = await this.storefrontBase(Number(ctx.channelId));
            const link = await this.settlements.createPayLink(ids, {
                successUrl: storefrontReturnUrl(body?.successUrl, `${base}/account/credit?paid=1&session={CHECKOUT_SESSION_ID}`),
                cancelUrl: storefrontReturnUrl(body?.cancelUrl, `${base}/account/credit?cancelled=1`), accountId: who.accountId, actor: 'customer',
            });
            return res.json({ ok: true, ...link });
        } catch (e) { sendError(res, e); }
    }

    @Get('invoices/:id')
    async invoice(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        try {
            const detail = await this.settlements.getInvoice(Number(id));
            if (detail.invoice.accountId !== who.accountId) return res.status(404).json({ error: 'invoice_not_found' });
            // Strip admin-only fields from the customer view.
            const { notes, remindersSent, lastReminderAt, lastFeeAppliedAt, ...invoice } = detail.invoice;
            const settlements = detail.settlements.map(({ actorName, note, providerRef, ...s }) => s);
            const ledger = detail.ledger.map(({ actorName, ...l }) => l);
            const plan = detail.plan && (detail.plan.status === 'active' || detail.plan.status === 'completed') ? publicPlan(detail.plan) : null;
            return res.json({ invoice, ledger, settlements, plan, cardPayLinks: true, multiInvoicePayLinks: hasPremium(), planRequests: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    /** Ask the merchant for a payment plan on one of my invoices (nothing is created until an admin agrees). */
    @Post('invoices/:id/plan/request')
    async requestPlan(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { instalments?: number; message?: string }) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!hasPremium()) {
            noteLocked('payment_plans');
            return res.status(402).json({ error: 'licence_required', feature: 'payment_plans' });
        }
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        if (who.role === 'viewer') return res.status(403).json({ error: 'forbidden', message: 'Viewers cannot request payment plans' });
        try {
            limited(rateLimiter.hit(RATE_LIMITS.planRequestPerAccount, who.accountId), 'Too many payment plan requests — please try again later');
            const requested = await this.settlements.requestPlan(Number(id), { instalments: Number(body?.instalments), message: body?.message ?? null }, who.customerId, { accountId: who.accountId });
            return res.status(202).json(requested);
        } catch (e) { sendError(res, e); }
    }

    @Get('statement')
    async statement(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string, @Query('format') format?: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        try {
            // Periods longer than MAX_STATEMENT_DAYS are cut back (the response's `to` says where).
            const period = clampStatementPeriod({ from, to });
            if (period.clamped) res.setHeader('X-Statement-Clamped', String(MAX_STATEMENT_DAYS));
            const st = await this.statements.statement(who.accountId, period);
            if (format === 'html') {
                const cfg = await this.config.getConfig(st.account.channelId).catch(() => null);
                res.type('html').send(this.statements.renderStatementHtml(st, cfg));
                return;
            }
            return res.json(st);
        } catch (e) { sendError(res, e); }
    }

    @Get('ledger')
    async ledger(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.json({ account: null, items: [], total: 0, page: 1, pageSize: 100, balanceMinor: 0 });
        try {
            const r = await this.settlements.ledger(who.accountId, Number(page) || 1, Math.min(500, Number(pageSize) || 100));
            return res.json({ ...r, items: r.items.map(({ actorName, ...l }) => l) });
        } catch (e) { sendError(res, e); }
    }
}
