// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it, vi } from 'vitest';

import { AccountsController } from './accounts/accounts.controller';
import { mayUseChannel, permittedChannels, scopedChannel } from './channel-scope';
import { DunningController } from './dunning/dunning.controller';
import { LoyaltyController } from './loyalty/loyalty.controller';
import { SettlementsController } from './settlements/settlements.controller';

/**
 * Admin routes are channel-scoped: an administrator whose roles cover only
 * channel 2 must not read or change channel 1's credit accounts, invoices,
 * settlements, applications, invitations or loyalty data by passing
 * `channelId=1` / `all` or a record id from channel 1.
 */

function fakeRes() {
    const res: any = {
        statusCode: 200, body: undefined as unknown,
        setHeader() { return res; }, status(code: number) { res.statusCode = code; return res; },
        type() { return res; }, json(body: unknown) { res.body = body; return res; }, send(body: unknown) { res.body = body; return res; },
    };
    return res;
}

const ALL = ['ReadCustomer', 'UpdateCustomer'];
/** An administrator of channel 2 only (active channel 2). */
const channel2Admin = (): any => ({
    channelId: 2, activeUserId: 9, userHasPermissions: () => true,
    session: { apiType: 'admin', user: { channelPermissions: [{ id: 2, code: 'licensedock', permissions: ALL }] } },
});
/** A SuperAdmin (default channel). */
const superAdmin = (): any => ({
    channelId: 1, activeUserId: 1, userHasPermissions: () => true,
    session: { apiType: 'admin', user: { channelPermissions: [{ id: 1, code: '__default_channel__', permissions: ['SuperAdmin'] }, { id: 2, code: 'licensedock', permissions: ['SuperAdmin'] }] } },
});

describe('channel-scope helpers', () => {
    it('default-channel permission means every channel', () => {
        expect(permittedChannels(superAdmin(), 'ReadCustomer')).toBeNull();
        expect(mayUseChannel(superAdmin(), 1, 'UpdateCustomer')).toBe(true);
        expect(scopedChannel(superAdmin(), 'all', 'ReadCustomer')).toEqual({ ok: true, channelId: undefined });
        expect(scopedChannel(superAdmin(), '1', 'ReadCustomer')).toEqual({ ok: true, channelId: 1 });
    });

    it('a channel-restricted admin only gets their channels', () => {
        expect(permittedChannels(channel2Admin(), 'ReadCustomer')).toEqual([2]);
        expect(mayUseChannel(channel2Admin(), 1, 'ReadCustomer')).toBe(false);
        expect(mayUseChannel(channel2Admin(), 2, 'ReadCustomer')).toBe(true);
        expect(scopedChannel(channel2Admin(), '1', 'ReadCustomer')).toEqual({ ok: false });
        expect(scopedChannel(channel2Admin(), 'all', 'ReadCustomer')).toEqual({ ok: true, channelId: 2 });
        expect(scopedChannel(channel2Admin(), undefined, 'ReadCustomer')).toEqual({ ok: true, channelId: 2 });
    });

    it('no session user grants nothing', () => {
        expect(permittedChannels({ channelId: 1 }, 'ReadCustomer')).toEqual([]);
        expect(scopedChannel({ channelId: 1 }, undefined, 'ReadCustomer')).toEqual({ ok: false });
    });
});

describe('AccountsController channel scoping', () => {
    function controller(channelOfRecord: (kind: string, id: number) => Promise<number | null>) {
        const accounts: any = {
            channelOfRecord: vi.fn(channelOfRecord),
            getAccount: vi.fn(async (id: number) => ({ id, channelId: 1 })),
            listEvents: async () => [], limitHistory: async () => [], listMembers: async () => [],
            availabilityFor: () => ({}),
            listAccounts: vi.fn(async (p: any) => ({ items: [], total: 0, page: 1, pageSize: 50, p })),
            setStatus: vi.fn(async () => ({ id: 5 })),
            approveApplication: vi.fn(async () => ({})),
            revokeInvitation: vi.fn(async () => ({})),
        };
        const admins: any = { findOneByUserId: async () => null };
        return { c: new AccountsController(accounts, {} as any, admins, {} as any), accounts };
    }

    it('404s an account of another channel and never loads it', async () => {
        const { c, accounts } = controller(async () => 1);
        const res = fakeRes();
        await c.getAccount(channel2Admin(), res, '5');
        expect(res.statusCode).toBe(404);
        expect(accounts.getAccount).not.toHaveBeenCalled();
    });

    it('refuses writes on another channel\'s account, application and invitation', async () => {
        const { c, accounts } = controller(async () => 1);
        const r1 = fakeRes();
        await c.setStatus(channel2Admin(), r1, '5', { status: 'suspended' });
        expect(r1.statusCode).toBe(404);
        expect(accounts.setStatus).not.toHaveBeenCalled();
        const r2 = fakeRes();
        await c.approve(channel2Admin(), r2, '3', { creditLimitMinor: 100000 });
        expect(r2.statusCode).toBe(404);
        expect(accounts.approveApplication).not.toHaveBeenCalled();
        const r3 = fakeRes();
        await c.revokeInvitation(channel2Admin(), r3, '4');
        expect(r3.statusCode).toBe(404);
        expect(accounts.revokeInvitation).not.toHaveBeenCalled();
    });

    it('lets the same admin use their own channel\'s records', async () => {
        const { c, accounts } = controller(async () => 2);
        const res = fakeRes();
        await c.setStatus(channel2Admin(), res, '5', { status: 'suspended' });
        expect(res.statusCode).toBe(200);
        expect(accounts.setStatus).toHaveBeenCalled();
    });

    it('lists: channelId of another channel is 403, `all` is their own channel', async () => {
        const { c, accounts } = controller(async () => 1);
        const r1 = fakeRes();
        await c.listAccounts(channel2Admin(), r1, '1');
        expect(r1.statusCode).toBe(403);
        const r2 = fakeRes();
        await c.listAccounts(channel2Admin(), r2, 'all');
        expect(r2.statusCode).toBe(200);
        expect(accounts.listAccounts).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: 2 }));
    });

    it('a SuperAdmin keeps every channel and no extra lookup', async () => {
        const { c, accounts } = controller(async () => 1);
        const r1 = fakeRes();
        await c.getAccount(superAdmin(), r1, '5');
        expect(r1.statusCode).toBe(200);
        expect(accounts.channelOfRecord).not.toHaveBeenCalled();
        const r2 = fakeRes();
        await c.listAccounts(superAdmin(), r2, 'all');
        expect(accounts.listAccounts).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: undefined }));
    });
});

describe('SettlementsController channel scoping', () => {
    function controller() {
        const settlements: any = {
            channelOfRecord: vi.fn(async () => 1),
            writeOffInvoice: vi.fn(async () => ({})),
            refundSettlement: vi.fn(async () => ({})),
            recordSettlement: vi.fn(async () => ({ duplicate: false })),
            listInvoices: vi.fn(async () => ({ items: [], total: 0 })),
            ledger: vi.fn(async () => ({ items: [] })),
        };
        const admins: any = { findOneByUserId: async () => null };
        return { c: new SettlementsController(settlements, {} as any, {} as any, admins), settlements };
    }

    it('404s write-off, refund, settlement and ledger on another channel', async () => {
        const { c, settlements } = controller();
        const r1 = fakeRes();
        await c.writeOff(channel2Admin(), r1, '7', {});
        expect(r1.statusCode).toBe(404);
        expect(settlements.writeOffInvoice).not.toHaveBeenCalled();
        const r2 = fakeRes();
        await c.refund(channel2Admin(), r2, '8', { amountMinor: 100 });
        expect(r2.statusCode).toBe(404);
        expect(settlements.refundSettlement).not.toHaveBeenCalled();
        const r3 = fakeRes();
        await c.record(channel2Admin(), r3, { accountId: 5, method: 'bank_transfer', amountMinor: 100 });
        expect(r3.statusCode).toBe(404);
        expect(settlements.recordSettlement).not.toHaveBeenCalled();
        const r4 = fakeRes();
        await c.ledger(channel2Admin(), r4, '5');
        expect(r4.statusCode).toBe(404);
        expect(settlements.ledger).not.toHaveBeenCalled();
    });

    it('invoice list is limited to the admin\'s channel (none given = theirs, another = 403)', async () => {
        const { c, settlements } = controller();
        const r1 = fakeRes();
        await c.invoices(channel2Admin(), r1, {});
        expect(settlements.listInvoices).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: 2 }));
        const r2 = fakeRes();
        await c.invoices(channel2Admin(), r2, { channelId: '1' });
        expect(r2.statusCode).toBe(403);
        const r3 = fakeRes();
        await c.invoices(superAdmin(), r3, {});
        expect(settlements.listInvoices).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: undefined }));
    });
});

describe('Dunning and loyalty admin routes', () => {
    it('a channel-restricted admin cannot start the all-channel dunning pass or preview another channel', async () => {
        const cron: any = { startNow: vi.fn(() => true), runNow: vi.fn() };
        const service: any = { previewEmail: vi.fn(async () => ({})), channelOfInvoice: async () => 1, sendManualReminder: vi.fn() };
        const c = new DunningController(service, cron, {} as any, { findOneByUserId: async () => null } as any);
        const r1 = fakeRes();
        await c.run(channel2Admin(), r1, {});
        expect(r1.statusCode).toBe(403);
        expect(cron.startNow).not.toHaveBeenCalled();
        const r2 = fakeRes();
        await c.preview(channel2Admin(), r2, 'statement', '1');
        expect(r2.statusCode).toBe(403);
        const r3 = fakeRes();
        await c.remind(channel2Admin(), r3, '7');
        expect(r3.statusCode).toBe(404);
        expect(service.sendManualReminder).not.toHaveBeenCalled();
    });

    it('loyalty config and adjustments of another channel are refused', async () => {
        const loyalty: any = { getConfig: vi.fn(async () => ({})), adjust: vi.fn(async () => ({})) };
        const c = new LoyaltyController(loyalty, {} as any, { findOneByUserId: async () => null } as any, {} as any);
        const r1 = fakeRes();
        await c.getConfig(channel2Admin(), r1, '1');
        expect(r1.statusCode).toBe(403);
        expect(loyalty.getConfig).not.toHaveBeenCalled();
        const r2 = fakeRes();
        await c.adjust(channel2Admin(), r2, '12', { points: 1000, channelId: 1 });
        expect(r2.statusCode).toBe(403);
        expect(loyalty.adjust).not.toHaveBeenCalled();
        const r3 = fakeRes();
        await c.getConfig(channel2Admin(), r3, undefined);
        expect(loyalty.getConfig).toHaveBeenCalledWith(2);
    });
});
