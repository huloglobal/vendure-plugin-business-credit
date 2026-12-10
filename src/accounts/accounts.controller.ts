// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Delete, Get, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AdministratorService, Ctx, Permission, RequestContext } from '@vendure/core';

import { AccountStatus, ApplicationStatus, InvitationStatus } from '../schema';
import { hasPremium } from '../runtime';
import { clientIp, rateLimiter, RATE_LIMITS } from '../rate-limit';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { AccountsService } from './accounts.service';
import { ConfigService } from './config.service';
import { BusinessCreditError } from './types';
import { isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { mayUseChannel, scopedChannel, unrestricted } from '../channel-scope';

/** Customer-level permissions: reads need ReadCustomer, writes UpdateCustomer. */
function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCustomer] : [Permission.ReadCustomer];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/** Runs a service call and maps BusinessCreditError → its HTTP status, anything else → 500. */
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

function bool(v: unknown): boolean {
    return v === true || v === 1 || v === '1' || v === 'true';
}

/**
 * Admin surface under `/business-credit` (Nest merges controllers with the
 * same prefix; the settlements and dunning controllers add their routes).
 *
 *   GET  dashboard?channelId=<id|all>
 *   GET  config?channelId=            POST config { channelId?, ...patch }
 *   GET  accounts?channelId&status&search&overdueOnly&page&pageSize
 *   POST accounts { customerId, channelId?, creditLimitMinor?, termsDays?, ... }
 *   GET  accounts/:id                 → { account, availability, events, limitHistory }
 *   POST accounts/:id                 (update fields)
 *   POST accounts/:id/status { status, reason? }
 *   POST accounts/:id/limit  { newLimitMinor, kind, expiresAt?, reason? }
 *   GET  accounts/:id/limit-history   GET accounts/:id/events?limit
 *   POST accounts/:id/review { note? }            (credit review done → reviewAt moves on one cycle)
 *   POST accounts/:id/invoices { lines: [{description, quantity, unitPriceMinor}], purchaseOrder?, termsDays?, notes?, overrideLimit?, sendEmail? }
 *                                     → 201 { invoice, overridden }   (free: an invoice raised by hand, no order; counts against the limit)
 *   GET  accounts/:id/members         POST accounts/:id/members { email|customerId, role }
 *   POST accounts/:id/members/:memberId { role }  DELETE accounts/:id/members/:memberId
 *   GET  applications?channelId&status&page&pageSize
 *   POST applications (admin-created) { customerId?|email, companyName, ... }
 *   POST applications/:id/approve { creditLimitMinor, termsDays?, note? }
 *   POST applications/:id/reject  { note? }
 *   GET  invitations?channelId&status&email&page&pageSize
 *   POST invitations { channelId?, email, creditLimitMinor, termsDays?, companyName?, message? }   (premium `invitations`)
 *   POST invitations/:id/revoke       POST invitations/:id/resend
 *   GET  invitations/:token           PUBLIC — the accept page's lookup (masked e-mail, terms, status)
 *   GET  customers/search?q=&channelId=
 */
@Controller('business-credit')
export class AccountsController {
    constructor(
        private accounts: AccountsService,
        private config: ConfigService,
        private administratorService: AdministratorService,
        private loyalty: LoyaltyService,
    ) {}

    private async actor(ctx: RequestContext): Promise<string> {
        try {
            if (ctx.activeUserId) {
                const admin = await this.administratorService.findOneByUserId(ctx, ctx.activeUserId);
                const name = [admin?.firstName, admin?.lastName].filter(Boolean).join(' ').trim();
                if (name) return name;
                if (admin?.emailAddress) return admin.emailAddress;
            }
        } catch { /* fall through */ }
        return 'admin';
    }

    /**
     * `?channelId=` → that channel; `all` → undefined (every channel); omitted → the request's channel.
     * Channel-restricted administrators only get channels their roles cover (403 `forbidden_channel`
     * otherwise; `all` becomes their active channel). Call it inside `respond`.
     */
    private channelFrom(ctx: RequestContext, raw?: string, allowAll = true, write = false): number | undefined {
        const scoped = scopedChannel(ctx as any, raw, write ? Permission.UpdateCustomer : Permission.ReadCustomer, allowAll);
        if (!scoped.ok) throw new BusinessCreditError(403, 'forbidden_channel', 'You do not have access to that channel');
        return scoped.channelId;
    }

    /** `fn` after the channel check of `ensureChannel`. */
    private scoped<R>(ctx: RequestContext, kind: 'account' | 'application' | 'invitation', id: string | number, write: boolean, fn: () => Promise<R>): () => Promise<R> {
        return async () => {
            await this.ensureChannel(ctx, kind, id, write);
            return fn();
        };
    }

    /** 404 (as if missing) when the record belongs to a channel the administrator's roles do not cover. */
    private async ensureChannel(ctx: RequestContext, kind: 'account' | 'application' | 'invitation', id: string | number, write: boolean): Promise<void> {
        const perm = write ? Permission.UpdateCustomer : Permission.ReadCustomer;
        if (unrestricted(ctx as any, perm)) return; // every channel: no lookup
        const channelId = await this.accounts.channelOfRecord(kind, Number(id));
        if (channelId !== null && !mayUseChannel(ctx as any, channelId, perm)) {
            throw new BusinessCreditError(404, `${kind}_not_found`, `${kind[0].toUpperCase()}${kind.slice(1)} not found`);
        }
    }

    // ── Dashboard / config ──────────────────────────────────────────────
    @Get('dashboard')
    async dashboard(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        // One round trip for the admin Overview: the credit figures plus the
        // loyalty programme's stats for the channel (never fatal).
        await respond(res, async () => {
            const scoped = this.channelFrom(ctx, channelId);
            const dash = await this.accounts.dashboard(scoped);
            const loyaltyChannel = scoped ?? Number(ctx.channelId);
            let loyalty: Record<string, unknown> | null = null;
            if (Number.isFinite(loyaltyChannel) && loyaltyChannel > 0) {
                try { loyalty = (await this.loyalty.stats(loyaltyChannel)) as unknown as Record<string, unknown>; } catch { loyalty = null; }
            }
            return { ...dash, loyalty };
        });
    }

    @Get('config')
    async getConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (channelId === 'all') {
            await respond(res, async () => ({
                premium: hasPremium(),
                configs: (await this.config.listConfigs()).filter(c => mayUseChannel(ctx as any, (c as any).channelId, Permission.ReadCustomer)),
            }));
            return;
        }
        await respond(res, async () => ({ premium: hasPremium(), config: await this.config.getConfig(this.channelFrom(ctx, channelId, false) as number) }));
    }

    @Post('config')
    async updateConfig(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, async () => {
            const channelId = this.channelFrom(ctx, body?.channelId != null ? String(body.channelId) : undefined, false, true) as number;
            return { config: await this.config.updateConfig(channelId, body || {}, actor) };
        });
    }

    // ── Accounts ────────────────────────────────────────────────────────
    @Get('accounts')
    async listAccounts(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('channelId') channelId?: string, @Query('status') status?: string, @Query('search') search?: string,
        @Query('overdueOnly') overdueOnly?: string, @Query('reviewDueOnly') reviewDueOnly?: string,
        @Query('page') page?: string, @Query('pageSize') pageSize?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, () => this.accounts.listAccounts({
            channelId: this.channelFrom(ctx, channelId),
            status: (status || 'all') as AccountStatus | 'all',
            search, overdueOnly: bool(overdueOnly), reviewDueOnly: bool(reviewDueOnly),
            page: Number(page) || 1, pageSize: Number(pageSize) || 50,
        }));
    }

    @Post('accounts')
    async createAccount(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, async () => ({
            account: await this.accounts.createAccount({
                ...(body || {}),
                channelId: this.channelFrom(ctx, body?.channelId != null ? String(body.channelId) : undefined, false, true) as number,
                customerId: Number(body?.customerId),
            }, actor),
        }), 201);
    }

    @Get('accounts/:id')
    async getAccount(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, async () => {
            await this.ensureChannel(ctx, 'account', id, false);
            const account = await this.accounts.getAccount(Number(id));
            if (!account) throw new BusinessCreditError(404, 'account_not_found');
            const [events, limitHistory, members] = await Promise.all([
                this.accounts.listEvents(account.id, 20), this.accounts.limitHistory(account.id), this.accounts.listMembers(account.id),
            ]);
            return { account, availability: this.accounts.availabilityFor(account), events, limitHistory, members, premium: hasPremium() };
        });
    }

    @Post('accounts/:id/review')
    async markReviewed(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({ account: await this.accounts.markReviewed(Number(id), body?.note ?? null, actor) })));
    }

    // ── Invoices raised by hand (0.5.0, free) ───────────────────────────
    @Post('accounts/:id/invoices')
    async raiseInvoice(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await respond(res, this.scoped(ctx, 'account', id, true, async () => this.accounts.raiseInvoice(Number(id), {
            lines: Array.isArray(body?.lines) ? body.lines : [],
            purchaseOrder: body?.purchaseOrder ?? null,
            termsDays: body?.termsDays === undefined || body?.termsDays === null || body?.termsDays === '' ? null : Number(body.termsDays),
            notes: body?.notes ?? null,
            overrideLimit: bool(body?.overrideLimit),
            sendEmail: body?.sendEmail === undefined ? true : bool(body.sendEmail),
        }, await this.actor(ctx))), 201);
    }

    // ── Members ─────────────────────────────────────────────────────────
    @Get('accounts/:id/members')
    async listMembers(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, async () => {
            await this.ensureChannel(ctx, 'account', id, false);
            const account = await this.accounts.getAccount(Number(id));
            if (!account) throw new BusinessCreditError(404, 'account_not_found');
            return {
                items: await this.accounts.listMembers(account.id),
                owner: { customerId: account.customerId, name: account.customerName, email: account.customerEmail },
                premium: hasPremium(),
            };
        });
    }

    @Post('accounts/:id/members')
    async addMember(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({
            member: await this.accounts.addMember(Number(id), {
                customerId: body?.customerId ? Number(body.customerId) : null, email: body?.email ? String(body.email) : null, role: body?.role ?? 'buyer',
            }, actor),
        })), 201);
    }

    @Post('accounts/:id/members/:memberId')
    async updateMember(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Param('memberId') memberId: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({ member: await this.accounts.updateMemberRole(Number(id), Number(memberId), String(body?.role || ''), actor) })));
    }

    @Delete('accounts/:id/members/:memberId')
    async removeMember(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Param('memberId') memberId: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({ ok: true, member: await this.accounts.removeMember(Number(id), Number(memberId), actor) })));
    }

    @Post('accounts/:id')
    async updateAccount(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({ account: await this.accounts.updateAccount(Number(id), body || {}, actor) })));
    }

    @Post('accounts/:id/status')
    async setStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({ account: await this.accounts.setStatus(Number(id), String(body?.status || '') as AccountStatus, body?.reason, actor) })));
    }

    @Post('accounts/:id/limit')
    async adjustLimit(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'account', id, true, async () => ({
            account: await this.accounts.adjustLimit(Number(id), {
                newLimitMinor: Number(body?.newLimitMinor), kind: body?.kind === 'temporary' ? 'temporary' : 'permanent',
                expiresAt: body?.expiresAt ?? null, reason: body?.reason ?? null,
            }, actor),
        })));
    }

    @Get('accounts/:id/limit-history')
    async limitHistory(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, this.scoped(ctx, 'account', id, false, async () => ({ items: await this.accounts.limitHistory(Number(id)) })));
    }

    @Get('accounts/:id/events')
    async events(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Query('limit') limit?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, this.scoped(ctx, 'account', id, false, async () => ({ items: await this.accounts.listEvents(Number(id), Number(limit) || 50) })));
    }

    // ── Applications ────────────────────────────────────────────────────
    @Get('applications')
    async listApplications(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('channelId') channelId?: string, @Query('status') status?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, () => this.accounts.listApplications({
            channelId: this.channelFrom(ctx, channelId), status: (status || 'all') as ApplicationStatus | 'all',
            page: Number(page) || 1, pageSize: Number(pageSize) || 50,
        }));
    }

    @Post('applications')
    async createApplication(@Ctx() ctx: RequestContext, @Res() res: Response, @Req() req: Request, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, async () => ({
            application: await this.accounts.submitApplication(this.channelFrom(ctx, body?.channelId != null ? String(body.channelId) : undefined, false, true) as number, body || {}, {
                customerId: body?.customerId ? Number(body.customerId) : null, ip: req?.ip ?? null, byAdmin: true, actor,
            }),
        }), 201);
    }

    @Post('applications/:id/approve')
    async approve(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'application', id, true, () => this.accounts.approveApplication(Number(id), {
            creditLimitMinor: Number(body?.creditLimitMinor), termsDays: body?.termsDays != null ? Number(body.termsDays) : undefined, note: body?.note ?? null,
        }, actor)));
    }

    @Post('applications/:id/reject')
    async reject(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'application', id, true, async () => ({ application: await this.accounts.rejectApplication(Number(id), body?.note, actor) })));
    }

    // ── Invitations ─────────────────────────────────────────────────────
    @Get('invitations')
    async listInvitations(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('channelId') channelId?: string, @Query('status') status?: string, @Query('email') email?: string,
        @Query('page') page?: string, @Query('pageSize') pageSize?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, async () => ({
            ...(await this.accounts.listInvitations({
                channelId: this.channelFrom(ctx, channelId), status: (status || 'all') as InvitationStatus | 'all', email,
                page: Number(page) || 1, pageSize: Number(pageSize) || 50,
            })),
            premium: hasPremium(),
        }));
    }

    @Post('invitations')
    async createInvitation(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, async () => ({
            invitation: await this.accounts.createInvitation(this.channelFrom(ctx, body?.channelId != null ? String(body.channelId) : undefined, false, true) as number, {
                email: String(body?.email || ''), creditLimitMinor: Number(body?.creditLimitMinor), termsDays: body?.termsDays != null ? Number(body.termsDays) : null,
                companyName: body?.companyName ?? null, message: body?.message ?? null, currencyCode: body?.currencyCode ?? null,
            }, actor),
        }), 201);
    }

    @Post('invitations/:id/revoke')
    async revokeInvitation(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'invitation', id, true, async () => ({ invitation: await this.accounts.revokeInvitation(Number(id), actor) })));
    }

    @Post('invitations/:id/resend')
    async resendInvitation(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const actor = await this.actor(ctx);
        await respond(res, this.scoped(ctx, 'invitation', id, true, async () => ({ invitation: await this.accounts.resendInvitation(Number(id), actor) })));
    }

    /** PUBLIC (no session needed): what the storefront accept page shows before the invitee signs in. Unknown token → 404. */
    @Get('invitations/:token')
    async invitationByToken(@Req() req: Request, @Res() res: Response, @Param('token') token: string) {
        // Token guessing: 30 lookups a minute per client IP, 600 a minute for the whole process.
        const limited = rateLimiter.hitAll([[RATE_LIMITS.tokenLookupPerIp, clientIp(req)], [RATE_LIMITS.tokenLookupGlobal, 'all']]);
        if (!limited.ok) {
            res.setHeader('Retry-After', String(limited.retryAfterSeconds));
            res.status(429).json({ error: 'rate_limited', message: 'Too many requests — please try again shortly', retryAfterSeconds: limited.retryAfterSeconds });
            return;
        }
        try {
            const invitation = await this.accounts.getInvitationByToken(String(token || ''));
            if (!invitation) throw new BusinessCreditError(404, 'invitation_not_found', 'Invitation not found');
            res.status(200).json({ invitation });
        } catch (e: any) {
            if (e instanceof BusinessCreditError) {
                res.status(e.status).json(e.toJSON());
                return;
            }
            // Public route: no internal detail in the answer.
            res.status(500).json({ error: 'internal', message: 'Something went wrong — please try again' });
        }
    }

    // ── Customer picker ─────────────────────────────────────────────────
    @Get('customers/search')
    async searchCustomers(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('q') q?: string, @Query('channelId') channelId?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        await respond(res, async () => ({ items: await this.accounts.searchCustomers(this.channelFrom(ctx, channelId, false) as number, q || '') }));
    }
}
