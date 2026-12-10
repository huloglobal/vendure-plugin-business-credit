// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { SettlementsService } from './settlements.service';

/**
 * Write-off and void used to run outside the per-account lock: two clicks (or
 * a write-off while a card payment was being allocated) both saw the invoice
 * open and both booked its balance, leaving the ledger with a spurious credit.
 */

function harness() {
    const invoice: any = {
        id: 7, accountId: 5, channelId: 1, invoiceNumber: 'INV-000007', status: 'open', amountMinor: 10000, lateFeeMinor: 0, paidMinor: 0,
        currencyCode: 'GBP', orderId: null, notes: null, issuedAt: new Date(), dueAt: new Date(), remindersSent: '[]',
    };
    const writes: string[] = [];
    const tick = () => new Promise(r => setTimeout(r, 1));
    const db = {
        async query(sql: string, params: any[] = []) {
            await tick();
            if (/^SELECT \* FROM business_credit_invoice WHERE id = \?/.test(sql)) return [{ ...invoice }];
            if (/FROM business_credit_account a/.test(sql)) return [{ id: 5, channelId: 1, customerId: 3, status: 'active', currencyCode: 'GBP' }];
            if (/^INSERT INTO business_credit_settlement/.test(sql)) { writes.push('settlement'); return { insertId: writes.length }; }
            if (/^\s*INSERT INTO business_credit_ledger/.test(sql)) { writes.push(`ledger:${params[3]}`); return { insertId: writes.length }; }
            if (/^UPDATE business_credit_invoice SET status = '(written_off|void)'/.test(sql)) { invoice.status = /written_off/.test(sql) ? 'written_off' : 'void'; return {}; }
            return [];
        },
    };
    // A real mutual-exclusion lock, like the cross-process DB lock.
    let chain: Promise<unknown> = Promise.resolve();
    const accounts: any = {
        withAccountLock: (_id: number, fn: () => Promise<unknown>) => {
            const run = chain.then(fn, fn);
            chain = run.catch(() => undefined);
            return run;
        },
        logEvent: async () => undefined,
    };
    const svc = new SettlementsService({} as any, { publish: async () => undefined } as any, accounts, {} as any);
    Object.defineProperty(svc, 'db', { get: () => db });
    return { svc, writes, invoice };
}

describe('write-off and void run under the account lock', () => {
    it('two simultaneous write-offs book the balance once', async () => {
        const { svc, writes } = harness();
        const results = await Promise.allSettled([svc.writeOffInvoice(7, 'bad debt', 'a'), svc.writeOffInvoice(7, 'bad debt', 'b')]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find(r => r.status === 'rejected') as PromiseRejectedResult;
        expect(rejected.reason?.code).toBe('invoice_not_open');
        expect(writes.filter(w => w === 'settlement')).toHaveLength(1);
        expect(writes.filter(w => w.startsWith('ledger:'))).toEqual(['ledger:-10000']);
    });

    it('a void and a write-off at the same time: only one of them happens', async () => {
        const { svc, writes } = harness();
        const results = await Promise.allSettled([svc.voidInvoice(7, null, 'a'), svc.writeOffInvoice(7, null, 'b')]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(writes.filter(w => w.startsWith('ledger:'))).toHaveLength(1);
    });
});
