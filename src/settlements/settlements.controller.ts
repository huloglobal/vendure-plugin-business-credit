// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Headers, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import { AdministratorService, Ctx, Logger, Permission, RequestContext } from '@vendure/core';
import type { Request, Response } from 'express';

import { ConfigService } from '../accounts';
import { noStore } from '../no-store';
import type { RequestWithRawBody } from '../raw-body.middleware';
import { hasPremium } from '../runtime';
import { SettlementsService } from './settlements.service';
import { MAX_STATEMENT_DAYS, StatementsService, clampStatementPeriod } from './statements.service';
import { ExportKind, InvoiceFilters, PlanFilters, SettlementFilters, SettlementsError } from './types';
import { isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { mayUseChannel, scopedChannel, unrestricted } from '../channel-scope';

const loggerCtx = 'BusinessCredit:Settlements';

/** Customer-level permissions: reads need ReadCustomer, actions UpdateCustomer. */
function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCustomer] : [Permission.ReadCustomer];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/** Map a thrown service error to an HTTP response; rethrow anything unknown. */
export function sendError(res: Response, e: unknown): void {
    if (e instanceof SettlementsError) {
        res.status(e.status).json(e.toJSON());
        return;
    }
    throw e;
}

function intOrUndefined(v: unknown): number | undefined {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? Math.floor(n) : undefined;
}

function bool(v: unknown): boolean {
    return v === true || v === '1' || v === 'true';
}

/**
 * Admin surface for money in (shares the `/business-credit` prefix with the
 * accounts controller — Nest merges controllers with the same prefix).
 *
 *   GET  invoices?accountId&channelId&status&overdueOnly&search&page&pageSize
 *   GET  invoices/:id
 *   POST invoices/:id/write-off  { note? }
 *   POST invoices/:id/void       { note? }
 *   POST invoices/:id/fee        { amountMinor, note? }
 *   POST invoices/:id/pay-link   { successUrl, cancelUrl, invoiceIds? }   (one invoice: free; with more invoiceIds: premium `card_pay_links`)
 *   GET  invoices/:id/plan                                                → { plan | null }
 *   POST invoices/:id/plan       { instalments: n | [{dueAt, amountMinor}], startAt?, intervalDays?, note? }   (premium `payment_plans`)
 *   POST invoices/:id/plan/cancel { note? }
 *   GET  plans?channelId&accountId&invoiceId&status&page&pageSize
 *   GET  settlements?accountId&channelId&method&status&page&pageSize
 *   POST settlements             { accountId, method, amountMinor, reference?, providerRef?, receivedAt?, allocations?: [{invoiceId, amountMinor}] | 'auto', note? }
 *   POST settlements/:id/refund  { amountMinor, note? }
 *   POST accounts/:id/apply-credit
 *   GET  accounts/:id/ledger?page&pageSize
 *   GET  accounts/:id/statement?from&to
 *   GET  accounts/:id/statement.html?from&to
 *   GET  export/:kind.csv?…filters     (premium)
 *   POST stripe-webhook           (public; raw body; 400 bad signature; 5xx on internal error)
 */
@Controller('business-credit')
export class SettlementsController {
    constructor(
        private settlements: SettlementsService,
        private statements: StatementsService,
        private config: ConfigService,
        private administratorService: AdministratorService,
    ) {}

    private async actor(ctx: RequestContext): Promise<string> {
        try {
            if (!ctx.activeUserId) return 'admin';
            const admin = await this.administratorService.findOneByUserId(ctx, ctx.activeUserId);
            const name = admin ? [admin.firstName, admin.lastName].filter(Boolean).join(' ').trim() : '';
            return name || admin?.emailAddress || 'admin';
        } catch {
            return 'admin';
        }
    }

    /**
     * Channel check for one record (404 as if missing when the administrator's
     * roles do not cover its channel). Unrestricted administrators skip the lookup.
     */
    private async ensureChannel(ctx: RequestContext, kind: 'account' | 'invoice' | 'settlement', id: unknown, write: boolean): Promise<void> {
        const perm = write ? Permission.UpdateCustomer : Permission.ReadCustomer;
        if (unrestricted(ctx as any, perm)) return;
        const channelId = await this.settlements.channelOfRecord(kind, Number(id));
        if (channelId !== null && !mayUseChannel(ctx as any, channelId, perm)) {
            throw new SettlementsError(`${kind}_not_found`, `${kind[0].toUpperCase()}${kind.slice(1)} not found`, 404);
        }
    }

    /**
     * List filters' `channelId` for this administrator: unchanged (none = every
     * channel) when unrestricted; otherwise the requested channel if their roles
     * cover it (403 if not), or their active channel.
     */
    private listChannel(ctx: RequestContext, raw: unknown): number | undefined {
        if (unrestricted(ctx as any, Permission.ReadCustomer)) return intOrUndefined(raw);
        const scoped = scopedChannel(ctx as any, raw === undefined || raw === null || raw === '' ? 'all' : raw, Permission.ReadCustomer, true);
        if (!scoped.ok) throw new SettlementsError('forbidden_channel', 'You do not have access to that channel', 403);
        return scoped.channelId;
    }

    private invoiceFilters(q: Record<string, any>): InvoiceFilters {
        return {
            accountId: intOrUndefined(q.accountId), channelId: intOrUndefined(q.channelId), customerId: intOrUndefined(q.customerId),
            status: q.status || undefined, overdueOnly: bool(q.overdueOnly), search: typeof q.search === 'string' ? q.search : undefined,
            page: intOrUndefined(q.page), pageSize: intOrUndefined(q.pageSize),
        };
    }

    private settlementFilters(q: Record<string, any>): SettlementFilters {
        return {
            accountId: intOrUndefined(q.accountId), channelId: intOrUndefined(q.channelId),
            method: q.method || undefined, status: q.status || undefined,
            page: intOrUndefined(q.page), pageSize: intOrUndefined(q.pageSize),
        };
    }

    // ── Invoices ────────────────────────────────────────────────────
    @Get('invoices')
    async invoices(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            return res.json({ ...(await this.settlements.listInvoices({ ...this.invoiceFilters(q || {}), channelId: this.listChannel(ctx, q?.channelId) })), premium: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    @Get('invoices/:id')
    async invoice(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, false);
            return res.json(await this.settlements.getInvoice(Number(id)));
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/:id/write-off')
    async writeOff(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { note?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const invoice = await this.settlements.writeOffInvoice(Number(id), body?.note?.toString().slice(0, 500), await this.actor(ctx));
            return res.json({ ok: true, invoice });
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/:id/void')
    async voidInvoice(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { note?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const invoice = await this.settlements.voidInvoice(Number(id), body?.note?.toString().slice(0, 500), await this.actor(ctx));
            return res.json({ ok: true, invoice });
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/:id/fee')
    async fee(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { amountMinor?: number; note?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const invoice = await this.settlements.addFee(Number(id), Number(body?.amountMinor), body?.note?.toString().slice(0, 500), await this.actor(ctx));
            return res.json({ ok: true, invoice });
        } catch (e) { sendError(res, e); }
    }

    /** Admin-generated Stripe link to send to the customer. `invoiceIds` may add further invoices of the same account. */
    @Post('invoices/:id/pay-link')
    async payLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { successUrl?: string; cancelUrl?: string; invoiceIds?: number[] }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const ids = [Number(id), ...((Array.isArray(body?.invoiceIds) ? body!.invoiceIds! : []).map(Number))];
            const { successUrl, cancelUrl } = await this.defaultUrls(ids[0], body?.successUrl, body?.cancelUrl);
            const link = await this.settlements.createPayLink(ids, { successUrl, cancelUrl, actor: await this.actor(ctx) });
            return res.json({ ok: true, ...link });
        } catch (e) { sendError(res, e); }
    }

    /** Fall back to the channel's storefront base URL when the admin gives no return URLs. */
    private async defaultUrls(invoiceId: number, successUrl?: string, cancelUrl?: string): Promise<{ successUrl: string; cancelUrl: string }> {
        if (successUrl && cancelUrl) return { successUrl, cancelUrl };
        const { invoice } = await this.settlements.getInvoice(invoiceId);
        let base = '';
        try { base = String((await this.config.resolveStorefrontBaseUrl(invoice.channelId)) || '').replace(/\/+$/, ''); } catch { base = ''; }
        return {
            successUrl: successUrl || `${base}/account/credit?paid=1&session={CHECKOUT_SESSION_ID}`,
            cancelUrl: cancelUrl || `${base}/account/credit?cancelled=1`,
        };
    }

    // ── Payment plans (premium `payment_plans`) ─────────────────────
    @Get('invoices/:id/plan')
    async plan(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, false);
            return res.json({ plan: await this.settlements.getPlanForInvoice(Number(id)), premium: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/:id/plan')
    async createPlan(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const plan = await this.settlements.createPlan(Number(id), {
                instalments: Array.isArray(body?.instalments) ? body.instalments : Number(body?.instalments),
                startAt: body?.startAt ?? null, intervalDays: body?.intervalDays === undefined || body?.intervalDays === null || body?.intervalDays === '' ? null : Number(body.intervalDays),
                note: body?.note ?? null,
            }, await this.actor(ctx));
            const { invoice } = await this.settlements.getInvoice(Number(id));
            return res.status(201).json({ ok: true, plan, invoice });
        } catch (e) { sendError(res, e); }
    }

    @Post('invoices/:id/plan/cancel')
    async cancelPlan(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { note?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'invoice', id, true);
            const current = await this.settlements.getPlanForInvoice(Number(id));
            if (!current || current.status !== 'active') return res.status(404).json({ error: 'plan_not_found', message: 'No active plan on this invoice' });
            const plan = await this.settlements.cancelPlan(current.id, body?.note?.toString().slice(0, 500), await this.actor(ctx));
            const { invoice } = await this.settlements.getInvoice(Number(id));
            return res.status(200).json({ ok: true, plan, invoice });
        } catch (e) { sendError(res, e); }
    }

    @Get('plans')
    async plans(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const filters: PlanFilters = {
                channelId: this.listChannel(ctx, q?.channelId), accountId: intOrUndefined(q?.accountId), invoiceId: intOrUndefined(q?.invoiceId),
                status: q?.status || undefined, page: intOrUndefined(q?.page), pageSize: intOrUndefined(q?.pageSize),
            };
            return res.json({ ...(await this.settlements.listPlans(filters)), premium: hasPremium() });
        } catch (e) { sendError(res, e); }
    }

    // ── Settlements ─────────────────────────────────────────────────
    @Get('settlements')
    async settlementsList(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            return res.json(await this.settlements.listSettlements({ ...this.settlementFilters(q || {}), channelId: this.listChannel(ctx, q?.channelId) }));
        } catch (e) { sendError(res, e); }
    }

    @Post('settlements')
    async record(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            const accountId = Number(body?.accountId);
            if (!Number.isInteger(accountId) || accountId <= 0) return res.status(400).json({ error: 'invalid_account', message: 'accountId is required' });
            await this.ensureChannel(ctx, 'account', accountId, true);
            const result = await this.settlements.recordSettlement(accountId, {
                method: body?.method, amountMinor: Number(body?.amountMinor), reference: body?.reference ?? null, providerRef: body?.providerRef ?? null,
                receivedAt: body?.receivedAt ?? null, allocations: Array.isArray(body?.allocations) ? body.allocations : 'auto', note: body?.note ?? null,
            }, await this.actor(ctx));
            return res.status(result.duplicate ? 200 : 201).json({ ok: true, ...result });
        } catch (e) { sendError(res, e); }
    }

    @Post('settlements/:id/refund')
    async refund(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body?: { amountMinor?: number; note?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'settlement', id, true);
            const settlement = await this.settlements.refundSettlement(Number(id), Number(body?.amountMinor), body?.note?.toString().slice(0, 500), await this.actor(ctx));
            return res.json({ ok: true, settlement });
        } catch (e) { sendError(res, e); }
    }

    @Post('accounts/:id/apply-credit')
    async applyCredit(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, true);
            return res.json({ ok: true, ...(await this.settlements.applyCreditBalance(Number(id), await this.actor(ctx))) });
        } catch (e) { sendError(res, e); }
    }

    // ── Prepaid funds ───────────────────────────────────────────────
    @Post('accounts/:id/deposit')
    async deposit(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, true);
            const r = await this.settlements.depositFunds(Number(id), {
                method: body?.method || 'bank_transfer', amountMinor: Number(body?.amountMinor), reference: body?.reference ?? null,
                receivedAt: body?.receivedAt ?? null, note: body?.note ?? null,
            }, await this.actor(ctx));
            return res.status(r.duplicate ? 200 : 201).json({ ok: true, ...r });
        } catch (e) { sendError(res, e); }
    }

    @Post('accounts/:id/withdraw')
    async withdraw(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, true);
            return res.json({ ok: true, ...(await this.settlements.withdrawFunds(Number(id), Number(body?.amountMinor), body?.note?.toString().slice(0, 500), await this.actor(ctx))) });
        } catch (e) { sendError(res, e); }
    }

    @Post('accounts/:id/top-up-link')
    async topUpLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, true);
            const accountId = Number(id);
            let base = '';
            try {
                const channelId = await this.settlements.channelIdForAccount(accountId);
                base = String((await this.config.resolveStorefrontBaseUrl(channelId)) || '').replace(/\/+$/, '');
            } catch { base = ''; }
            const link = await this.settlements.createTopUpLink(accountId, Number(body?.amountMinor), {
                successUrl: String(body?.successUrl || `${base}/account/credit?topup=success`), cancelUrl: String(body?.cancelUrl || `${base}/account/credit?topup=cancelled`), actor: await this.actor(ctx),
            });
            return res.json({ ok: true, ...link });
        } catch (e) { sendError(res, e); }
    }

    @Get('accounts/:id/funds')
    async funds(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, false);
            return res.json({ accountId: Number(id), fundsHeldMinor: await this.settlements.fundsHeld(Number(id)) });
        } catch (e) { sendError(res, e); }
    }

    // ── Ledger + statements ─────────────────────────────────────────
    @Get('accounts/:id/ledger')
    async ledger(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, false);
            return res.json(await this.settlements.ledger(Number(id), Number(page) || 1, Number(pageSize) || 100));
        } catch (e) { sendError(res, e); }
    }

    @Get('accounts/:id/statement')
    async statement(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            // Periods longer than MAX_STATEMENT_DAYS are cut back (the response's `to` says where).
            await this.ensureChannel(ctx, 'account', id, false);
            const period = clampStatementPeriod({ from, to });
            if (period.clamped) res.setHeader('X-Statement-Clamped', String(MAX_STATEMENT_DAYS));
            return res.json(await this.statements.statement(Number(id), period));
        } catch (e) { sendError(res, e); }
    }

    @Get('accounts/:id/statement.html')
    async statementHtml(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            await this.ensureChannel(ctx, 'account', id, false);
            const period = clampStatementPeriod({ from, to });
            if (period.clamped) res.setHeader('X-Statement-Clamped', String(MAX_STATEMENT_DAYS));
            const st = await this.statements.statement(Number(id), period);
            const cfg = await this.config.getConfig(st.account.channelId).catch(() => null);
            res.type('html').send(this.statements.renderStatementHtml(st, cfg));
        } catch (e) { sendError(res, e); }
    }

    // ── Export (premium) ────────────────────────────────────────────
    @Get('export/:kind.csv')
    async exportCsv(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('kind') kind: string, @Query() q: Record<string, any>) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const channelId = this.listChannel(ctx, q?.channelId);
            if (q?.accountId !== undefined && q?.accountId !== '') await this.ensureChannel(ctx, 'account', q.accountId, false);
            const csv = await this.settlements.exportCsv(kind as ExportKind, { ...this.invoiceFilters(q || {}), ...this.settlementFilters(q || {}), status: q?.status || undefined, channelId });
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="business-credit-${kind}-${new Date().toISOString().slice(0, 10)}.csv"`);
            res.send(csv);
        } catch (e) { sendError(res, e); }
    }

    // ── Stripe webhook (public) ─────────────────────────────────────
    /** Must be paired with `businessCreditRawBodyMiddlewareRegistration` — without the raw body every signature check fails. */
    @Post('stripe-webhook')
    async webhook(@Headers('stripe-signature') signature: string | undefined, @Req() req: Request, @Res() res: Response) {
        const r = req as RequestWithRawBody;
        const raw: Buffer | undefined = Buffer.isBuffer(r.rawBody) ? r.rawBody : (Buffer.isBuffer(r.body) ? r.body : undefined);
        if (!raw || !raw.length) {
            Logger.error('Stripe webhook arrived without a raw body — is businessCreditRawBodyMiddlewareRegistration registered?', loggerCtx);
            res.status(HttpStatus.BAD_REQUEST).send('Raw body unavailable');
            return;
        }
        try {
            const outcome = await this.settlements.handleStripeWebhook(raw, signature);
            res.status(200).json(outcome);
        } catch (e: any) {
            if (e instanceof SettlementsError && e.status < 500) {
                res.status(e.status).send(e.message);
                return;
            }
            // Signature passed but handling failed: 5xx so Stripe retries the
            // delivery — a transient DB error must never lose a payment.
            Logger.error(`Stripe webhook handling threw: ${e?.message || e}`, loggerCtx, e?.stack);
            if (!res.headersSent) res.status(HttpStatus.INTERNAL_SERVER_ERROR).send('Error logged — retry');
        }
    }
}
