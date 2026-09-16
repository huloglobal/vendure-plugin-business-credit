import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { Ctx, CustomerService, RequestContext } from '@vendure/core';
import type { Response } from 'express';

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
 */
@Controller('business-credit/my/loyalty')
export class ShopLoyaltyController {
    constructor(
        private loyalty: LoyaltyService,
        private customerService: CustomerService,
    ) {}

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
}
