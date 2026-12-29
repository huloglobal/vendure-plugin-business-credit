// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Delete, Get, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Ctx, Customer, CustomerService, Logger, RequestContext } from '@vendure/core';

import { MemberRole } from '../schema';
import { hasPremium, noteLocked } from '../runtime';
import { clientIp, rateLimiter, RATE_LIMITS } from '../rate-limit';
import { AccountsService } from './accounts.service';
import { ConfigService } from './config.service';
import { AccountRow, BusinessCreditError, MemberRow, ResolvedAccount } from './types';

/** The customer-visible slice of an account (no notes, no internal fields). */
function publicAccount(a: AccountRow) {
    return {
        id: a.id, accountRef: a.accountRef, status: a.status, currencyCode: a.currencyCode,
        creditLimitMinor: a.creditLimitMinor, effectiveLimitMinor: a.effectiveLimitMinor, tempLimitExpiresAt: a.tempLimitExpiresAt,
        noLimit: !!a.noLimit,
        termsDays: a.termsDays, requirePurchaseOrder: a.requirePurchaseOrder,
        companyName: a.companyName, companyNumber: a.companyNumber, vatNumber: a.vatNumber, billingEmail: a.billingEmail,
        holdReason: a.status === 'suspended' ? a.holdReason : null, approvedAt: a.approvedAt, suspendedAt: a.suspendedAt, createdAt: a.createdAt,
    };
}

/** Members as the account holder sees them (no `addedBy`). A pending invitee is shown by the address the holder typed only. */
function publicMember(m: MemberRow) {
    if (m.status === 'pending') return { id: m.id, role: m.role, status: m.status, name: null, email: m.customerEmail, createdAt: m.createdAt };
    return { id: m.id, customerId: m.customerId, role: m.role, status: m.status, name: m.customerName, email: m.customerEmail, createdAt: m.createdAt };
}

/** 429 with Retry-After when a rate limit refuses the request. */
function limitOr429(r: { ok: true } | { ok: false; retryAfterSeconds: number }, message: string): void {
    if (r.ok) return;
    throw new BusinessCreditError(429, 'rate_limited', message, { retryAfterSeconds: r.retryAfterSeconds });
}

async function respond(res: Response, fn: () => Promise<unknown>, okStatus = 200): Promise<void> {
    try {
        const body = await fn();
        res.status(okStatus).json(body ?? {});
    } catch (e: any) {
        if (e instanceof BusinessCreditError) {
            if (e.status === 429 && e.extra?.retryAfterSeconds) res.setHeader('Retry-After', String(e.extra.retryAfterSeconds));
            res.status(e.status).json(e.toJSON());
            return;
        }
        // Storefront callers get no internal detail (SQL, stack); the log has it.
        Logger.error(`business-credit/my: ${e?.message || e}`, 'BusinessCredit', e?.stack);
        res.status(500).json({ error: 'internal', message: 'Something went wrong — please try again' });
    }
}

/**
 * Storefront "my account" surface under `/business-credit/my`. Every route
 * needs a signed-in customer (401 otherwise) and is scoped to that
 * customer in the request's channel. "My account" is the customer's own
 * credit account or the one they are a member of
 * (`AccountsService.resolveAccountForCustomer`).
 *
 *   GET  account              → { account, availability, funds, role, isOwner, memberManagement, canApply, pendingApplication }
 *   POST apply                → { application, account, autoApproved }   (free; 403 when switched off, 409 if an account / pending application exists, 429 over 5 an hour)
 *   GET  application          → { application }   (latest, or null)
 *   POST application/withdraw → { application }
 *   GET  members              → { items, role, isOwner, canManage }      (owner or buyer; viewer → 403)
 *   POST members { email, role }                 (owner only; premium `members`; config `allowMemberManagement`; 5 an hour / 20 a day per account) — invites: `pending` until accepted
 *   DELETE members/:memberId                     (owner only; same gates)
 *   GET  memberships                             → { items }   (pending company-account invitations addressed to me)
 *   POST memberships/:memberId/accept            → { member, account, role }
 *   POST memberships/:memberId/decline           → { ok }
 *   POST invitations/accept { token }            → { invitation, account }   (creates the account from a pending invitation; 10 tries per 10 minutes)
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

    private async memberManagementOpen(channelId: number): Promise<boolean> {
        try { return (await this.config.getConfig(channelId)).allowMemberManagement; } catch { return true; }
    }

    /** Owner-only member management: 404 without an account, 403 for members, 402 without a licence, 403 when switched off. */
    private async requireOwnerManaging(ctx: RequestContext, customerId: number): Promise<ResolvedAccount> {
        const resolved = await this.accounts.resolveAccountForCustomer(Number(ctx.channelId), customerId);
        if (!resolved) throw new BusinessCreditError(404, 'no_account', 'You do not have a credit account');
        if (!resolved.isOwner) throw new BusinessCreditError(403, 'forbidden', 'Only the account holder can manage members');
        if (!hasPremium()) {
            noteLocked('members');
            throw new BusinessCreditError(402, 'licence_required', 'Multi-user accounts need a licence', { feature: 'members' });
        }
        if (!(await this.memberManagementOpen(Number(ctx.channelId)))) {
            throw new BusinessCreditError(403, 'member_management_disabled', 'Member management is not enabled in this channel');
        }
        return resolved;
    }

    @Get('account')
    async account(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const channelId = Number(ctx.channelId);
            const customerId = Number(customer.id);
            const own = await this.accounts.getAccountForCustomer(channelId, customerId);
            const resolved = await this.accounts.resolveAccountForCustomer(channelId, customerId);
            const latest = await this.accounts.latestApplicationForCustomer(channelId, customerId);
            const pending = latest && latest.status === 'pending' ? latest : null;
            let cfg: { allowStorefrontApplications: boolean; allowMemberManagement: boolean } = { allowStorefrontApplications: false, allowMemberManagement: true };
            try { cfg = await this.config.getConfig(channelId); } catch { /* defaults */ }
            // A customer who already trades on an account — their own, or a company account
            // they are a member of — is not offered a new application.
            const canApply = cfg.allowStorefrontApplications && !pending && (!own || own.status === 'closed') && (!resolved || resolved.account.status === 'closed');
            const memberManagement = hasPremium() && cfg.allowMemberManagement;
            const memberInvitations = await this.accounts.pendingMembershipsForCustomer(channelId, customerId);
            if (!resolved) return { account: null, availability: null, role: null, isOwner: false, memberManagement, canApply, pendingApplication: pending, memberInvitations };
            const availability = this.accounts.availabilityFor(resolved.account);
            return {
                account: publicAccount(resolved.account),
                availability,
                funds: { heldMinor: availability.creditBalanceMinor, currencyCode: availability.currencyCode },
                role: resolved.role,
                isOwner: resolved.isOwner,
                memberManagement,
                canApply,
                pendingApplication: pending,
                memberInvitations,
            };
        });
    }

    @Post('apply')
    async apply(@Ctx() ctx: RequestContext, @Res() res: Response, @Req() req: Request, @Body() body: any) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            limitOr429(rateLimiter.hitAll([[RATE_LIMITS.applyPerCustomer, Number(customer.id)], [RATE_LIMITS.applyPerIp, clientIp(req)]]),
                'Too many credit applications — please try again later');
            const application = await this.accounts.submitApplication(Number(ctx.channelId), { ...(body || {}), email: customer.emailAddress }, {
                customerId: Number(customer.id), ip: req?.ip ?? null,
            });
            // The channel's auto-approval rule may have approved it on the spot.
            const autoApproved = application.status === 'approved' && !!application.accountId;
            const account = autoApproved ? await this.accounts.getAccount(application.accountId as number) : null;
            return {
                application,
                account: account ? publicAccount(account) : null,
                availability: account ? this.accounts.availabilityFor(account) : null,
                autoApproved,
            };
        }, 201);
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

    // ── Members ─────────────────────────────────────────────────────────
    @Get('members')
    async members(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const resolved = await this.accounts.resolveAccountForCustomer(Number(ctx.channelId), Number(customer.id));
            if (!resolved) throw new BusinessCreditError(404, 'no_account', 'You do not have a credit account');
            if (resolved.role === 'viewer') throw new BusinessCreditError(403, 'forbidden', 'Viewers cannot see the member list');
            const items = (await this.accounts.listMembers(resolved.account.id)).map(publicMember);
            const canManage = resolved.isOwner && hasPremium() && (await this.memberManagementOpen(Number(ctx.channelId)));
            return {
                items, role: resolved.role, isOwner: resolved.isOwner, canManage,
                owner: { customerId: resolved.account.customerId, name: resolved.account.customerName, email: resolved.account.customerEmail },
            };
        });
    }

    @Post('members')
    async addMember(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const resolved = await this.requireOwnerManaging(ctx, Number(customer.id));
            limitOr429(rateLimiter.hitAll([[RATE_LIMITS.memberInviteHour, resolved.account.id], [RATE_LIMITS.memberInviteDay, resolved.account.id]]),
                'Too many invitations — please try again later');
            // The colleague has to accept before they can see or use the account.
            let member: MemberRow;
            try {
                member = await this.accounts.addMember(resolved.account.id, {
                    email: body?.email ? String(body.email) : null, role: (body?.role || 'buyer') as MemberRole,
                }, `customer:${customer.emailAddress}`, { invite: true });
            } catch (e) {
                // Another customer's credit account id is not the account holder's business.
                if (e instanceof BusinessCreditError && e.code === 'owns_account') {
                    throw new BusinessCreditError(409, 'owns_account', 'That customer holds their own credit account in this channel');
                }
                throw e;
            }
            return { member: publicMember(member) };
        }, 201);
    }

    @Delete('members/:memberId')
    async removeMember(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('memberId') memberId: string) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const resolved = await this.requireOwnerManaging(ctx, Number(customer.id));
            const member = await this.accounts.removeMember(resolved.account.id, Number(memberId), `customer:${customer.emailAddress}`);
            return { ok: true, member: publicMember(member) };
        });
    }

    // ── Company-account invitations addressed to me ─────────────────────
    @Get('memberships')
    async memberships(@Ctx() ctx: RequestContext, @Res() res: Response) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => ({ items: await this.accounts.pendingMembershipsForCustomer(Number(ctx.channelId), Number(customer.id)) }));
    }

    @Post('memberships/:memberId/accept')
    async acceptMembership(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('memberId') memberId: string) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            const { member, account } = await this.accounts.respondToMembership(Number(ctx.channelId), Number(customer.id), Number(memberId), true);
            return {
                member: member ? publicMember(member) : null,
                account: account ? publicAccount(account) : null,
                availability: account ? this.accounts.availabilityFor(account) : null,
                role: member?.role ?? null,
            };
        });
    }

    @Post('memberships/:memberId/decline')
    async declineMembership(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('memberId') memberId: string) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            await this.accounts.respondToMembership(Number(ctx.channelId), Number(customer.id), Number(memberId), false);
            return { ok: true };
        });
    }

    // ── Invitations ─────────────────────────────────────────────────────
    @Post('invitations/accept')
    async acceptInvitation(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        const customer = await this.customer(ctx, res);
        if (!customer) return;
        await respond(res, async () => {
            limitOr429(rateLimiter.hit(RATE_LIMITS.invitationAcceptPerCustomer, Number(customer.id)), 'Too many attempts — please try again later');
            const token = String(body?.token || '').trim();
            if (!token) throw new BusinessCreditError(400, 'token_required', 'token is required');
            const { invitation, account } = await this.accounts.acceptInvitation(token, { customerId: Number(customer.id), email: customer.emailAddress });
            return {
                invitation: { id: invitation.id, status: invitation.status, companyName: invitation.companyName, acceptedAt: invitation.acceptedAt },
                account: publicAccount(account),
                availability: this.accounts.availabilityFor(account),
            };
        }, 201);
    }
}
