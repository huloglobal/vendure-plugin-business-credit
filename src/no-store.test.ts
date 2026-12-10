// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { LoyaltyController } from './loyalty/loyalty.controller';
import { LoyaltyError } from './loyalty/types';
import { SettlementsController } from './settlements/settlements.controller';
import { SettlementsError } from './settlements/types';

/**
 * The admin downloads must tell every cache not to keep them: Cloudflare
 * caches `.csv` by extension, even on an authenticated 200, and would hand
 * one admin's export to the next caller of the same URL.
 */

/** Just enough of an Express response to see what a handler answered. */
function fakeRes() {
    const headers: Record<string, string> = {};
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        setHeader(name: string, value: string | number) { headers[name.toLowerCase()] = String(value); return res; },
        getHeader(name: string) { return headers[name.toLowerCase()]; },
        status(code: number) { res.statusCode = code; return res; },
        type(type: string) { headers['content-type'] = type; return res; },
        json(body: unknown) { res.body = body; return res; },
        send(body: unknown) { res.body = body; return res; },
    };
    return { res, headers };
}

/** An admin's request context; `allowed: false` is an administrator without ReadCustomer. */
const ctx = (allowed = true): any => ({
    channelId: 1, activeUserId: 1, userHasPermissions: () => allowed,
    session: { apiType: 'admin', user: { channelPermissions: [{ id: 1, code: '__default_channel__', permissions: allowed ? ['ReadCustomer', 'UpdateCustomer'] : [] }] } },
});

function settlementsController(exportCsv: () => Promise<string> = async () => 'id,invoiceNumber\r\n1,INV-000001') {
    return new SettlementsController(
        { exportCsv } as any,
        {
            statement: async () => ({ account: { channelId: 1 } }),
            renderStatementHtml: () => '<!doctype html><title>Statement BC-000007</title>',
        } as any,
        { getConfig: async () => null } as any,
        {} as any,
    );
}

function loyaltyController(exportCsv: () => Promise<string> = async () => 'customerId,points\r\n7,120') {
    return new LoyaltyController({ exportCsv } as any, {} as any, {} as any, {} as any);
}

describe('GET /business-credit/export/:kind.csv', () => {
    it('sends the CSV with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await settlementsController().exportCsv(ctx(), res, 'invoices', {});
        expect(res.statusCode).toBe(200);
        expect(headers['content-type']).toMatch(/^text\/csv/);
        expect(res.body).toContain('INV-000001');
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it on the refusals too (no permission, no licence)', async () => {
        const forbidden = fakeRes();
        await settlementsController().exportCsv(ctx(false), forbidden.res, 'invoices', {});
        expect(forbidden.res.statusCode).toBe(403);
        expect(forbidden.headers['cache-control']).toBe('private, no-store');

        const unlicensed = fakeRes();
        const locked = async (): Promise<string> => { throw new SettlementsError('licence_required', 'exports needs a licence', 402, { feature: 'exports' }); };
        await settlementsController(locked).exportCsv(ctx(), unlicensed.res, 'settlements', {});
        expect(unlicensed.res.statusCode).toBe(402);
        expect(unlicensed.headers['cache-control']).toBe('private, no-store');
    });
});

describe('GET /business-credit/accounts/:id/statement.html', () => {
    it('sends the printable statement with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await settlementsController().statementHtml(ctx(), res, '7', '2026-10-01', '2026-10-31');
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('Statement BC-000007');
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it when the admin may not read customers', async () => {
        const { res, headers } = fakeRes();
        await settlementsController().statementHtml(ctx(false), res, '7');
        expect(res.statusCode).toBe(403);
        expect(headers['cache-control']).toBe('private, no-store');
    });
});

describe('GET /business-credit/loyalty/export.csv', () => {
    it('sends the CSV with Cache-Control: private, no-store', async () => {
        const { res, headers } = fakeRes();
        await loyaltyController().exportCsv(ctx(), res, { kind: 'accounts' });
        expect(res.statusCode).toBe(200);
        expect(headers['content-type']).toMatch(/^text\/csv/);
        expect(headers['content-disposition']).toMatch(/loyalty-accounts-/);
        expect(headers['cache-control']).toBe('private, no-store');
    });

    it('sends it on the refusals too (no permission, no licence)', async () => {
        const forbidden = fakeRes();
        await loyaltyController().exportCsv(ctx(false), forbidden.res, { kind: 'transactions' });
        expect(forbidden.res.statusCode).toBe(403);
        expect(forbidden.headers['cache-control']).toBe('private, no-store');

        const unlicensed = fakeRes();
        const locked = async (): Promise<string> => { throw new LoyaltyError(402, 'licence_required', 'CSV exports need a licence', { feature: 'exports' }); };
        await loyaltyController(locked).exportCsv(ctx(), unlicensed.res, { kind: 'transactions' });
        expect(unlicensed.res.statusCode).toBe(402);
        expect(unlicensed.headers['cache-control']).toBe('private, no-store');
    });
});
