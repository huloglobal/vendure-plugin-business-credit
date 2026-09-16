import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { Ctx, CustomerService, RequestContext } from '@vendure/core';
import type { Response } from 'express';

import { ConfigService } from '../accounts';
import { hasPremium, noteLocked } from '../runtime';
import { sendError } from './settlements.controller';
import { SettlementsService } from './settlements.service';
import { StatementsService } from './statements.service';
import { InvoiceStatus } from '../schema';

/**
 * Storefront "my invoices" under `/business-credit/my` (shared prefix with
 * the shop accounts controller). Every query is scoped to the logged-in
 * customer's account in the request's channel.
 *
 *   GET  invoices?status=open|part_paid|paid|overdue|written_off|void|open_any&page&pageSize
 *   GET  invoices/:id
 *   POST invoices/pay-link   { invoiceIds, successUrl, cancelUrl }   (premium `card_pay_links`)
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
    ) {}

    /** 401 without a session, `{accountId:null}` when the customer has no account. */
    private async resolveAccount(ctx: RequestContext, res: Response): Promise<{ accountId: number | null; customerId: number } | null> {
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
        const accountId = await this.settlements.accountIdForCustomer(Number(ctx.channelId), customerId);
        return { accountId, customerId };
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
            return res.json({ ...r, cardPayLinks: hasPremium() });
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
        try {
            const base = await this.config.resolveStorefrontBaseUrl(Number(ctx.channelId));
            const link = await this.settlements.createTopUpLink(who.accountId, Number(body?.amountMinor), {
                successUrl: String(body?.successUrl || `${base}/account/credit?topup=success`), cancelUrl: String(body?.cancelUrl || `${base}/account/credit?topup=cancelled`), actor: 'customer',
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
        if (!hasPremium()) {
            noteLocked('card_pay_links');
            return res.status(402).json({ error: 'licence_required', feature: 'card_pay_links' });
        }
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        try {
            const ids = (Array.isArray(body?.invoiceIds) ? body!.invoiceIds! : []).map(Number);
            const link = await this.settlements.createPayLink(ids, {
                successUrl: String(body?.successUrl || ''), cancelUrl: String(body?.cancelUrl || ''), accountId: who.accountId, actor: 'customer',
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
            return res.json({ invoice, ledger, settlements, cardPayLinks: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    @Get('statement')
    async statement(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string, @Query('format') format?: string) {
        const who = await this.resolveAccount(ctx, res);
        if (!who) return;
        if (!who.accountId) return res.status(404).json({ error: 'no_account' });
        try {
            const st = await this.statements.statement(who.accountId, { from, to });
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
