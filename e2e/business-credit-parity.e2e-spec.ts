// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { mergeConfig, TransactionalConnection } from '@vendure/core';
import { createTestEnvironment, registerInitializer, MysqlInitializer, testConfig } from '@vendure/testing';
import gql from 'graphql-tag';
import { initialData } from '../../../e2e-shared/initial-data';
import { BusinessCreditPlugin } from '../src/plugin';
import { configureBusinessCredit } from '../src/runtime';
import { MailerService } from '../src/dunning';
import { BusinessCreditService } from '../src/business-credit.service';
import { LoyaltyService } from '../src/loyalty/loyalty.service';
import { rateLimiter } from '../src/rate-limit';

/**
 * 0.5.0 parity wave (WordPress → Vendure): invoices raised by hand, the
 * one-click reminder, the free storefront application and one-invoice pay
 * link, rate limits, the premium weekly report / checklist, and loyalty on
 * invoices. Real MariaDB, own database; SKIPPED unless creds are set:
 *   FP_E2E_DB_HOST FP_E2E_DB_PORT FP_E2E_DB_USER FP_E2E_DB_PASS
 */
const DB = process.env.FP_E2E_DB_HOST
    ? {
          host: process.env.FP_E2E_DB_HOST,
          port: Number(process.env.FP_E2E_DB_PORT || 3306),
          username: process.env.FP_E2E_DB_USER || 'root',
          password: process.env.FP_E2E_DB_PASS || '',
      }
    : null;

const PORT = Number(process.env.BC3_E2E_PORT || 3171);
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'bc-parity-pass-123';
const OWNER_EMAIL = 'owner@parity-e2e.test';
const VIEWER_EMAIL = 'viewer@parity-e2e.test';
const APPLICANT_EMAIL = 'applicant@parity-e2e.test';
const run = DB ? describe : describe.skip;

interface SentMail { from: string; to: string; subject: string; text: string; html?: string }

run('@huloglobal/vendure-plugin-business-credit 0.5.0 parity (MariaDB)', () => {
    registerInitializer('mysql', new MysqlInitializer());

    const config = mergeConfig(testConfig, {
        apiOptions: { port: PORT },
        dbConnectionOptions: {
            type: 'mysql' as const,
            host: DB!.host, port: DB!.port, username: DB!.username, password: DB!.password,
            database: 'hulo_e2e_bc_parity',
            synchronize: true,
        },
        plugins: [BusinessCreditPlugin.init({ publicBaseUrl: BASE, crons: { enabled: false } })],
    });
    const { server, adminClient, shopClient } = createTestEnvironment(config);

    const raw = () => (server as any).app.get(TransactionalConnection).rawConnection as { query(sql: string, params?: any[]): Promise<any> };
    const num = (id: string | number) => Number(String(id).replace(/^T_/, ''));
    const sent: SentMail[] = [];
    let premiumOn = false;

    beforeAll(async () => {
        await server.init({ initialData, productsCsvPath: '', customerCount: 0 } as any);
        configureBusinessCredit({ hasPremiumAccess: () => premiumOn });
        ((server as any).app.get(MailerService) as MailerService).setSender(async m => { sent.push(m as any); });
        await adminClient.asSuperAdmin();
    }, 120_000);

    afterAll(async () => {
        await server.destroy();
    });

    type Method = 'GET' | 'POST' | 'DELETE';
    async function rest(token: string | undefined, method: Method, path: string, body?: unknown): Promise<{ status: number; body: any; text: string; headers: Headers }> {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await fetch(`${BASE}/business-credit/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        return { status: res.status, body: json, text, headers: res.headers };
    }
    const admin = (method: Method, path: string, body?: unknown) => rest(adminClient.getAuthToken(), method, path, body);
    const mine = (method: Method, path: string, body?: unknown) => rest(shopClient.getAuthToken(), method, `my/${path}`, body);

    async function waitFor<T>(fn: () => T | null | undefined | Promise<T | null | undefined>, label: string, ms = 8_000): Promise<T> {
        const end = Date.now() + ms;
        for (;;) {
            const v = await fn();
            if (v) return v as T;
            if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
            await new Promise(r => setTimeout(r, 100));
        }
    }
    const mailAfter = (from: number, re: RegExp) => waitFor(() => sent.slice(from).find(m => re.test(m.subject)), `email matching ${re}`);
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    const customerIds: Record<string, number> = {};
    let accountId: number;

    async function createCustomer(email: string, firstName: string, lastName: string): Promise<number> {
        await adminClient.asSuperAdmin();
        const { createCustomer } = await adminClient.query(gql`mutation ($input: CreateCustomerInput!, $password: String) {
            createCustomer(input: $input, password: $password) { ... on Customer { id } ... on ErrorResult { errorCode message } }
        }`, { input: { emailAddress: email, firstName, lastName }, password: PASSWORD });
        if (!createCustomer.id) throw new Error(`createCustomer(${email}) failed: ${JSON.stringify(createCustomer)}`);
        customerIds[email] = num(createCustomer.id);
        return customerIds[email];
    }
    const signIn = (email: string) => shopClient.asUserWithCredentials(email, PASSWORD);
    const account = async () => (await admin('GET', `accounts/${accountId}`)).body.account;

    it('setup: an admin opens an account (limit 1,000.00) and adds a viewer — admin-added members are free', async () => {
        for (const [email, first, last] of [[OWNER_EMAIL, 'Olga', 'Owner'], [VIEWER_EMAIL, 'Vic', 'Viewer'], [APPLICANT_EMAIL, 'Ann', 'Applicant']]) {
            await createCustomer(email, first, last);
        }
        await admin('POST', 'config', { businessName: 'Parity Ltd', notifyEmail: 'desk@parity-e2e.test', defaultTermsDays: 30 });
        const created = await admin('POST', 'accounts', { customerId: customerIds[OWNER_EMAIL], creditLimitMinor: 100000, termsDays: 30, companyName: 'Parity Co' });
        expect(created.status).toBe(201);
        accountId = created.body.account.id;
        premiumOn = false;
        const member = await admin('POST', `accounts/${accountId}/members`, { email: VIEWER_EMAIL, role: 'viewer' });
        expect(member.status).toBe(201);
        expect(member.body.member.status).toBe('active');
    });

    // ── Invoices raised by hand ─────────────────────────────────────────
    let manual1: any;

    it('free tier: an admin raises an invoice with lines and no order; it counts against the limit and is e-mailed with its lines', async () => {
        premiumOn = false;
        const before = sent.length;
        const r = await admin('POST', `accounts/${accountId}/invoices`, {
            lines: [
                { description: 'Consulting day', quantity: 2, unitPriceMinor: 15000 },
                { description: 'Travel', quantity: 1, unitPriceMinor: 5000 },
            ],
            purchaseOrder: 'PO-PAR-1', termsDays: 14, notes: 'internal only',
        });
        expect(r.status).toBe(201);
        manual1 = r.body.invoice;
        expect(manual1).toMatchObject({ orderId: null, source: 'manual', amountMinor: 35000, paidMinor: 0, status: 'open', purchaseOrder: 'PO-PAR-1' });
        expect(manual1.lines).toEqual([
            { description: 'Consulting day', quantity: 2, unitPriceMinor: 15000, totalMinor: 30000 },
            { description: 'Travel', quantity: 1, unitPriceMinor: 5000, totalMinor: 5000 },
        ]);
        const days = (new Date(manual1.dueAt).getTime() - new Date(manual1.issuedAt).getTime()) / 86_400_000;
        // Terms of 14 days (the due date runs to the end of the 14th day, as for order invoices).
        expect(days).toBeGreaterThan(13.9);
        expect(days).toBeLessThan(15.01);

        const acc = await account();
        expect(acc.exposureMinor).toBe(35000);
        expect(acc.availableMinor).toBe(65000);

        const [ledger] = await raw().query(`SELECT kind, amountMinor, orderId FROM business_credit_ledger WHERE invoiceId = ?`, [manual1.id]);
        expect(ledger).toMatchObject({ kind: 'charge', orderId: null });
        expect(Number(ledger.amountMinor)).toBe(35000);

        const mail = await mailAfter(before, new RegExp(`Invoice ${manual1.invoiceNumber}`));
        expect(mail.to).toBe(OWNER_EMAIL);
        expect(mail.text).toContain('We have raised the invoice below on your credit account.');
        expect(mail.text).toMatch(/Consulting day — 2 × \S+150\.00 = \S+300\.00/);
        expect(mail.text).toContain('Purchase order: PO-PAR-1');
        expect(mail.text).not.toContain('internal only');

        // The customer sees it, with its lines, but not the internal note.
        await signIn(OWNER_EMAIL);
        const mineInv = await mine('GET', `invoices/${manual1.id}`);
        expect(mineInv.status).toBe(200);
        expect(mineInv.body.invoice.lines).toHaveLength(2);
        expect(mineInv.body.invoice.notes).toBeUndefined();
    });

    it('bad lines are refused (400) and nothing is raised', async () => {
        const bad = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'Widget', quantity: 'two', unitPriceMinor: 100 }] });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_line');
        const none = await admin('POST', `accounts/${accountId}/invoices`, { lines: [] });
        expect(none.body.error).toBe('no_lines');
        expect((await account()).openInvoiceCount).toBe(1);
    });

    it('over the limit is refused like an order (402, overridable); the override raises it and is audited; a suspended account is never invoiced', async () => {
        const over = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'Big job', quantity: 1, unitPriceMinor: 70000 }] });
        expect(over.status).toBe(402);
        expect(over.body).toMatchObject({ error: 'over_limit', overridable: true, availableMinor: 65000, amountMinor: 70000 });

        const before = sent.length;
        const forced = await admin('POST', `accounts/${accountId}/invoices`, {
            lines: [{ description: 'Big job', quantity: 1, unitPriceMinor: 70000 }], overrideLimit: true, sendEmail: false,
        });
        expect(forced.status).toBe(201);
        expect(forced.body.overridden).toBe('over_limit');
        const acc = await account();
        expect(acc.exposureMinor).toBe(105000);
        expect(acc.availableMinor).toBe(0);
        const events = (await admin('GET', `accounts/${accountId}/events?limit=20`)).body;
        const issued = (events.items || events.events || events).find((e: any) => e.type === 'invoice.issued' && e.payload?.invoiceId === forced.body.invoice.id);
        expect(issued.payload).toMatchObject({ source: 'manual', overridden: 'over_limit', sendEmail: false });
        await sleep(400);
        expect(sent.slice(before).some(m => m.subject.includes(forced.body.invoice.invoiceNumber))).toBe(false);

        // Void it again (not paid) — exposure falls back.
        const voided = await admin('POST', `invoices/${forced.body.invoice.id}/void`, { note: 'raised in error' });
        expect(voided.body.ok).toBe(true);
        expect((await account()).exposureMinor).toBe(35000);

        await admin('POST', `accounts/${accountId}/status`, { status: 'suspended', reason: 'test' });
        const susp = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'X', quantity: 1, unitPriceMinor: 100 }], overrideLimit: true });
        expect(susp.status).toBe(409);
        expect(susp.body.error).toBe('suspended');
        await admin('POST', `accounts/${accountId}/status`, { status: 'active', reason: 'test over' });
    });

    // ── One-click reminder ─────────────────────────────────────────────
    it('free tier: Remind e-mails a reminder now, refuses a second within a minute, leaves the schedule alone', async () => {
        premiumOn = false;
        const before = sent.length;
        const r = await admin('POST', `invoices/${manual1.id}/remind`);
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ ok: true, kind: 'reminder_before', to: OWNER_EMAIL, invoiceId: manual1.id, amountMinor: 35000 });
        const mail = await mailAfter(before, /is due on/);
        expect(mail.text).toContain(manual1.invoiceNumber);
        // 0.6.0 layout: heading, accent bar, info box, button; the text part is sent too.
        expect(mail.html).toContain(`Invoice ${manual1.invoiceNumber} is due on`);
        expect(mail.html).toContain('border-bottom:3px solid #155dfc');
        expect(mail.html).toContain('>View and pay invoice</a>');
        expect(mail.html).not.toMatch(/<style/i);
        expect(mail.text).not.toMatch(/<[a-z]/i);
        const again = await admin('POST', `invoices/${manual1.id}/remind`);
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('recently_reminded');
        const [row] = await raw().query(`SELECT remindersSent, lastReminderAt FROM business_credit_invoice WHERE id = ?`, [manual1.id]);
        expect(JSON.parse(row.remindersSent)).toEqual([]);
        expect(row.lastReminderAt).toBeTruthy();

        // An overdue invoice gets the overdue wording.
        await raw().query(`UPDATE business_credit_invoice SET dueAt = DATE_SUB(NOW(3), INTERVAL 10 DAY), lastReminderAt = NULL WHERE id = ?`, [manual1.id]);
        const overdue = await admin('POST', `invoices/${manual1.id}/remind`);
        expect(overdue.body.kind).toBe('reminder_overdue');
        await raw().query(`UPDATE business_credit_invoice SET dueAt = DATE_ADD(NOW(3), INTERVAL 14 DAY), status = 'open' WHERE id = ?`, [manual1.id]);

        const missing = await admin('POST', 'invoices/999999/remind');
        expect(missing.status).toBe(404);
        // Shop sessions cannot use the admin route.
        await signIn(OWNER_EMAIL);
        const shopTry = await rest(shopClient.getAuthToken(), 'POST', `invoices/${manual1.id}/remind`);
        expect(shopTry.status).toBe(403);
    });

    // ── Free: one-invoice pay link; several invoices stay premium ───────
    it('free tier: a pay link for one invoice is not licence-gated (it fails only on the missing Stripe key); several invoices need a licence', async () => {
        premiumOn = false;
        const second = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'Small job', quantity: 1, unitPriceMinor: 2000 }], sendEmail: false });
        expect(second.status).toBe(201);
        const one = await admin('POST', `invoices/${manual1.id}/pay-link`, {});
        expect(one.status).toBe(409);
        expect(one.body.error).toBe('stripe_not_configured');
        const many = await admin('POST', `invoices/${manual1.id}/pay-link`, { invoiceIds: [second.body.invoice.id] });
        expect(many.status).toBe(402);
        expect(many.body.feature).toBe('card_pay_links');

        await signIn(OWNER_EMAIL);
        const list = await mine('GET', 'invoices?status=open_any');
        expect(list.body).toMatchObject({ cardPayLinks: true, multiInvoicePayLinks: false });
        const shopOne = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id], successUrl: `${BASE}/ok`, cancelUrl: `${BASE}/no` });
        expect(shopOne.status).toBe(409);
        expect(shopOne.body.error).toBe('stripe_not_configured');
        const shopMany = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id, second.body.invoice.id], successUrl: `${BASE}/ok`, cancelUrl: `${BASE}/no` });
        expect(shopMany.status).toBe(402);

        // 0.6.0: return URLs are optional (default: the storefront's credit page); non-http(s) URLs are refused.
        const noUrls = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id] });
        expect(noUrls.status).toBe(409);
        expect(noUrls.body.error).toBe('stripe_not_configured');
        const badUrl = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id], successUrl: 'javascript:alert(1)' });
        expect(badUrl.status).toBe(400);
        expect(badUrl.body.error).toBe('invalid_url');
        // 20 pay links / top-ups per 10 minutes per customer.
        let limited: any = null;
        for (let i = 0; i < 25 && !limited; i++) {
            const r = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id] });
            if (r.status === 429) limited = r;
        }
        expect(limited?.body.error).toBe('rate_limited');
        expect(limited?.body.retryAfterSeconds).toBeGreaterThan(0);
        rateLimiter.reset();

        // Viewers cannot pay.
        await signIn(VIEWER_EMAIL);
        const viewer = await mine('POST', 'invoices/pay-link', { invoiceIds: [manual1.id], successUrl: `${BASE}/ok`, cancelUrl: `${BASE}/no` });
        expect(viewer.status).toBe(403);
        await admin('POST', `invoices/${second.body.invoice.id}/void`, {});
    });

    // ── Free storefront applications + rate limit ───────────────────────
    it('free tier: a customer applies from the storefront; the sixth try within an hour is rate-limited (429 + Retry-After)', async () => {
        premiumOn = false;
        await signIn(APPLICANT_EMAIL);
        const acc = await mine('GET', 'account');
        expect(acc.body.canApply).toBe(true);
        const first = await mine('POST', 'apply', { companyName: 'Applicant Ltd', requestedLimitMinor: 50000 });
        expect(first.status).toBe(201);
        expect(first.body.application.status).toBe('pending');
        expect(first.body.autoApproved).toBe(false);
        const statuses: number[] = [];
        for (let i = 0; i < 5; i++) statuses.push((await mine('POST', 'apply', { companyName: 'Applicant Ltd' })).status);
        expect(statuses.slice(0, 4)).toEqual([409, 409, 409, 409]);
        expect(statuses[4]).toBe(429);
        const limited = await mine('POST', 'apply', { companyName: 'Applicant Ltd' });
        expect(limited.status).toBe(429);
        expect(limited.body.error).toBe('rate_limited');
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('the public invitation lookup is rate-limited per IP (30 a minute)', async () => {
        const statuses: number[] = [];
        for (let i = 0; i < 31; i++) {
            const token = (i.toString(16).padStart(2, '0')).repeat(32);
            statuses.push((await rest(undefined, 'GET', `invitations/${token}`)).status);
        }
        expect(statuses.slice(0, 30).every(s => s === 404)).toBe(true);
        expect(statuses[30]).toBe(429);
    });

    // ── Weekly report + setup checklist are premium ─────────────────────
    it('free tier: the weekly report and setup checklist are locked (402); settings still read, marked locked; the scheduler sends nothing', async () => {
        premiumOn = false;
        expect((await admin('GET', 'setup')).status).toBe(402);
        expect((await admin('GET', 'digest/preview')).status).toBe(402);
        const test = await admin('POST', 'digest/send-test', { to: 'me@parity-e2e.test' });
        expect(test.status).toBe(402);
        expect(test.body.feature).toBe('weekly_report');
        expect((await admin('POST', 'digest/settings', { enabled: false })).status).toBe(402);
        const settings = await admin('GET', 'digest/settings');
        expect(settings.status).toBe(200);
        expect(settings.body).toMatchObject({ locked: true, premium: false, enabled: true });
        const svc = (server as any).app.get(BusinessCreditService) as BusinessCreditService;
        const before = sent.length;
        // Far in the future so the report would be due.
        expect(await svc.gatedDigestTick(new Date(Date.now() + 30 * 86_400_000))).toBe(false);
        expect(sent.length).toBe(before);
        const meta = await admin('GET', 'meta');
        expect(meta.body.tier).toBe('free');
    });

    it('licensed: setup and the report preview answer; the scheduler sends the report when due', async () => {
        premiumOn = true;
        const setup = await admin('GET', 'setup');
        expect(setup.status).toBe(200);
        expect(Array.isArray(setup.body.items)).toBe(true);
        const preview = await admin('GET', 'digest/preview');
        expect(preview.status).toBe(200);
        expect(preview.text).toContain('Business Credit');
        const svc = (server as any).app.get(BusinessCreditService) as BusinessCreditService;
        const before = sent.length;
        expect(await svc.gatedDigestTick(new Date(Date.now() + 30 * 86_400_000))).toBe(true);
        expect(sent.length).toBe(before + 1);
    });

    // ── Loyalty on invoices (premium) ───────────────────────────────────
    let manual2: any;

    it('licensed: an invoice raised by hand earns points once it is paid in full (once, on its amount)', async () => {
        premiumOn = true;
        const cfg = await admin('POST', 'loyalty/config', { enabled: true, earnPointsPer100Minor: 1, redeemValueMinorPerPoint: 10, minRedeemPoints: 1, maxRedeemPercent: 50, expiryMonths: 12 });
        expect(cfg.status).toBe(200);
        const r = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'Annual service', quantity: 1, unitPriceMinor: 20000 }], sendEmail: false });
        expect(r.status).toBe(201);
        manual2 = r.body.invoice;
        const paid = await admin('POST', 'settlements', {
            accountId, method: 'bank_transfer', amountMinor: 20000, reference: 'BACS-1', allocations: [{ invoiceId: manual2.id, amountMinor: 20000 }],
        });
        expect(paid.status).toBe(201);
        expect(paid.body.paidInvoiceIds).toEqual([manual2.id]);
        const earn = await waitFor(async () => {
            const rows = await raw().query(`SELECT * FROM business_credit_loyalty_tx WHERE invoiceId = ? AND kind = 'earn'`, [manual2.id]);
            return rows[0];
        }, 'earn row for the manual invoice');
        expect(Number(earn.points)).toBe(200); // 20000 minor × 1 point per 100 minor
        expect(Number(earn.customerId)).toBe(customerIds[OWNER_EMAIL]);
        // Not earned twice (a second invoice.paid for the same invoice is ignored).
        const svc = (server as any).app.get(LoyaltyService) as LoyaltyService;
        const again = await svc.earnForInvoice(manual2.id);
        expect(again.reason).toBe('already_earned');
        await signIn(OWNER_EMAIL);
        const summary = await rest(shopClient.getAuthToken(), 'GET', 'my/loyalty');
        expect(summary.body.balancePoints).toBe(200);
    });

    it('licensed: the customer spends points against an open invoice — a credit note on it; the cap applies to the balance; viewers cannot', async () => {
        premiumOn = true;
        await signIn(OWNER_EMAIL);
        const offer = await rest(shopClient.getAuthToken(), 'GET', `my/loyalty/invoices/${manual1.id}`);
        expect(offer.status).toBe(200);
        // balance 35000, 50% cap = 17500 = 1750 points, but only 200 held.
        expect(offer.body).toMatchObject({ enabled: true, balancePoints: 200, balanceMinor: 35000, maxPoints: 200 });
        const tooMany = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: manual1.id, points: 500 });
        expect(tooMany.status).toBe(400);
        expect(tooMany.body.error).toBe('insufficient_points');

        const ok = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: manual1.id, points: 150 });
        expect(ok.status).toBe(200);
        expect(ok.body).toMatchObject({ ok: true, invoiceId: manual1.id, pointsRedeemed: 150, valueMinor: 1500, balanceMinor: 33500, balancePoints: 50 });
        const [s] = await raw().query(`SELECT method, amountMinor, allocations FROM business_credit_settlement WHERE id = ?`, [ok.body.settlementId]);
        expect(s.method).toBe('credit_note');
        expect(Number(s.amountMinor)).toBe(1500);
        expect(JSON.parse(s.allocations)).toEqual([{ invoiceId: manual1.id, amountMinor: 1500 }]);
        const [tx] = await raw().query(`SELECT kind, points, valueMinor, status FROM business_credit_loyalty_tx WHERE invoiceId = ? AND kind = 'redeem'`, [manual1.id]);
        expect(tx).toMatchObject({ kind: 'redeem', status: 'final' });
        expect(Number(tx.points)).toBe(-150);
        expect((await account()).exposureMinor).toBe(33500);

        // Someone else's invoice id → 404; a paid invoice → 409.
        const paid = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: manual2.id, points: 10 });
        expect(paid.status).toBe(409);
        expect(paid.body.error).toBe('invoice_not_open');
        const nope = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: 999999, points: 10 });
        expect(nope.status).toBe(404);

        await signIn(VIEWER_EMAIL);
        const viewer = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: manual1.id, points: 10 });
        expect(viewer.status).toBe(403);
    });

    it('free tier: redeeming against an invoice needs a licence (402), and paid manual invoices earn nothing', async () => {
        premiumOn = false;
        await signIn(OWNER_EMAIL);
        const locked = await rest(shopClient.getAuthToken(), 'POST', 'my/loyalty/redeem-invoice', { invoiceId: manual1.id, points: 10 });
        expect(locked.status).toBe(402);
        const r = await admin('POST', `accounts/${accountId}/invoices`, { lines: [{ description: 'Free-tier job', quantity: 1, unitPriceMinor: 1000 }], sendEmail: false });
        await admin('POST', 'settlements', { accountId, method: 'cash', amountMinor: 1000, allocations: [{ invoiceId: r.body.invoice.id, amountMinor: 1000 }] });
        await sleep(500);
        const rows = await raw().query(`SELECT id FROM business_credit_loyalty_tx WHERE invoiceId = ? AND kind = 'earn'`, [r.body.invoice.id]);
        expect(rows).toHaveLength(0);
    });

    it('licensed: colleague invitations from the storefront are rate-limited (5 an hour per account)', async () => {
        premiumOn = true;
        await signIn(OWNER_EMAIL);
        const statuses: number[] = [];
        for (let i = 0; i < 6; i++) statuses.push((await mine('POST', 'members', { email: `nobody${i}@parity-e2e.test`, role: 'buyer' })).status);
        expect(statuses.slice(0, 5)).toEqual([404, 404, 404, 404, 404]); // not registered customers
        expect(statuses[5]).toBe(429);
    });
});
