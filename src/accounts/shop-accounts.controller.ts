import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Ctx, Customer, CustomerService, RequestContext } from '@vendure/core';

import { hasPremium } from '../runtime';
import { AccountsService } from './accounts.service';
import { ConfigService } from './config.service';
import { AccountRow, BusinessCreditError } from './types';

/** The customer-visible slice of an account (no notes, no internal fields). */
function publicAccount(a: AccountRow) {
    return {
        id: a.id, accountRef: a.accountRef, status: a.status, currencyCode: a.currencyCode,
        creditLimitMinor: a.creditLimitMinor, effectiveLimitMinor: a.effectiveLimitMinor, tempLimitExpiresAt: a.tempLimitExpiresAt,
        termsDays: a.termsDays, requirePurchaseOrder: a.requirePurchaseOrder,
        companyName: a.companyName, companyNumber: a.companyNumber, vatNumber: a.vatNumber, billingEmail: a.billingEmail,
        holdReason: a.status === 'suspended' ? a.holdReason : null, approvedAt: a.approvedAt, suspendedAt: a.suspendedAt, createdAt: a.createdAt,
    };
}

async function respond(res: Response, fn: () => Promise<unknown>, okStatus = 200): Promise<void> {
    try {
        const body = await fn();
        res.status(okStatus).json(body ?? {});
    } catch (e: any) {
        if (e instanceof BusinessCreditError) {
            res.status(e.status).json(e.toJSON());
            return;
        }
        res.status(500).json({ error: 'internal', message: String(e?.message || e) });
    }
}

/**
 * Storefront "my account" surface under `/business-credit/my`. Every route
 * needs a signed-in customer (401 otherwise) and is scoped to that
 * customer in the request's channel.
 *
 *   GET  account              → { account, availability, canApply, pendingApplication }
 *   POST apply                → { application }   (402 without a licence, 409 if an account / pending application exists)
 *   GET  application          → { application }   (latest, or null)
 *   POST application/withdraw → { application }
 */
@Controller('business-credit/my')
export class ShopAccountsController {
    constructor(
        private accounts: AccountsService,
        private config: ConfigService,
        private customerService: CustomerService,
    ) {}

    private async customer(ctx: RequestContext, res: Response): Promise<Customer | null> {
        if (!ctx.activeUserId) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        const customer = await this.customerService.findOneByUserId(ctx, ctx.activeUserId);
        if (!customer) {
            res.status(401).json({ error: 'unauthenticated' });
            return null;
        }
        return customer;
    }

    @Get('account')
    async account(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const channelId = Number(ctx.channelId);
            const account = await this.accounts.getAccountForCustomer(channelId, Number(customer.id));
            const latest = await this.accounts.latestApplicationForCustomer(channelId, Number(customer.id));
            const pending = latest && latest.status === 'pending' ? latest : null;
            let applicationsOpen = false;
            try { applicationsOpen = (await this.config.getConfig(channelId)).allowStorefrontApplications; } catch { /* default off */ }
            const canApply = hasPremium() && applicationsOpen && !pending && (!account || account.status === 'closed');
            if (!account) return { account: null, availability: null, canApply, pendingApplication: pending };
            const availability = this.accounts.availabilityFor(account);
            return {
                account: publicAccount(account),
                availability,
                funds: { heldMinor: availability.creditBalanceMinor, currencyCode: availability.currencyCode },
                canApply,
                pendingApplication: pending,
            };
        });
    }

    @Post('apply')
    async apply(@Ctx() ctx: RequestContext, @Res() res: Response, @Req() req: Request, @Body() body: any) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => ({
            application: await this.accounts.submitApplication(Number(ctx.channelId), { ...(body || {}), email: customer.emailAddress }, {
                customerId: Number(customer.id), ip: req?.ip ?? null,
            }),
        }), 201);
    }

    @Get('application')
    async application(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => ({ application: await this.accounts.latestApplicationForCustomer(Number(ctx.channelId), Number(customer.id)) }));
    }

    @Post('application/withdraw')
    async withdraw(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const id = body?.id ? Number(body.id)
                : (await this.accounts.latestApplicationForCustomer(Number(ctx.channelId), Number(customer.id)))?.id;
            if (!id) throw new BusinessCreditError(404, 'application_not_found');
            return { application: await this.accounts.withdrawApplication(id, Number(customer.id)) };
        });
    }
}
