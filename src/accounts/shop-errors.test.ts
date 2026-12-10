// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';

vi.mock('../runtime', async (orig) => ({ ...(await orig<any>()), hasPremium: () => true }));

import { rateLimiter } from '../rate-limit';
import { AccountsController } from './accounts.controller';
import { ShopAccountsController } from './shop-accounts.controller';
import { BusinessCreditError } from './types';

function fakeRes() {
    const res: any = {
        statusCode: 200, body: undefined as unknown,
        setHeader() { return res; }, status(code: number) { res.statusCode = code; return res; }, json(body: unknown) { res.body = body; return res; },
    };
    return res;
}

const shopCtx: any = { channelId: 1, activeUserId: 4 };
const customerService: any = { findOneByUserId: async () => ({ id: 3, emailAddress: 'owner@example.com' }) };
const config: any = { getConfig: async () => ({ allowMemberManagement: true }) };

describe('storefront and public routes do not leak internals', () => {
    it('an unexpected error answers 500 without the error text', async () => {
        const accounts: any = { latestApplicationForCustomer: async () => { throw new Error("ER_NO_SUCH_TABLE: Table 'vendure.business_credit_application' doesn't exist"); } };
        const c = new ShopAccountsController(accounts, config, customerService);
        const res = fakeRes();
        await c.application(shopCtx, res);
        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res.body)).not.toMatch(/ER_NO_SUCH_TABLE|business_credit/);
    });

    it('inviting a customer who owns an account does not reveal that account\'s id', async () => {
        rateLimiter.reset();
        const accounts: any = {
            resolveAccountForCustomer: async () => ({ account: { id: 10, customerId: 3 }, isOwner: true, role: 'owner' }),
            addMember: async () => { throw new BusinessCreditError(409, 'owns_account', 'That customer holds their own credit account in this channel', { accountId: 77 }); },
        };
        const c = new ShopAccountsController(accounts, config, customerService);
        const res = fakeRes();
        await c.addMember(shopCtx, res, { email: 'victim@example.com' });
        expect(res.statusCode).toBe(409);
        expect((res.body as any).error).toBe('owns_account');
        expect(JSON.stringify(res.body)).not.toContain('77');
    });

    it('the public invitation lookup answers 500 without the error text', async () => {
        rateLimiter.reset();
        const accounts: any = { getInvitationByToken: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:3306'); } };
        const c = new AccountsController(accounts, {} as any, {} as any, {} as any);
        const res = fakeRes();
        await c.invitationByToken({ ip: '203.0.113.9' } as any, res, 'a'.repeat(48));
        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.5/);
    });
});
