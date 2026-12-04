// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { Ctx, CustomerService, RequestContext } from '@vendure/core';
import type { Response } from 'express';

import { AccountsService } from '../accounts/accounts.service';
import { hasPremium } from '../runtime';
import { sendLoyaltyError } from './loyalty.controller';
import { LoyaltyService } from './loyalty.service';

/**
 * Storefront "my points" under `/business-credit/my/loyalty`. Every call
 * is scoped to the logged-in customer in the request's channel; when the
 * programme is off or unlicensed the reads answer `{ enabled:false }` and
 * the writes 409 `loyalty_disabled` (402 `licence_required` for redeem
 * without a licence).
 *
 *   GET  /                    → LoyaltySummary | { enabled:false, programmeName }
 *   GET  transactions?page&pageSize
 *   POST redeem { points }    → { ok, pointsRedeemed, valueMinor, order:{ code, totalWithTax } }
 *   POST unredeem             → { ok, pointsReleased, order }
 *   GET  invoices/:invoiceId  → { enabled, maxPoints, balancePoints, valueMinorPerPoint, balanceMinor }   (what the invoice page offers)
 *   POST redeem-invoice { invoiceId, points } → { ok, invoiceId, pointsRedeemed, valueMinor, settlementId, balanceMinor, balancePoints }
 *        (premium `loyalty`; owner or buyer of the account the invoice belongs to; booked as a credit note on the invoice)
 */
@Controller('business-credit/my/loyalty')
export class ShopLoyaltyController {
    constructor(
        private loyalty: LoyaltyService,
        private customerService: CustomerService,
        private accounts: AccountsService,
    ) {}

    /** The account this customer may spend on (own or buyer membership); null for none / viewer. */
    private async spendableAccountId(ctx: RequestContext, customerId: number): Promise<{ accountId: number | null; viewer: boolean }> {
        const resolved = await this.accounts.resolveAccountForCustomer(Number(ctx.channelId), customerId);
        if (!resolved) return { accountId: null, viewer: false };
        return { accountId: resolved.role === 'viewer' ? null : resolved.account.id, viewer: resolved.role === 'viewer' };
    }

    /** 401 without a session or customer. */
    private async resolveCustomer(ctx: RequestContext, res: Response): Promise<number | null> {
        if (!ctx.activeUserId) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId);
        if (!customer) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        return Number(customer.id);
    }

    @Get()
    async summary(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            return res.json(await this.loyalty.summary(Number(ctx.channelId), customerId));
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('transactions')
    async transactions(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            const { active, cfg } = await this.loyalty.isActive(Number(ctx.channelId));
            if (!active) return res.json({ enabled: false, programmeName: cfg.programmeName, items: [], total: 0, page: 1, pageSize: 50 });
            const r = await this.loyalty.transactions(Number(ctx.channelId), customerId, Number(page) || 1, Math.min(200, Number(pageSize) || 50));
            return res.json({ enabled: true, ...r, items: r.items.map(({ actorName, loyaltyAccountId, surchargeId, ...t }) => t) });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Post('redeem')
    async redeem(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { points?: number }) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            return res.status(200).json(await this.loyalty.redeem(ctx, customerId, Number(body?.points)));
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Post('unredeem')
    async unredeem(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            return res.status(200).json({ ...(await this.loyalty.unredeem(ctx, customerId)), premium: hasPremium() });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Get('invoices/:invoiceId')
    async invoiceOffer(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('invoiceId') invoiceId: string) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            const channelId = Number(ctx.channelId);
            const { active, cfg } = await this.loyalty.isActive(channelId);
            const who = await this.spendableAccountId(ctx, customerId);
            if (!who.accountId) return res.status(404).json({ error: 'invoice_not_found' });
            const balanceMinor = await this.loyalty.invoiceBalanceFor(Number(invoiceId), who.accountId, channelId);
            if (balanceMinor === null) return res.status(404).json({ error: 'invoice_not_found' });
            if (!active) return res.json({ enabled: false, programmeName: cfg.programmeName, maxPoints: 0, balancePoints: 0, valueMinorPerPoint: cfg.redeemValueMinorPerPoint, balanceMinor });
            const acc = await this.loyalty.findAccount(channelId, customerId);
            return res.json({
                enabled: true, programmeName: cfg.programmeName, balancePoints: acc?.balancePoints || 0, valueMinorPerPoint: cfg.redeemValueMinorPerPoint,
                minRedeemPoints: cfg.minRedeemPoints, maxRedeemPercent: cfg.maxRedeemPercent, balanceMinor,
                maxPoints: balanceMinor > 0 ? await this.loyalty.maxRedeemableOnInvoice(channelId, customerId, balanceMinor) : 0,
            });
        } catch (e) { sendLoyaltyError(res, e); }
    }

    @Post('redeem-invoice')
    async redeemInvoice(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { invoiceId?: number; points?: number }) {
        const customerId = await this.resolveCustomer(ctx, res);
        if (customerId === null) return;
        try {
            const who = await this.spendableAccountId(ctx, customerId);
            if (who.viewer) return res.status(403).json({ error: 'forbidden', message: 'Viewers cannot pay invoices' });
            if (!who.accountId) return res.status(404).json({ error: 'no_account' });
            return res.status(200).json(await this.loyalty.redeemOnInvoice(Number(ctx.channelId), customerId, Number(body?.invoiceId), Number(body?.points), {
                accountId: who.accountId, actor: `customer:${customerId}`,
            }));
        } catch (e) { sendLoyaltyError(res, e); }
    }
}
