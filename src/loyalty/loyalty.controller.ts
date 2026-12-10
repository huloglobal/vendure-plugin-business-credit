// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { AdministratorService, Ctx, CustomerService, Permission, RequestContext } from '@vendure/core';
import type { Response } from 'express';

import { noStore } from '../no-store';
import { hasPremium } from '../runtime';
import { LoyaltyTxKind } from '../schema';
import { LoyaltyCron } from './loyalty.cron';
import { DEFAULT_TIERS, redeemValueMinor } from './loyalty-math';
import { LoyaltyService } from './loyalty.service';
import { LoyaltyError, LoyaltyExportKind, LoyaltyTxStatus } from './types';
import { isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { scopedChannel, unrestricted } from '../channel-scope';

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
export function sendLoyaltyError(res: Response, e: unknown): void {
    if (e instanceof LoyaltyError) {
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

/**
 * Admin surface of the loyalty programme.
 *
 *   GET  config?channelId                         → { config, premium, defaults:{ tiers } }
 *   POST config  { channelId, …patch }             → { ok, config }                      (premium `loyalty`)
 *   GET  accounts?channelId&search&tier&page&pageSize
 *   GET  accounts/:customerId?channelId            → { account, summary, transactions }
 *   POST accounts/:customerId/adjust { points, note, channelId } → { ok, account, tx }  (premium)
 *   GET  transactions?customerId&channelId&kind&status&orderId&page&pageSize
 *   GET  stats?channelId
 *   GET  top-customers?channelId&limit
 *   GET  export.csv?kind=accounts|transactions&channelId&customerId               (premium `exports`)
 *   POST run  { expire?: boolean }                 → manual sweep (+ expiry pass when `expire`)
 *   GET  preview?amountMinor=                      → PUBLIC { enabled, points, programmeName, multiplier, tier }
 *
 * `channelId` defaults to the request's channel.
 */
@Controller('business-credit/loyalty')
export class LoyaltyController {
    constructor(
        private loyalty: LoyaltyService,
        private cron: LoyaltyCron,
        private administratorService: AdministratorService,
        private customerService: CustomerService,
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

    /** The requested channel (else the active one); 403 `forbidden_channel` when the administrator's roles do not cover it. */
    private channel(ctx: RequestContext, q?: unknown, write = false): number {
        const scoped = scopedChannel(ctx as any, q, write ? Permission.UpdateCustomer : Permission.ReadCustomer, false);
        if (!scoped.ok || scoped.channelId === undefined) throw new LoyaltyError(403, 'forbidden_channel', 'You do not have access to that channel');
        return scoped.channelId;
    }

    // ── Public ──────────────────────────────────────────────────────
    /** Product pages: "earn N points". Uses the shopper's tier when signed in. */
    @Get('preview')
    async preview(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('amountMinor') amountMinor?: string) {
        try {
            let customerId: number | null = null;
            if (ctx.activeUserId) {
                const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId).catch(() => undefined);
                if (customer) customerId = Number(customer.id);
            }
            return res.json(await this.loyalty.preview(Number(ctx.channelId), Number(amountMinor) || 0, customerId));
        } catch (e) { sendLoyaltyError(res, e); }
    }

    // ── Config ──────────────────────────────────────────────────────
    @Get('config')
    async getConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const config = await this.loyalty.getConfig(this.channel(ctx, channelId));
            return res.json({ config, premium: hasPremium(), defaults: { tiers: DEFAULT_TIERS } });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Post('config')
    async updateConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            const { channelId, ...patch } = body || {};
            const config = await this.loyalty.updateConfig(this.channel(ctx, channelId, true), patch, await this.actor(ctx));
            return res.status(200).json({ ok: true, config });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    // ── Accounts ────────────────────────────────────────────────────
    @Get('accounts')
    async accounts(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const r = await this.loyalty.listAccounts({
                channelId: this.channel(ctx, q?.channelId), search: typeof q?.search === 'string' ? q.search : undefined,
                tier: typeof q?.tier === 'string' && q.tier ? q.tier : undefined, page: intOrUndefined(q?.page), pageSize: intOrUndefined(q?.pageSize),
            });
            return res.json({ ...r, premium: hasPremium() });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('accounts/:customerId')
    async account(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('customerId') customerId: string, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const chId = this.channel(ctx, channelId);
            const cuId = Number(customerId);
            const cfg = await this.loyalty.getConfig(chId);
            const account = await this.loyalty.findAccount(chId, cuId);
            if (!account) return res.status(404).json({ error: 'no_loyalty_account', premium: hasPremium() });
            const summary = await this.loyalty.summary(chId, cuId);
            const transactions = await this.loyalty.transactions(chId, cuId, 1, 20);
            return res.json({ account: { ...account, balanceValueMinor: redeemValueMinor(Math.max(0, account.balancePoints), cfg.redeemValueMinorPerPoint) }, summary, transactions: transactions.items, premium: hasPremium() });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Post('accounts/:customerId/adjust')
    async adjust(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('customerId') customerId: string, @Body() body?: { points?: number; note?: string; channelId?: number }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        try {
            const r = await this.loyalty.adjust(this.channel(ctx, body?.channelId, true), Number(customerId), Number(body?.points), body?.note?.toString().slice(0, 500) ?? null, await this.actor(ctx));
            return res.status(200).json({ ok: true, ...r });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('transactions')
    async transactions(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const r = await this.loyalty.listTransactions({
                channelId: this.channel(ctx, q?.channelId), customerId: intOrUndefined(q?.customerId), orderId: intOrUndefined(q?.orderId),
                kind: (q?.kind || undefined) as LoyaltyTxKind | undefined, status: (q?.status || undefined) as LoyaltyTxStatus | undefined,
                page: intOrUndefined(q?.page), pageSize: intOrUndefined(q?.pageSize),
            });
            return res.json({ ...r, premium: hasPremium() });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('stats')
    async stats(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            return res.json({ ...(await this.loyalty.stats(this.channel(ctx, channelId))), cron: { nextRunAt: this.cron.nextRunAt(), running: this.cron.isRunning() } });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('top-customers')
    async top(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string, @Query('limit') limit?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            return res.json({ items: await this.loyalty.topCustomers(this.channel(ctx, channelId), Number(limit) || 10), premium: hasPremium() });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('export.csv')
    async exportCsv(@Ctx() ctx: RequestContext, @Res() res: Response, @Query() q: Record<string, any>) {
        noStore(res);
        if (denyUnlessAdmin(ctx, res, false)) return;
        try {
            const kind: LoyaltyExportKind = q?.kind === 'transactions' ? 'transactions' : 'accounts';
            const csv = await this.loyalty.exportCsv(kind, { channelId: this.channel(ctx, q?.channelId), customerId: intOrUndefined(q?.customerId) });
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="loyalty-${kind}-${new Date().toISOString().slice(0, 10)}.csv"`);
            return res.send(csv);
        } catch (e) { sendLoyaltyError(res, e); }
    }

    /** Manual run of the daily sweep, plus the monthly expiry pass when `expire` is true. */
    @Post('run')
    async run(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { expire?: boolean }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        // The sweep covers every channel: channel-restricted administrators may not start it.
        if (!unrestricted(ctx as any, Permission.UpdateCustomer)) return res.status(403).json({ error: 'forbidden_channel' });
        try {
            const report = await this.cron.runNow(new Date(), { expire: !!body?.expire });
            if (!report) return res.status(409).json({ error: 'already_running' });
            return res.status(200).json({ ok: true, ...report });
        } catch (e) { sendLoyaltyError(res, e); }
    }
}
