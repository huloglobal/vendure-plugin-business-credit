// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { AccountRegistrationEvent, EventBus, mergeConfig, TransactionalConnection } from '@vendure/core';
import { createTestEnvironment, testConfig } from '@vendure/testing';
import gql from 'graphql-tag';
import { initialData } from '../../../e2e-shared/initial-data';
import { e2eDatabase } from '../../../e2e-shared/db';
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { BusinessCreditPlugin } from '../src/plugin';
import { configureBusinessCredit } from '../src/runtime';
import { AccountsService } from '../src/accounts';
import { MailerService } from '../src/dunning';
import { buildStripeSignatureHeader } from '../src/stripe-signature';

/**
 * Runs against a real MariaDB (same dialect as production). SKIPPED unless
 * creds are provided via env, so it never fails on a machine without a DB:
 *   FP_E2E_DB_HOST FP_E2E_DB_PORT FP_E2E_DB_USER FP_E2E_DB_PASS
 */
const DB = e2eDatabase({ legacyPrefix: 'FP' });

const PORT = 3068;
const BASE = `http://localhost:${PORT}`;
const WEBHOOK_SECRET = 'whsec_e2e';
const CUSTOMER_EMAIL = 'buyer@acme-e2e.test';
const CUSTOMER_PASSWORD = 'bc-e2e-pass-123';
const SECOND_EMAIL = 'second@acme-e2e.test';
const run = DB.describe;

interface SentMail { from: string; to: string; replyTo?: string; subject: string; text: string; html?: string }

run(`@huloglobal/vendure-plugin-business-credit (${DB.label})`, () => {
    const config = mergeConfig(testConfig, {
        apiOptions: { port: PORT },
        dbConnectionOptions: DB.dbConnectionOptions,
        plugins: [
            BusinessCreditPlugin.init({
                publicBaseUrl: BASE,
                stripeWebhookSecret: WEBHOOK_SECRET,
                crons: { enabled: false },
            }),
        ],
    });
    const { server, adminClient, shopClient } = createTestEnvironment(config);

    // Through the SDK's dialect adapter, like the plugins' own SQL: unchanged on MariaDB / MySQL, translated on Postgres.
    const raw = () => adapterFor((server as any).app.get(TransactionalConnection).rawConnection) as { query(sql: string, params?: any[], opts?: any): Promise<any> };
    const num = (id: string | number) => Number(String(id).replace(/^T_/, ''));
    /** Every email the plugin tried to send (SMTP replaced by a stub). */
    const sent: SentMail[] = [];

    beforeAll(async () => {
        await server.init({ initialData, productsCsvPath: '', customerCount: 0 } as any);
        // No licence in CI: unlock the premium paths the way a licence would,
        // so storefront applications, reminders, fees, auto-suspend, the
        // Stripe webhook and exports are exercised.
        configureBusinessCredit({ hasPremiumAccess: () => true });
        ((server as any).app.get(MailerService) as MailerService).setSender(async m => { sent.push(m); });
        await adminClient.asSuperAdmin();
    }, 120_000);

    afterAll(async () => {
        await server.destroy();
    });

    // ── Helpers ────────────────────────────────────────────────────────
    /** Runs a shop mutation and names it in any thrown error. */
    async function shop(label: string, doc: any, vars?: any): Promise<any> {
        try { return await shopClient.query(doc, vars); }
        catch (e: any) { throw new Error(`${label}: ${e?.message || e}`); }
    }

    async function rest(token: string | undefined, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: any; text: string; headers: Headers }> {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (token) headers.authorization = `Bearer ${token}`;
        const res = await fetch(`${BASE}/business-credit/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch { json = null; }
        return { status: res.status, body: json, text, headers: res.headers };
    }
    const admin = (method: 'GET' | 'POST', path: string, body?: unknown) => rest(adminClient.getAuthToken(), method, path, body);
    const mine = (method: 'GET' | 'POST', path: string, body?: unknown) => rest(shopClient.getAuthToken(), method, `my/${path}`, body);

    async function waitFor<T>(fn: () => T | null | undefined | Promise<T | null | undefined>, label: string, ms = 8_000): Promise<T> {
        const end = Date.now() + ms;
        for (;;) {
            const v = await fn();
            if (v) return v as T;
            if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
            await new Promise(r => setTimeout(r, 100));
        }
    }
    const mail = (re: RegExp) => waitFor(() => sent.find(m => re.test(m.subject)), `email matching ${re}`);

    /** `YYYY-MM-DD HH:MM:SS.mmm` UTC — the format the plugin writes DATETIME(3) columns with. */
    const sqlDate = (d: Date) => d.toISOString().slice(0, 23).replace('T', ' ');
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

    let variant12000: string;
    let variant40000: string;
    let shippingId: string;
    let customerId: number;
    let accountId: number;
    let orderAId: number;
    let orderAPaymentId: string;
    let invoice1Id: number;
    let invoice2Id: number;
    /** The channel's currency (the test channel is USD; the plugin follows the channel). */
    let currency = 'GBP';

    /** One-off catalogue + the Pay-on-Account payment method with its eligibility checker. */
    async function ensureCatalogue() {
        await adminClient.asSuperAdmin();
        const { taxCategories } = await adminClient.query(gql`{ taxCategories { items { id isDefault } } }`);
        if (!taxCategories.items.length) {
            await adminClient.query(gql`mutation { createTaxCategory(input: { name: "Standard", isDefault: true }) { id } }`);
        }
        /** A single-variant product per price point (variants of one product need option groups). */
        const product = async (slug: string, sku: string, price: number): Promise<string> => {
            const { products } = await adminClient.query(gql`query ($slug: String!) { products(options: { filter: { slug: { eq: $slug } } }) { items { id variants { id } } } }`, { slug });
            const existing = products.items[0]?.variants?.[0]?.id;
            if (existing) return existing;
            const { createProduct } = await adminClient.query(gql`mutation ($slug: String!) {
                createProduct(input: { enabled: true, translations: [{ languageCode: en, name: $slug, slug: $slug, description: "" }] }) { id }
            }`, { slug });
            const { createProductVariants } = await adminClient.query(gql`mutation ($productId: ID!, $sku: String!, $price: Money!) {
                createProductVariants(input: [{ productId: $productId, sku: $sku, price: $price, trackInventory: FALSE, stockOnHand: 1000, translations: [{ languageCode: en, name: $sku }] }]) { id }
            }`, { productId: createProduct.id, sku, price });
            return createProductVariants[0].id;
        };
        variant12000 = await product('bc-goods-120', 'BC-12000', 12000);
        variant40000 = await product('bc-goods-400', 'BC-40000', 40000);

        const { shippingMethods } = await adminClient.query(gql`{ shippingMethods { items { id code } } }`);
        shippingId = shippingMethods.items.find((m: any) => m.code === 'bc-e2e-ship')?.id;
        if (!shippingId) {
            const { createShippingMethod } = await adminClient.query(gql`mutation {
                createShippingMethod(input: {
                    code: "bc-e2e-ship", fulfillmentHandler: "manual-fulfillment",
                    checker: { code: "default-shipping-eligibility-checker", arguments: [{ name: "orderMinimum", value: "0" }] },
                    calculator: { code: "default-shipping-calculator", arguments: [{ name: "rate", value: "0" }, { name: "includesTax", value: "auto" }, { name: "taxRate", value: "0" }] },
                    translations: [{ languageCode: en, name: "E2E delivery" }]
                }) { id }
            }`);
            shippingId = createShippingMethod.id;
        }
        const { paymentMethods } = await adminClient.query(gql`{ paymentMethods { items { id code } } }`);
        if (!paymentMethods.items.some((m: any) => m.code === 'business-credit')) {
            await adminClient.query(gql`mutation {
                createPaymentMethod(input: {
                    code: "business-credit", enabled: true,
                    translations: [{ languageCode: en, name: "Pay on account" }],
                    handler: { code: "business-credit", arguments: [] },
                    checker: { code: "business-credit-eligibility", arguments: [{ name: "minOrderMinor", value: "0" }] }
                }) { id }
            }`);
        }
    }

    /** Fresh cart for the signed-in customer, taken to the state before payment. */
    async function startOrder(variantId: string, opts: { arrange?: boolean } = {}): Promise<{ id: string; code: string; totalWithTax: number }> {
        const add = await shop('addItemToOrder', gql`mutation ($id: ID!) {
            addItemToOrder(productVariantId: $id, quantity: 1) { ... on Order { id code state totalWithTax } ... on ErrorResult { errorCode message } }
        }`, { id: variantId });
        if (!add.addItemToOrder.code) throw new Error(`addItemToOrder failed: ${JSON.stringify(add.addItemToOrder)}`);
        await shop('setOrderShippingAddress', gql`mutation {
            setOrderShippingAddress(input: { fullName: "Acme Buyer", streetLine1: "1 High St", city: "London", postalCode: "SW1A 1AA", countryCode: "GB" }) { ... on Order { id } ... on ErrorResult { errorCode message } }
        }`);
        const ship = await shop('setOrderShippingMethod', gql`mutation ($id: [ID!]!) {
            setOrderShippingMethod(shippingMethodId: $id) { ... on Order { id code totalWithTax } ... on ErrorResult { errorCode message } }
        }`, { id: [shippingId] });
        expect(ship.setOrderShippingMethod.id).toBeTruthy();
        if (opts.arrange !== false) {
            const trans = await shop('transitionOrderToState', gql`mutation {
                transitionOrderToState(state: "ArrangingPayment") { ... on Order { id code state } ... on ErrorResult { errorCode message } }
            }`);
            expect(trans.transitionOrderToState.state).toBe('ArrangingPayment');
        }
        return { id: ship.setOrderShippingMethod.id, code: ship.setOrderShippingMethod.code, totalWithTax: ship.setOrderShippingMethod.totalWithTax };
    }

    const PAY_ON_ACCOUNT = gql`mutation ($po: String) {
        addPaymentToOrder(input: { method: "business-credit", metadata: { purchaseOrder: $po } }) {
            ... on Order { id code state totalWithTax payments { id state method transactionId metadata } }
            ... on ErrorResult { errorCode message }
            ... on IneligiblePaymentMethodError { eligibilityCheckerMessage }
            ... on PaymentDeclinedError { paymentErrorMessage }
        }
    }`;

    /** Empties the signed-in customer's active cart (earlier tests leave carts in AddingItems / ArrangingPayment). */
    async function clearCart(): Promise<void> {
        try {
            await shopClient.query(gql`mutation { transitionOrderToState(state: "AddingItems") { ... on Order { id } ... on ErrorResult { errorCode } } }`);
        } catch { /* no active order, or already adding items */ }
        try {
            await shopClient.query(gql`mutation { removeAllOrderLines { ... on Order { id totalWithTax } ... on ErrorResult { errorCode message } } }`);
        } catch { /* no active order */ }
    }

    async function eligibility(): Promise<{ isEligible: boolean; eligibilityMessage: string | null } | undefined> {
        const { eligiblePaymentMethods } = await shop('eligiblePaymentMethods', gql`{ eligiblePaymentMethods { code isEligible eligibilityMessage } }`);
        return eligiblePaymentMethods.find((m: any) => m.code === 'business-credit');
    }

    // ── HTTP contracts ─────────────────────────────────────────────────
    it('admin endpoints reject anonymous callers; storefront endpoints need a customer session', async () => {
        for (const p of ['meta', 'settings', 'dashboard', 'config', 'accounts', 'applications', 'invoices', 'settlements', 'dunning/status']) {
            const res = await rest(undefined, 'GET', p);
            expect([401, 403]).toContain(res.status);
        }
        for (const p of ['my/account', 'my/invoices', 'my/statement', 'my/ledger', 'my/application']) {
            const res = await rest(undefined, 'GET', p);
            expect(res.status).toBe(401);
        }
        const csv = await rest(undefined, 'GET', 'export/invoices.csv');
        expect([401, 403]).toContain(csv.status);
    });

    it('meta, settings and the per-channel config answer for an admin', async () => {
        const meta = await admin('GET', 'meta');
        expect(meta.status).toBe(200);
        expect(meta.body.name).toBe('@huloglobal/vendure-plugin-business-credit');
        expect(['paid', 'trial', 'free']).toContain(meta.body.tier);

        const settings = await admin('GET', 'settings');
        expect(settings.body.stripeWebhookSecretConfigured).toBe(true);
        expect(settings.body.stripeWebhookRoute).toBe('/business-credit/stripe-webhook');

        const before = await admin('GET', 'config');
        expect(before.status).toBe(200);
        expect(before.body.premium).toBe(true);
        expect(before.body.config.reminderSchedule).toEqual([-3, 0, 7, 14, 30]);
        expect(before.body.config.invoicePrefix).toBe('INV-');
        expect(before.body.config.autoSuspendAfterDays).toBeNull();
        currency = before.body.config.currencyCode;
        expect(currency).toMatch(/^[A-Z]{3}$/);

        const updated = await admin('POST', 'config', {
            businessName: 'HULO Test Ltd',
            remittanceText: 'Pay by BACS to 12-34-56 12345678 quoting the invoice number.',
            autoSuspendAfterDays: 30,
            lateFeePercentMonthly: 2,
            defaultTermsDays: 30,
        });
        expect(updated.status).toBe(200);
        expect(updated.body.config.businessName).toBe('HULO Test Ltd');
        expect(updated.body.config.autoSuspendAfterDays).toBe(30);
        expect(updated.body.config.lateFeePercentMonthly).toBe(2);
        expect(updated.body.config.reminderSchedule).toEqual([-3, 0, 7, 14, 30]);

        const status = await admin('GET', 'dunning/status');
        expect(status.status).toBe(200);
        expect(status.body.premium).toBe(true);
        expect(status.body.smtp.source).toBe('stub');
        expect(status.body.runsOnThisProcess).toBe(false);
    });

    // ── Applications ───────────────────────────────────────────────────
    it('a customer applies from the storefront and the admin approves the account', async () => {
        await ensureCatalogue();
        const { createCustomer } = await adminClient.query(gql`mutation ($input: CreateCustomerInput!, $password: String) {
            createCustomer(input: $input, password: $password) { ... on Customer { id emailAddress } ... on ErrorResult { errorCode message } }
        }`, { input: { emailAddress: CUSTOMER_EMAIL, firstName: 'Acme', lastName: 'Buyer' }, password: CUSTOMER_PASSWORD });
        expect(createCustomer.id).toBeTruthy();
        customerId = num(createCustomer.id);
        await shopClient.asUserWithCredentials(CUSTOMER_EMAIL, CUSTOMER_PASSWORD);

        // A customer session is not an admin.
        const forbidden = await rest(shopClient.getAuthToken(), 'GET', 'accounts');
        expect(forbidden.status).toBe(403);

        const none = await mine('GET', 'account');
        expect(none.status).toBe(200);
        expect(none.body.account).toBeNull();
        expect(none.body.canApply).toBe(true);

        const applied = await mine('POST', 'apply', {
            companyName: 'Acme Trading Ltd', companyNumber: '01234567', vatNumber: 'GB123456789', contactName: 'Acme Buyer', phone: '020 7946 0000',
            requestedLimitMinor: 50000, requestedTermsDays: 30, tradingSince: '2015', message: 'Please open an account.',
        });
        expect(applied.status).toBe(201);
        expect(applied.body.application.status).toBe('pending');
        expect(applied.body.application.email).toBe(CUSTOMER_EMAIL);
        expect(applied.body.application.customerId).toBe(customerId);
        const applicationId = applied.body.application.id;

        const pending = await mine('GET', 'account');
        expect(pending.body.account).toBeNull();
        expect(pending.body.pendingApplication?.id).toBe(applicationId);
        expect(pending.body.canApply).toBe(false);
        const again = await mine('POST', 'apply', { companyName: 'Acme Trading Ltd' });
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('application_pending');

        const queue = await admin('GET', 'applications?status=pending');
        expect(queue.status).toBe(200);
        expect(queue.body.items.map((a: any) => a.id)).toContain(applicationId);

        const approved = await admin('POST', `applications/${applicationId}/approve`, { creditLimitMinor: 50000, termsDays: 30, note: 'Trade references checked.' });
        expect(approved.status).toBe(200);
        expect(approved.body.customerCreated).toBe(false);
        expect(approved.body.needsPassword).toBe(false);
        expect(approved.body.application.status).toBe('approved');
        expect(approved.body.account.status).toBe('active');
        expect(approved.body.account.creditLimitMinor).toBe(50000);
        expect(approved.body.account.termsDays).toBe(30);
        expect(approved.body.account.accountRef).toBe('BC-000001');
        expect(approved.body.account.companyName).toBe('Acme Trading Ltd');
        accountId = approved.body.account.id;

        const my = await mine('GET', 'account');
        expect(my.body.account.status).toBe('active');
        expect(my.body.account.accountRef).toBe('BC-000001');
        expect(my.body.availability.creditLimitMinor).toBe(50000);
        expect(my.body.availability.availableMinor).toBe(50000);
        expect(my.body.availability.exposureMinor).toBe(0);
        expect(my.body.canApply).toBe(false);

        const dup = await mine('POST', 'apply', { companyName: 'Acme Trading Ltd' });
        expect(dup.status).toBe(409);
        expect(dup.body.error).toBe('account_exists');

        const received = await mail(/received your credit account application/i);
        expect(received.to).toBe(CUSTOMER_EMAIL);
        const decision = await mail(/has been approved/i);
        expect(decision.to).toBe(CUSTOMER_EMAIL);
        expect(decision.text).toMatch(/Credit limit: \S*500\.00/);
        expect(decision.text).toMatch(/30 days/);
        expect(decision.text).not.toMatch(/password-reset|Choose a password/); // a registered customer already has a password

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.status).toBe(200);
        expect(detail.body.availability.availableMinor).toBe(50000);
        expect(detail.body.limitHistory.map((h: any) => [h.kind, h.oldLimitMinor, h.newLimitMinor])).toEqual([['permanent', 0, 50000]]);
        expect(detail.body.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['account.created', 'account.limit_changed', 'application.approved']));
    });

    // ── Pay on account ─────────────────────────────────────────────────
    it('an order paid on account is settled at once, raises an invoice and consumes credit', async () => {
        const order = await startOrder(variant12000);
        expect(order.totalWithTax).toBe(12000);
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(true);

        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-1001' });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        const payment = paid.addPaymentToOrder.payments[0];
        expect(payment.state).toBe('Settled');
        expect(payment.method).toBe('business-credit');
        expect(payment.transactionId).toBe('INV-000001');
        const pub = payment.metadata?.public;
        expect(pub.invoiceNumber).toBe('INV-000001');
        expect(pub.amountMinor).toBe(12000);
        expect(pub.termsDays).toBe(30);
        expect(pub.purchaseOrder).toBe('PO-1001');
        expect(pub.accountRef).toBe('BC-000001');
        expect(pub.remittanceText).toMatch(/BACS/);
        const due = new Date(pub.dueAt).getTime();
        expect(due).toBeGreaterThan(Date.now() + 29 * 86_400_000);
        expect(due).toBeLessThan(Date.now() + 31 * 86_400_000);
        orderAId = num(paid.addPaymentToOrder.id);
        orderAPaymentId = payment.id;

        const [row] = await raw().query('SELECT state FROM `order` WHERE id = ?', [orderAId]);
        expect(row.state).toBe('PaymentSettled');

        const invoices = await admin('GET', `invoices?accountId=${accountId}`);
        expect(invoices.status).toBe(200);
        expect(invoices.body.total).toBe(1);
        const inv = invoices.body.items[0];
        expect(inv.invoiceNumber).toBe('INV-000001');
        expect(inv.status).toBe('open');
        expect(inv.amountMinor).toBe(12000);
        expect(inv.balanceMinor).toBe(12000);
        expect(inv.purchaseOrder).toBe('PO-1001');
        expect(inv.orderId).toBe(orderAId);
        invoice1Id = inv.id;

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.exposureMinor).toBe(12000);
        expect(detail.body.availability.availableMinor).toBe(38000);
        expect(detail.body.events.map((e: any) => e.type)).toContain('invoice.issued');

        const my = await mine('GET', 'account');
        expect(my.body.availability.availableMinor).toBe(38000);
        const myInvoices = await mine('GET', 'invoices?status=open_any');
        expect(myInvoices.body.total).toBe(1);
        expect(myInvoices.body.items[0].invoiceNumber).toBe('INV-000001');
        const myInvoice = await mine('GET', `invoices/${invoice1Id}`);
        expect(myInvoice.status).toBe(200);
        expect(myInvoice.body.invoice.balanceMinor).toBe(12000);
        expect(myInvoice.body.invoice.remindersSent).toBeUndefined();
        expect(myInvoice.body.ledger.map((l: any) => [l.kind, l.amountMinor])).toEqual([['charge', 12000]]);

        const issued = await mail(/Invoice INV-000001 from HULO Test Ltd/);
        expect(issued.to).toBe(CUSTOMER_EMAIL);
        expect(issued.text).toMatch(/PO-1001/);
        expect(issued.text).toMatch(/Available credit now: \S*380\.00/);
    });

    it('an order over the available credit is refused with the limit in the message', async () => {
        const order = await startOrder(variant40000);
        expect(order.totalWithTax).toBe(40000);
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(false);
        expect(elig?.eligibilityMessage).toMatch(/exceeds your available credit of \S*380\.00/);

        const refused = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-1002' });
        expect(['INELIGIBLE_PAYMENT_METHOD_ERROR', 'PAYMENT_DECLINED_ERROR']).toContain(refused.addPaymentToOrder.errorCode);
        const message = refused.addPaymentToOrder.eligibilityCheckerMessage || refused.addPaymentToOrder.paymentErrorMessage || refused.addPaymentToOrder.message;
        expect(message).toMatch(/available credit/);

        const invoices = await admin('GET', `invoices?accountId=${accountId}`);
        expect(invoices.body.total).toBe(1);
        const [row] = await raw().query('SELECT state FROM `order` WHERE id = ?', [num(order.id)]);
        expect(row.state).toBe('ArrangingPayment');
    });

    // ── Settlements ────────────────────────────────────────────────────
    it('a bank-transfer settlement pays the invoice and frees the credit', async () => {
        const rec = await admin('POST', 'settlements', { accountId, method: 'bank_transfer', amountMinor: 12000, reference: 'BACS 4471', note: 'Received on statement' });
        expect(rec.status).toBe(201);
        expect(rec.body.ok).toBe(true);
        expect(rec.body.duplicate).toBe(false);
        expect(rec.body.paidInvoiceIds).toEqual([invoice1Id]);
        expect(rec.body.settlement.method).toBe('bank_transfer');
        expect(rec.body.settlement.allocations).toEqual([{ invoiceId: invoice1Id, amountMinor: 12000 }]);
        expect(rec.body.settlement.unallocatedMinor).toBe(0);

        const inv = await admin('GET', `invoices/${invoice1Id}`);
        expect(inv.body.invoice.status).toBe('paid');
        expect(inv.body.invoice.paidMinor).toBe(12000);
        expect(inv.body.invoice.balanceMinor).toBe(0);
        expect(inv.body.invoice.paidAt).toBeTruthy();
        expect(inv.body.settlements.map((s: any) => s.method)).toEqual(['bank_transfer']);
        expect(inv.body.ledger.map((l: any) => [l.kind, l.amountMinor])).toEqual([['charge', 12000], ['payment', -12000]]);

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.exposureMinor).toBe(0);
        expect(detail.body.availability.availableMinor).toBe(50000);
        const my = await mine('GET', 'account');
        expect(my.body.availability.availableMinor).toBe(50000);

        const ledger = await admin('GET', `accounts/${accountId}/ledger`);
        expect(ledger.body.balanceMinor).toBe(0);
        expect(ledger.body.total).toBe(2);

        const list = await admin('GET', `settlements?accountId=${accountId}`);
        expect(list.body.total).toBe(1);

        const thanks = await mail(/Payment received/);
        expect(thanks.to).toBe(CUSTOMER_EMAIL);
        expect(thanks.text).toMatch(/payment of \S*120\.00/);
        expect(thanks.text).toMatch(/BACS 4471/);
        expect(thanks.text).toMatch(/INV-000001/);
    });

    // ── Temporary limits ───────────────────────────────────────────────
    it('a temporary limit increase applies until it expires on the dunning run', async () => {
        const bad = await admin('POST', `accounts/${accountId}/limit`, { newLimitMinor: 80000, kind: 'temporary', reason: 'no expiry' });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('bad_expiry');

        const expiresAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
        const up = await admin('POST', `accounts/${accountId}/limit`, { newLimitMinor: 80000, kind: 'temporary', expiresAt, reason: 'Seasonal stock-up' });
        expect(up.status).toBe(200);
        expect(up.body.account.creditLimitMinor).toBe(50000);
        expect(up.body.account.tempLimitMinor).toBe(80000);
        expect(up.body.account.effectiveLimitMinor).toBe(80000);
        expect(up.body.account.availableMinor).toBe(80000);

        const my = await mine('GET', 'account');
        expect(my.body.account.effectiveLimitMinor).toBe(80000);
        expect(my.body.account.tempLimitExpiresAt).toBeTruthy();
        expect(my.body.availability.availableMinor).toBe(80000);

        // Time passes: the expiry is now in the past; the daily run clears it.
        await raw().query('UPDATE business_credit_account SET tempLimitExpiresAt = ? WHERE id = ?', [sqlDate(new Date(Date.now() - 3_600_000)), accountId]);
        const runRes = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(runRes.status).toBe(200);
        expect(runRes.body.tempLimitsExpired).toBe(1);
        expect(runRes.body.markedOverdue).toBe(0);
        expect(runRes.body.errors).toBe(0);

        const after = await admin('GET', `accounts/${accountId}`);
        expect(after.body.account.tempLimitMinor).toBeNull();
        expect(after.body.account.effectiveLimitMinor).toBe(50000);
        expect(after.body.availability.availableMinor).toBe(50000);

        // Without `wait` the endpoint answers 202 at once and the run happens in the
        // background; the status endpoint reports it and then carries the report.
        const bgNow = new Date();
        const started = await admin('POST', 'dunning/run', { now: bgNow.toISOString() });
        expect(started.status).toBe(202);
        expect(started.body).toEqual({ started: true, now: bgNow.toISOString() });
        const finished = await waitFor(async () => {
            const st = await admin('GET', 'dunning/status');
            return !st.body.running && st.body.lastReport?.ranAt === bgNow.toISOString() ? st.body : null;
        }, 'background dunning run');
        expect(finished.lastRun.outcome).toBe('completed');
        expect(finished.lastRun.trigger).toBe('manual');
        expect(finished.lastReport.errors).toBe(0);
        expect(finished.lastReport.tempLimitsExpired).toBe(0);
        const history = await admin('GET', `accounts/${accountId}/limit-history`);
        expect(history.body.items.map((h: any) => h.kind)).toEqual(['expired', 'temporary', 'permanent']);
        expect(history.body.items[0].newLimitMinor).toBe(50000);
        expect(history.body.items[0].oldLimitMinor).toBe(80000);
    });

    it('the previously refused order now fits and is placed on account', async () => {
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(true);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: null });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        expect(paid.addPaymentToOrder.payments[0].transactionId).toBe('INV-000002');
        expect(paid.addPaymentToOrder.payments[0].metadata.public.purchaseOrder).toBeNull();

        const invoices = await admin('GET', `invoices?accountId=${accountId}&status=open`);
        expect(invoices.body.total).toBe(1);
        expect(invoices.body.items[0].amountMinor).toBe(40000);
        invoice2Id = invoices.body.items[0].id;

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.exposureMinor).toBe(40000);
        expect(detail.body.availability.availableMinor).toBe(10000);
    });

    // ── Dunning ────────────────────────────────────────────────────────
    it('dunning marks the invoice overdue, sends the reminder, charges the late fee and suspends the account', async () => {
        await raw().query('UPDATE business_credit_invoice SET dueAt = ?, issuedAt = ? WHERE id = ?', [sqlDate(daysAgo(40)), sqlDate(daysAgo(70)), invoice2Id]);
        const before = sent.length;
        const report = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(report.status).toBe(200);
        expect(report.body.premium).toBe(true);
        expect(report.body.scanned).toBe(1);
        expect(report.body.markedOverdue).toBe(1);
        expect(report.body.remindersSent).toBe(1);
        expect(report.body.feesApplied).toBe(1);
        expect(report.body.suspended).toBe(1);
        expect(report.body.errors).toBe(0);
        expect(report.body.errorDetails).toEqual([]);

        const inv = await admin('GET', `invoices/${invoice2Id}`);
        expect(inv.body.invoice.status).toBe('overdue');
        expect(inv.body.invoice.daysOverdue).toBe(40);
        expect(inv.body.invoice.remindersSent).toEqual([-3, 0, 7, 14, 30]);
        expect(inv.body.invoice.lastReminderAt).toBeTruthy();
        // 2 % per month on 400.00 for 40 days = round(40000 × 0.02 × 40 / 30) = 1067
        expect(inv.body.invoice.lateFeeMinor).toBe(1067);
        expect(inv.body.invoice.balanceMinor).toBe(41067);
        expect(inv.body.invoice.lastFeeAppliedAt).toBeTruthy();
        expect(inv.body.ledger.map((l: any) => [l.kind, l.amountMinor])).toEqual([['charge', 40000], ['fee', 1067]]);

        const reminder = sent.slice(before).find(m => /^Overdue: invoice INV-000002/.test(m.subject));
        expect(reminder).toBeTruthy();
        expect(reminder!.to).toBe(CUSTOMER_EMAIL);
        expect(reminder!.subject).toMatch(/40 days/);
        expect(reminder!.text).toMatch(/40 days overdue/);
        expect(reminder!.text).toContain(`${BASE}/account/credit/invoices/${invoice2Id}`);
        const suspended = sent.slice(before).find(m => /has been suspended/.test(m.subject));
        expect(suspended).toBeTruthy();
        expect(suspended!.text).toMatch(/INV-000002 is 40 days overdue/);

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.account.status).toBe('suspended');
        expect(detail.body.account.holdReason).toMatch(/Auto-suspended/);
        expect(detail.body.account.suspendedAt).toBeTruthy();
        expect(detail.body.availability.overdueMinor).toBe(41067);
        expect(detail.body.availability.overdueHold).toBe(true);
        expect(detail.body.availability.oldestOverdueDays).toBe(40);
        const types = detail.body.events.map((e: any) => e.type);
        expect(types).toEqual(expect.arrayContaining(['invoice.overdue', 'reminder.sent', 'fee.applied', 'account.suspended']));

        const my = await mine('GET', 'account');
        expect(my.body.account.status).toBe('suspended');
        expect(my.body.account.holdReason).toMatch(/Auto-suspended/);
        expect(my.body.availability.overdueHold).toBe(true);

        // A new cart: pay on account is no longer offered.
        await startOrder(variant12000, { arrange: false });
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(false);
        expect(elig?.eligibilityMessage).toMatch(/on hold/);

        // Same day again: nothing new happens (one reminder per schedule day, one fee per 30-day period).
        const again = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(again.body.markedOverdue).toBe(0);
        expect(again.body.remindersSent).toBe(0);
        expect(again.body.feesApplied).toBe(0);
        expect(again.body.suspended).toBe(0);

        const overdueOnly = await admin('GET', 'accounts?overdueOnly=true');
        expect(overdueOnly.body.items.map((a: any) => a.id)).toEqual([accountId]);
        expect(overdueOnly.body.items[0].oldestOverdueDays).toBe(40);
    });

    it('reactivating the account keeps the overdue hold until the invoice is settled', async () => {
        const closed = await admin('POST', `accounts/${accountId}/status`, { status: 'closed', reason: 'try to close' });
        expect(closed.status).toBe(409);
        expect(closed.body.error).toBe('exposure_outstanding');

        const active = await admin('POST', `accounts/${accountId}/status`, { status: 'active', reason: 'Spoke to the customer' });
        expect(active.status).toBe(200);
        expect(active.body.account.status).toBe('active');
        expect(active.body.account.holdReason).toBeNull();

        const elig = await eligibility();
        expect(elig?.isEligible).toBe(false);
        expect(elig?.eligibilityMessage).toMatch(/overdue invoices \(\S*410\.67\)/);
        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.events.map((e: any) => e.type)).toContain('account.reactivated');
    });

    // ── Stripe webhook ─────────────────────────────────────────────────
    it('a signed checkout.session.completed records a card settlement exactly once', async () => {
        const event = {
            id: 'evt_e2e_1', object: 'event', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
            data: {
                object: {
                    id: 'cs_test_e2e_1', object: 'checkout.session', mode: 'payment', payment_status: 'paid',
                    payment_intent: 'pi_e2e_1', amount_total: 41067, currency: currency.toLowerCase(), client_reference_id: `BC-${accountId}`,
                    created: Math.floor(Date.now() / 1000),
                    metadata: { business_credit: '1', invoiceIds: String(invoice2Id), accountId: String(accountId), channelId: '1' },
                },
            },
        };
        const body = JSON.stringify(event);
        const post = (headers: Record<string, string>) => fetch(`${BASE}/business-credit/stripe-webhook`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

        const unsigned = await post({});
        expect(unsigned.status).toBe(400);
        const bad = await post({ 'stripe-signature': buildStripeSignatureHeader(body, 'whsec_wrong') });
        expect(bad.status).toBe(400);
        const stale = await post({ 'stripe-signature': buildStripeSignatureHeader(body, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600) });
        expect(stale.status).toBe(400);

        const ok = await post({ 'stripe-signature': buildStripeSignatureHeader(body, WEBHOOK_SECRET) });
        expect(ok.status).toBe(200);
        const outcome = await ok.json();
        expect(outcome.handled).toBe(true);
        expect(outcome.duplicate).toBe(false);
        expect(outcome.invoiceIds).toEqual([invoice2Id]);
        const settlementId = outcome.settlementId;

        const s = await admin('GET', `settlements?accountId=${accountId}&method=card`);
        expect(s.body.total).toBe(1);
        expect(s.body.items[0].id).toBe(settlementId);
        expect(s.body.items[0].providerRef).toBe('pi_e2e_1');
        expect(s.body.items[0].reference).toBe('cs_test_e2e_1');
        expect(s.body.items[0].amountMinor).toBe(41067);
        expect(s.body.items[0].allocations).toEqual([{ invoiceId: invoice2Id, amountMinor: 41067 }]);
        expect(s.body.items[0].actorName).toBe('stripe');

        const inv = await admin('GET', `invoices/${invoice2Id}`);
        expect(inv.body.invoice.status).toBe('paid');
        expect(inv.body.invoice.paidMinor).toBe(41067);
        expect(inv.body.invoice.balanceMinor).toBe(0);

        // Stripe retries: the same payment_intent is never booked twice.
        const dupe = await post({ 'stripe-signature': buildStripeSignatureHeader(body, WEBHOOK_SECRET) });
        expect(dupe.status).toBe(200);
        const dupeOutcome = await dupe.json();
        expect(dupeOutcome.handled).toBe(true);
        expect(dupeOutcome.duplicate).toBe(true);
        expect(dupeOutcome.settlementId).toBe(settlementId);
        const count = await raw().query(`SELECT COUNT(*) AS n FROM business_credit_settlement WHERE providerRef = 'pi_e2e_1'`);
        expect(Number(count[0].n)).toBe(1);

        // A session that is not ours is acknowledged and ignored.
        const foreign = JSON.stringify({ ...event, id: 'evt_e2e_2', data: { object: { ...event.data.object, id: 'cs_other', payment_intent: 'pi_other', metadata: {} } } });
        const ignored = await fetch(`${BASE}/business-credit/stripe-webhook`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': buildStripeSignatureHeader(foreign, WEBHOOK_SECRET) }, body: foreign,
        });
        expect(ignored.status).toBe(200);
        expect((await ignored.json()).handled).toBe(false);

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.exposureMinor).toBe(0);
        expect(detail.body.availability.overdueHold).toBe(false);
        expect(detail.body.availability.availableMinor).toBe(50000);
        const my = await mine('GET', 'account');
        expect(my.body.availability.overdueHold).toBe(false);
        expect(my.body.availability.availableMinor).toBe(50000);
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(true);

        const thanks = await waitFor(() => {
            const t = sent.filter(m => /Payment received/.test(m.subject));
            return t.length >= 2 ? t : null;
        }, 'card payment email');
        expect(thanks[thanks.length - 1].text).toMatch(/payment of \S*410\.67/);
    });

    // ── Refunds ────────────────────────────────────────────────────────
    it('a Vendure refund of an on-account order is a credit note against its invoice', async () => {
        await adminClient.asSuperAdmin();
        const { refundOrder } = await adminClient.query(gql`mutation ($input: RefundOrderInput!) {
            refundOrder(input: $input) { ... on Refund { id state total transactionId metadata } ... on ErrorResult { errorCode message } }
        }`, { input: { lines: [], shipping: 0, adjustment: 0, amount: 1000, paymentId: orderAPaymentId, reason: 'Short delivery' } });
        expect(refundOrder.state).toBe('Settled');
        expect(refundOrder.total).toBe(1000);
        expect(refundOrder.transactionId).toMatch(/^CN-\d+$/);
        expect(refundOrder.metadata.invoiceNumber).toBe('INV-000001');
        expect(refundOrder.metadata.creditedMinor).toBe(1000);
        expect(refundOrder.metadata.excessToCreditMinor).toBe(1000);

        const inv = await admin('GET', `invoices/${invoice1Id}`);
        expect(inv.body.invoice.amountMinor).toBe(11000);
        expect(inv.body.invoice.status).toBe('paid');
        expect(inv.body.ledger.map((l: any) => [l.kind, l.amountMinor])).toEqual([['charge', 12000], ['payment', -12000], ['credit_note', -1000]]);

        // The customer had already paid in full, so the credit note is money on account.
        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.account.creditBalanceMinor).toBe(1000);
        expect(detail.body.availability.creditBalanceMinor).toBe(1000);
        expect(detail.body.availability.availableMinor).toBe(51000);
        const s = await admin('GET', `settlements?accountId=${accountId}&method=credit_note`);
        expect(s.body.total).toBe(1);
        expect(s.body.items[0].unallocatedMinor).toBe(1000);
        const my = await mine('GET', 'account');
        expect(my.body.availability.availableMinor).toBe(51000);
    });

    // ── Exports + statements ───────────────────────────────────────────
    it('CSV exports return rows', async () => {
        const invoices = await admin('GET', 'export/invoices.csv');
        expect(invoices.status).toBe(200);
        expect(invoices.headers.get('content-type')).toMatch(/text\/csv/);
        expect(invoices.headers.get('content-disposition')).toMatch(/business-credit-invoices-/);
        expect(invoices.headers.get('cache-control')).toBe('private, no-store');
        const invLines = invoices.text.trim().split('\r\n');
        expect(invLines[0]).toMatch(/^id,invoiceNumber,accountId,/);
        expect(invLines.length).toBe(3);
        expect(invLines.some(l => l.includes('INV-000001') && l.includes('PO-1001'))).toBe(true);
        expect(invLines.some(l => l.includes('INV-000002'))).toBe(true);

        const settlements = await admin('GET', `export/settlements.csv?accountId=${accountId}`);
        expect(settlements.status).toBe(200);
        const setLines = settlements.text.trim().split('\r\n');
        expect(setLines.length).toBe(4); // header + bank transfer + card + credit note
        expect(setLines.some(l => l.includes('bank_transfer') && l.includes('BACS 4471'))).toBe(true);
        expect(setLines.some(l => l.includes('card') && l.includes('pi_e2e_1'))).toBe(true);

        const ledger = await admin('GET', `export/ledger.csv?accountId=${accountId}`);
        expect(ledger.status).toBe(200);
        const ledLines = ledger.text.trim().split('\r\n');
        expect(ledLines[0]).toMatch(/^id,createdAt,kind,amountMinor,/);
        expect(ledLines.length).toBe(7); // charge, payment, charge, fee, payment, credit note
        expect(ledLines[ledLines.length - 1].endsWith(',-1000')).toBe(true); // running balance
        const noAccount = await admin('GET', 'export/ledger.csv');
        expect(noAccount.status).toBe(400);
        expect(noAccount.headers.get('cache-control')).toBe('private, no-store');
    });

    it('statement lines balance to the ledger, for the admin and the customer', async () => {
        const from = daysAgo(1).toISOString().slice(0, 10);
        const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        const st = await admin('GET', `accounts/${accountId}/statement?from=${from}&to=${to}`);
        expect(st.status).toBe(200);
        const [sum] = await raw().query('SELECT COALESCE(SUM(amountMinor), 0) AS s FROM business_credit_ledger WHERE accountId = ?', [accountId]);
        expect(st.body.openingBalanceMinor).toBe(0);
        expect(st.body.lines.length).toBe(6);
        expect(st.body.closingBalanceMinor).toBe(Number(sum.s));
        expect(st.body.closingBalanceMinor).toBe(-1000);
        let running = st.body.openingBalanceMinor;
        for (const line of st.body.lines) {
            expect(line.debitMinor === 0 || line.creditMinor === 0).toBe(true);
            running += line.debitMinor - line.creditMinor;
            expect(line.balanceMinor).toBe(running);
        }
        expect(st.body.openingBalanceMinor + st.body.totals.debitMinor - st.body.totals.creditMinor).toBe(st.body.closingBalanceMinor);
        expect(st.body.totals.debitMinor).toBe(12000 + 40000 + 1067);
        expect(st.body.totals.creditMinor).toBe(12000 + 41067 + 1000);
        expect(st.body.openInvoices).toEqual([]);
        expect(st.body.aging.totalMinor).toBe(0);
        expect(st.body.account.accountRef).toBe('BC-000001');

        const html = await admin('GET', `accounts/${accountId}/statement.html?from=${from}&to=${to}`);
        expect(html.status).toBe(200);
        expect(html.headers.get('content-type')).toMatch(/text\/html/);
        expect(html.headers.get('cache-control')).toBe('private, no-store');
        expect(html.text).toMatch(/HULO Test Ltd/);
        expect(html.text).toMatch(/INV-000002/);

        const my = await mine('GET', `statement?from=${from}&to=${to}`);
        expect(my.status).toBe(200);
        expect(my.body.closingBalanceMinor).toBe(-1000);
        expect(my.body.lines.length).toBe(6);
        const myLedger = await mine('GET', 'ledger');
        expect(myLedger.body.total).toBe(6);
        expect(myLedger.body.balanceMinor).toBe(-1000);
        expect(myLedger.body.items.every((l: any) => l.actorName === undefined)).toBe(true);
    });

    // ── Dashboard, search, withdraw ────────────────────────────────────
    it('dashboard totals, the customer picker and a withdrawn application', async () => {
        const search = await admin('GET', 'customers/search?q=acme');
        expect(search.status).toBe(200);
        const me = search.body.items.find((c: any) => c.emailAddress === CUSTOMER_EMAIL);
        expect(me.hasAccount).toBe(true);
        expect(me.accountId).toBe(accountId);

        const { createCustomer } = await adminClient.query(gql`mutation ($input: CreateCustomerInput!, $password: String) {
            createCustomer(input: $input, password: $password) { ... on Customer { id } ... on ErrorResult { errorCode message } }
        }`, { input: { emailAddress: SECOND_EMAIL, firstName: 'Second', lastName: 'Buyer' }, password: CUSTOMER_PASSWORD });
        expect(createCustomer.id).toBeTruthy();
        await shopClient.asUserWithCredentials(SECOND_EMAIL, CUSTOMER_PASSWORD);
        const applied = await mine('POST', 'apply', { companyName: 'Second Co', requestedLimitMinor: 20000 });
        expect(applied.status).toBe(201);
        const latest = await mine('GET', 'application');
        expect(latest.body.application.status).toBe('pending');
        expect(latest.body.application.companyName).toBe('Second Co');

        const dash = await admin('GET', 'dashboard');
        expect(dash.status).toBe(200);
        expect(dash.body.totalAccounts).toBe(1);
        expect(dash.body.accountsByStatus.active).toBe(1);
        expect(dash.body.pendingApplications).toBe(1);
        expect(dash.body.totalExposureMinor).toBe(0);
        expect(dash.body.creditBalanceHeldMinor).toBe(1000);
        expect(dash.body.currencyCode).toBe(currency);

        const withdrawn = await mine('POST', 'application/withdraw', {});
        expect(withdrawn.status).toBe(200);
        expect(withdrawn.body.application.status).toBe('withdrawn');
        const after = await mine('GET', 'account');
        expect(after.body.account).toBeNull();
        expect(after.body.pendingApplication).toBeNull();
        expect(after.body.canApply).toBe(true);
        const dash2 = await admin('GET', 'dashboard');
        expect(dash2.body.pendingApplications).toBe(0);

        // Customer 2 has no account: the shop invoice endpoints say so instead of leaking anything.
        const noInvoices = await mine('GET', 'invoices');
        expect(noInvoices.body.account).toBeNull();
        expect(noInvoices.body.total).toBe(0);
        const notMine = await mine('GET', `invoices/${invoice1Id}`);
        expect(notMine.status).toBe(404);
    });

    // ── Prepaid funds ──────────────────────────────────────────────────
    let depositSettlementId: number;
    let fundsInvoiceId: number;
    let heldBeforeDeposit: number;

    it('an admin deposit with no open invoices is held as funds and raises the available credit', async () => {
        await shopClient.asUserWithCredentials(CUSTOMER_EMAIL, CUSTOMER_PASSWORD);
        const before = await mine('GET', 'account');
        expect(before.body.availability.exposureMinor).toBe(0);
        heldBeforeDeposit = before.body.funds.heldMinor; // the 1000 credit note left over from the refund
        expect(heldBeforeDeposit).toBe(before.body.availability.creditBalanceMinor);
        const availableBefore = before.body.availability.availableMinor;

        const bad = await admin('POST', `accounts/${accountId}/deposit`, { method: 'credit_note', amountMinor: 5000 });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_method');
        const zero = await admin('POST', `accounts/${accountId}/deposit`, { method: 'bank_transfer', amountMinor: 0 });
        expect(zero.status).toBe(400);

        const dep = await admin('POST', `accounts/${accountId}/deposit`, { method: 'bank_transfer', amountMinor: 20000, reference: 'BACS PREPAY 1', note: 'Prepayment for the season' });
        expect(dep.status).toBe(201);
        expect(dep.body.ok).toBe(true);
        expect(dep.body.duplicate).toBe(false);
        expect(dep.body.settlement.method).toBe('bank_transfer');
        expect(dep.body.settlement.allocations).toEqual([]);
        expect(dep.body.settlement.unallocatedMinor).toBe(20000);
        expect(dep.body.applied).toEqual({ appliedMinor: 0, allocations: [] });
        depositSettlementId = dep.body.settlement.id;

        const funds = await admin('GET', `accounts/${accountId}/funds`);
        expect(funds.status).toBe(200);
        expect(funds.body).toEqual({ accountId, fundsHeldMinor: heldBeforeDeposit + 20000 });

        const my = await mine('GET', 'account');
        expect(my.body.funds).toEqual({ heldMinor: heldBeforeDeposit + 20000, currencyCode: currency });
        expect(my.body.availability.creditBalanceMinor).toBe(heldBeforeDeposit + 20000);
        expect(my.body.availability.availableMinor).toBe(availableBefore + 20000);
        expect(my.body.availability.exposureMinor).toBe(0);

        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.availableMinor).toBe(availableBefore + 20000);
        expect(detail.body.events.map((e: any) => e.type)).toContain('settlement.recorded');
        const ledger = await admin('GET', `accounts/${accountId}/ledger`);
        expect(ledger.body.balanceMinor).toBe(-(heldBeforeDeposit + 20000));
        const dash = await admin('GET', 'dashboard');
        expect(dash.body.creditBalanceHeldMinor).toBe(heldBeforeDeposit + 20000);
    });

    it('an order placed on account is settled from the held funds the moment its invoice is issued', async () => {
        await clearCart();
        const order = await startOrder(variant12000);
        expect(order.totalWithTax).toBe(12000);
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(true);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-PREPAID' });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        expect(paid.addPaymentToOrder.payments[0].transactionId).toBe('INV-000003');

        // The invoice.issued event applies held funds asynchronously; give it a moment.
        const inv = await waitFor(async () => {
            const r = await admin('GET', `invoices?accountId=${accountId}&search=INV-000003`);
            const row = (r.body.items || []).find((i: any) => i.invoiceNumber === 'INV-000003');
            return row && row.status === 'paid' ? row : null;
        }, 'INV-000003 to be settled from funds');
        fundsInvoiceId = inv.id;
        expect(inv.amountMinor).toBe(12000);
        expect(inv.paidMinor).toBe(12000);
        expect(inv.balanceMinor).toBe(0);
        expect(inv.purchaseOrder).toBe('PO-PREPAID');

        const detail = await admin('GET', `invoices/${fundsInvoiceId}`);
        expect(detail.body.invoice.status).toBe('paid');
        expect(detail.body.invoice.paidAt).toBeTruthy();
        // Oldest held money first: the 1000 credit note, then the deposit.
        expect(detail.body.settlements.map((s: any) => s.method).sort()).toEqual(['bank_transfer', 'credit_note']);
        const payments = detail.body.ledger.filter((l: any) => l.kind === 'payment').map((l: any) => l.amountMinor);
        expect(payments.reduce((a: number, b: number) => a + b, 0)).toBe(-12000);
        const [row] = await raw().query('SELECT state FROM `order` WHERE id = ?', [num(paid.addPaymentToOrder.id)]);
        expect(row.state).toBe('PaymentSettled');

        const funds = await admin('GET', `accounts/${accountId}/funds`);
        expect(funds.body.fundsHeldMinor).toBe(heldBeforeDeposit + 20000 - 12000);
        const my = await mine('GET', 'account');
        expect(my.body.funds.heldMinor).toBe(heldBeforeDeposit + 20000 - 12000);
        expect(my.body.availability.exposureMinor).toBe(0);
        expect(my.body.availability.availableMinor).toBe(50000 + heldBeforeDeposit + 20000 - 12000);
        const dep = await admin('GET', `settlements?accountId=${accountId}&method=bank_transfer`);
        const depositRow = dep.body.items.find((s: any) => s.id === depositSettlementId);
        expect(depositRow.unallocatedMinor).toBe(20000 - (12000 - heldBeforeDeposit));
        expect(depositRow.allocations).toEqual([{ invoiceId: fundsInvoiceId, amountMinor: 12000 - heldBeforeDeposit }]);
        const events = await admin('GET', `accounts/${accountId}/events?limit=50`);
        expect(events.body.items.map((e: any) => e.type)).toEqual(expect.arrayContaining(['invoice.issued', 'settlement.credit_applied', 'invoice.paid']));
    });

    it('a signed top-up checkout.session.completed is held as card funds exactly once', async () => {
        const heldBefore = (await admin('GET', `accounts/${accountId}/funds`)).body.fundsHeldMinor;
        const event = {
            id: 'evt_e2e_topup_1', object: 'event', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000),
            data: {
                object: {
                    id: 'cs_test_e2e_topup_1', object: 'checkout.session', mode: 'payment', payment_status: 'paid',
                    payment_intent: 'pi_e2e_topup_1', amount_total: 5000, currency: currency.toLowerCase(), client_reference_id: `BC-${accountId}-TOPUP`,
                    created: Math.floor(Date.now() / 1000),
                    metadata: { business_credit: '1', topup: '1', accountId: String(accountId), channelId: '1', amountMinor: '5000' },
                },
            },
        };
        const body = JSON.stringify(event);
        const post = () => fetch(`${BASE}/business-credit/stripe-webhook`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': buildStripeSignatureHeader(body, WEBHOOK_SECRET) }, body,
        });
        const ok = await post();
        expect(ok.status).toBe(200);
        const outcome = await ok.json();
        expect(outcome.handled).toBe(true);
        expect(outcome.duplicate).toBe(false);
        expect(outcome.topUp).toBe(true);
        expect(outcome.invoiceIds).toEqual([]);
        const settlementId = outcome.settlementId;

        const s = await admin('GET', `settlements?accountId=${accountId}&method=card`);
        const topUp = s.body.items.find((x: any) => x.id === settlementId);
        expect(topUp).toBeTruthy();
        expect(topUp.providerRef).toBe('pi_e2e_topup_1');
        expect(topUp.reference).toBe('cs_test_e2e_topup_1');
        expect(topUp.amountMinor).toBe(5000);
        expect(topUp.allocations).toEqual([]);
        expect(topUp.unallocatedMinor).toBe(5000);
        expect(topUp.actorName).toBe('stripe');
        expect(topUp.note).toMatch(/Funds top-up/);

        const funds = await admin('GET', `accounts/${accountId}/funds`);
        expect(funds.body.fundsHeldMinor).toBe(heldBefore + 5000);

        // Stripe retries: the same payment_intent is never booked twice.
        const dupe = await post();
        expect(dupe.status).toBe(200);
        const dupeOutcome = await dupe.json();
        expect(dupeOutcome.handled).toBe(true);
        expect(dupeOutcome.duplicate).toBe(true);
        expect(dupeOutcome.settlementId).toBe(settlementId);
        const count = await raw().query(`SELECT COUNT(*) AS n FROM business_credit_settlement WHERE providerRef = 'pi_e2e_topup_1'`);
        expect(Number(count[0].n)).toBe(1);
        expect((await admin('GET', `accounts/${accountId}/funds`)).body.fundsHeldMinor).toBe(heldBefore + 5000);
        const my = await mine('GET', 'account');
        expect(my.body.funds.heldMinor).toBe(heldBefore + 5000);
    });

    it('withdrawing funds reduces what is held and refuses more than the balance', async () => {
        const heldBefore = (await admin('GET', `accounts/${accountId}/funds`)).body.fundsHeldMinor;
        expect(heldBefore).toBeGreaterThan(3000);

        const tooMuch = await admin('POST', `accounts/${accountId}/withdraw`, { amountMinor: heldBefore + 1, note: 'too much' });
        expect(tooMuch.status).toBe(409);
        expect(tooMuch.body.error).toBe('insufficient_funds');
        expect(tooMuch.body.availableMinor).toBe(heldBefore);
        const zero = await admin('POST', `accounts/${accountId}/withdraw`, { amountMinor: 0 });
        expect(zero.status).toBe(400);

        const w = await admin('POST', `accounts/${accountId}/withdraw`, { amountMinor: 3000, note: 'Returned by BACS' });
        expect([200, 201]).toContain(w.status);
        expect(w.body.ok).toBe(true);
        expect(w.body.withdrawnMinor).toBe(3000);
        expect(w.body.settlements.length).toBeGreaterThan(0);

        const funds = await admin('GET', `accounts/${accountId}/funds`);
        expect(funds.body.fundsHeldMinor).toBe(heldBefore - 3000);
        const my = await mine('GET', 'account');
        expect(my.body.funds.heldMinor).toBe(heldBefore - 3000);
        const detail = await admin('GET', `accounts/${accountId}`);
        expect(detail.body.availability.creditBalanceMinor).toBe(heldBefore - 3000);
        expect(detail.body.availability.availableMinor).toBe(50000 + heldBefore - 3000);
        expect(detail.body.events.map((e: any) => e.type)).toContain('funds.withdrawn');
        const ledger = await admin('GET', `accounts/${accountId}/ledger`);
        expect(ledger.body.items.some((l: any) => l.kind === 'refund' && l.amountMinor === 3000)).toBe(true);
        expect(ledger.body.balanceMinor).toBe(-(heldBefore - 3000));

        // Everything held can go; then there is nothing left to withdraw.
        const rest = await admin('POST', `accounts/${accountId}/withdraw`, { amountMinor: heldBefore - 3000 });
        expect([200, 201]).toContain(rest.status);
        expect(rest.body.withdrawnMinor).toBe(heldBefore - 3000);
        expect((await admin('GET', `accounts/${accountId}/funds`)).body.fundsHeldMinor).toBe(0);
        const none = await admin('POST', `accounts/${accountId}/withdraw`, { amountMinor: 1 });
        expect(none.status).toBe(409);
        expect(none.body.availableMinor).toBe(0);
    });

    it('the customer sees their deposits and top-ups with the funds held', async () => {
        const list = await mine('GET', 'settlements');
        expect(list.status).toBe(200);
        expect(list.body.fundsHeldMinor).toBe(0);
        expect(list.body.total).toBeGreaterThanOrEqual(4); // bank transfer, card, credit note, deposit, top-up
        const deposit = list.body.items.find((s: any) => s.id === depositSettlementId);
        expect(deposit).toBeTruthy();
        expect(deposit.method).toBe('bank_transfer');
        expect(deposit.reference).toBe('BACS PREPAY 1');
        expect(deposit.amountMinor).toBe(20000);
        // 11000 of it paid INV-000003; the 9000 that was still held went back on withdrawal.
        expect(deposit.allocations).toEqual([expect.objectContaining({ invoiceId: fundsInvoiceId, amountMinor: 12000 - heldBeforeDeposit })]);
        expect(deposit.unallocatedMinor).toBe(0);
        expect(deposit.refundedMinor).toBe(20000 - (12000 - heldBeforeDeposit));
        expect(deposit.status).toBe('completed');
        const topUpRow = list.body.items.find((s: any) => s.method === 'card' && s.reference === 'cs_test_e2e_topup_1');
        expect(topUpRow).toBeTruthy();
        expect(topUpRow.status).toBe('refunded');
        expect(topUpRow.refundedMinor).toBe(5000);
        for (const s of list.body.items) {
            expect(s.providerRef).toBeUndefined();
            expect(s.actorName).toBeUndefined();
            expect(s.note).toBeUndefined();
        }

        // Top-up needs a Stripe key in the channel; without one the storefront gets a clear 409, not a 500.
        const topUp = await mine('POST', 'top-up', { amountMinor: 5000 });
        expect(topUp.status).toBe(409);
        expect(topUp.body.error).toBe('stripe_not_configured');
        const badAmount = await mine('POST', 'top-up', { amountMinor: 0 });
        expect(badAmount.status).toBe(400);
        expect(badAmount.body.error).toBe('invalid_amount');
        const adminLink = await admin('POST', `accounts/${accountId}/top-up-link`, { amountMinor: 5000 });
        expect(adminLink.status).toBe(409);
        expect(adminLink.body.error).toBe('stripe_not_configured');

        // Deposits and top-ups reach the customer's ledger and statement too.
        const myLedger = await mine('GET', 'ledger');
        expect(myLedger.body.items.some((l: any) => l.kind === 'payment' && l.amountMinor === -20000)).toBe(true);
        expect(myLedger.body.balanceMinor).toBe(0);
        const noAccount = await rest(undefined, 'GET', 'my/settlements');
        expect(noAccount.status).toBe(401);
    });

    it('an account with no credit limit trades on prepaid funds alone', async () => {
        await adminClient.asSuperAdmin();
        const { customers } = await adminClient.query(gql`query ($email: String!) { customers(options: { filter: { emailAddress: { eq: $email } } }) { items { id } } }`, { email: SECOND_EMAIL });
        const secondCustomerId = num(customers.items[0].id);
        const created = await admin('POST', 'accounts', { customerId: secondCustomerId, creditLimitMinor: 0, termsDays: 30, companyName: 'Second Co (prepaid)' });
        expect(created.status).toBe(201);
        expect(created.body.account.status).toBe('active');
        expect(created.body.account.creditLimitMinor).toBe(0);
        const prepaidId = created.body.account.id;

        await shopClient.asUserWithCredentials(SECOND_EMAIL, CUSTOMER_PASSWORD);
        const empty = await mine('GET', 'account');
        expect(empty.body.account.creditLimitMinor).toBe(0);
        expect(empty.body.funds.heldMinor).toBe(0);
        expect(empty.body.availability.availableMinor).toBe(0);

        const dep = await admin('POST', `accounts/${prepaidId}/deposit`, { method: 'cheque', amountMinor: 20000, reference: 'CHQ 100200' });
        expect(dep.status).toBe(201);
        const my = await mine('GET', 'account');
        expect(my.body.funds.heldMinor).toBe(20000);
        expect(my.body.availability.availableMinor).toBe(20000);

        // 40000 does not fit into 20000 of funds …
        const big = await startOrder(variant40000, { arrange: false });
        expect(big.totalWithTax).toBe(40000);
        const notEligible = await eligibility();
        expect(notEligible?.isEligible).toBe(false);
        expect(notEligible?.eligibilityMessage).toMatch(/exceeds your available credit of \S*200\.00/);
        const cleared = await shop('removeAllOrderLines', gql`mutation { removeAllOrderLines { ... on Order { id totalWithTax } ... on ErrorResult { errorCode message } } }`);
        expect(cleared.removeAllOrderLines.totalWithTax).toBe(0);

        // … 12000 does, and settles from the funds at once.
        const small = await startOrder(variant12000);
        expect(small.totalWithTax).toBe(12000);
        const eligible = await eligibility();
        expect(eligible?.isEligible).toBe(true);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: null });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        const invoiceNumber = paid.addPaymentToOrder.payments[0].transactionId;
        const inv = await waitFor(async () => {
            const r = await admin('GET', `invoices?accountId=${prepaidId}`);
            const row = (r.body.items || []).find((i: any) => i.invoiceNumber === invoiceNumber);
            return row && row.status === 'paid' ? row : null;
        }, `${invoiceNumber} to be settled from funds`);
        expect(inv.balanceMinor).toBe(0);
        const after = await mine('GET', 'account');
        expect(after.body.funds.heldMinor).toBe(8000);
        expect(after.body.availability.exposureMinor).toBe(0);
        expect(after.body.availability.availableMinor).toBe(8000);
        const settlements = await mine('GET', 'settlements');
        expect(settlements.body.fundsHeldMinor).toBe(8000);
        expect(settlements.body.items[0].method).toBe('cheque');

        // A further 12000 no longer fits.
        await startOrder(variant12000, { arrange: false });
        const again = await eligibility();
        expect(again?.isEligible).toBe(false);
        expect(again?.eligibilityMessage).toMatch(/exceeds your available credit of \S*80\.00/);
        prepaidAccountId = prepaidId;
    });

    let prepaidAccountId: number;

    it('held funds applied by concurrent passes settle each pound once (no double application)', async () => {
        await clearCart();
        const acc = (await admin('GET', `accounts/${prepaidAccountId}`)).body.account;
        expect((await admin('GET', `accounts/${prepaidAccountId}/funds`)).body.fundsHeldMinor).toBe(8000);
        // Two open invoices of 8000 each, inserted directly so no invoice.issued
        // event applies the funds before the concurrent passes below do.
        const ids: number[] = [];
        for (const n of ['INV-RACE-1', 'INV-RACE-2']) {
            const r = await raw().query(
                `INSERT INTO business_credit_invoice (accountId, channelId, customerId, invoiceNumber, currencyCode, amountMinor, status, issuedAt, dueAt, createdAt, updatedAt)
                 VALUES (?, ?, ?, ?, ?, 8000, 'open', NOW(3), DATE_ADD(NOW(3), INTERVAL 30 DAY), NOW(3), NOW(3))`,
                [prepaidAccountId, acc.channelId, acc.customerId, n, currency], { needInsertId: true },
            );
            ids.push(Number(r.insertId));
        }
        const passes = await Promise.all(Array.from({ length: 6 }, () => admin('POST', `accounts/${prepaidAccountId}/apply-credit`)));
        for (const p of passes) expect([200, 201]).toContain(p.status);
        const rows: any[] = await raw().query(`SELECT id, paidMinor, status FROM business_credit_invoice WHERE id IN (?, ?) ORDER BY id`, ids);
        const paidTotal = rows.reduce((s, r) => s + Number(r.paidMinor), 0);
        expect(paidTotal).toBe(8000);
        expect(passes.reduce((s, p) => s + Number(p.body.appliedMinor || 0), 0)).toBe(8000);
        expect((await admin('GET', `accounts/${prepaidAccountId}/funds`)).body.fundsHeldMinor).toBe(0);
        const [led] = await raw().query(`SELECT COALESCE(SUM(amountMinor), 0) AS bal FROM business_credit_ledger WHERE accountId = ? AND kind = 'payment' AND invoiceId IN (?, ?)`, [prepaidAccountId, ...ids]);
        expect(Number(led.bal)).toBe(-8000);
    });

    // ── Approval without registration (0.8.0) ─────────────────────────
    /** Every AccountRegistrationEvent (what makes a host send "verify your e-mail address"), by login. */
    const registrations: string[] = [];
    const resetPassword = (token: string, password: string) => shopClient.query(gql`mutation ($t: String!, $p: String!) {
        resetPassword(token: $t, password: $p) { __typename ... on CurrentUser { identifier } ... on ErrorResult { errorCode message } }
    }`, { t: token, p: password });
    const customerByEmail = async (email: string) => (await adminClient.query(gql`query ($e: String!) {
        customers(options: { filter: { emailAddress: { eq: $e } } }) { items { id title firstName lastName phoneNumber user { identifier verified } } }
    }`, { e: email })).customers.items as any[];
    /** The one-time token in the set-password link of the approval e-mail to `to`. */
    async function setPasswordToken(to: string): Promise<{ token: string; text: string; html: string }> {
        const m = await waitFor(() => sent.find(x => x.to === to && /has been approved/i.test(x.subject)), `approval e-mail to ${to}`);
        const link = /https?:\/\/\S+\/password-reset\?token=(\S+)/.exec(m.text);
        if (!link) throw new Error(`no set-password link in: ${m.text}`);
        return { token: decodeURIComponent(link[1]), text: m.text, html: m.html || '' };
    }

    it('a business that applied without registering is approved: a customer is created and e-mailed a link to choose a password', async () => {
        const GUEST = 'dana.guest@guest-e2e.test';
        const GUEST_PASSWORD = 'guest-e2e-pass-456';
        const sub = ((server as any).app.get(EventBus) as EventBus).ofType(AccountRegistrationEvent)
            .subscribe(e => registrations.push(String(e.user?.identifier)));
        try {
            // As a host's guest form files it (e.g. ELITE's public /business/credit-application): no customer, no session.
            const accounts = (server as any).app.get(AccountsService) as AccountsService;
            const app = await accounts.submitApplication(1, {
                email: GUEST, companyName: 'Guest Trading Ltd', companyNumber: '07654321', contactName: 'Mrs Dana Q Guest', phone: '020 7946 0001',
                requestedLimitMinor: 30000, requestedTermsDays: 30,
            } as any, { byAdmin: true, actor: 'storefront form (guest)' });
            expect(app.customerId).toBeNull();
            expect(await customerByEmail(GUEST)).toHaveLength(0);

            const approved = await admin('POST', `applications/${app.id}/approve`, { creditLimitMinor: 30000, termsDays: 30 });
            expect(approved.status).toBe(200);
            expect(approved.body.customerCreated).toBe(true);
            expect(approved.body.needsPassword).toBe(true);
            expect(approved.body.application.status).toBe('approved');
            expect(approved.body.account.status).toBe('active');
            expect(approved.body.account.creditLimitMinor).toBe(30000);
            const guestAccountId = approved.body.account.id;

            const [c] = await customerByEmail(GUEST);
            expect([c.title, c.firstName, c.lastName, c.phoneNumber]).toEqual(['Mrs', 'Dana', 'Q Guest', '020 7946 0001']);
            expect(c.user).toEqual({ identifier: GUEST, verified: false });
            expect(approved.body.application.customerId).toBe(num(c.id));

            // The approval e-mail has the set-password link, as text and as the button; no registration event, so no "verify your e-mail".
            const { token, text, html } = await setPasswordToken(GUEST);
            expect(text).toMatch(/We have set up an account for you on our website with this e-mail address/);
            expect(html).toContain('Choose your password');
            expect(registrations).not.toContain(GUEST);

            // The token is not kept in the audit trail.
            const detail = await admin('GET', `accounts/${guestAccountId}`);
            expect(detail.body.events.map((e: any) => e.type)).toContain('application.approved');
            expect(JSON.stringify(detail.body.events)).not.toContain(token);

            // No password yet: nobody can sign in.
            const blocked = await shopClient.query(gql`mutation ($u: String!, $p: String!) { login(username: $u, password: $p) { __typename } }`, { u: GUEST, p: '' })
                .catch((e: any) => ({ login: { __typename: `refused: ${e?.message}` } }));
            expect(blocked.login.__typename).not.toBe('CurrentUser');

            // Choosing a password through the link verifies the login; signed in, the account is theirs.
            await shopClient.asAnonymousUser();
            expect((await resetPassword(token, GUEST_PASSWORD)).resetPassword.__typename).toBe('CurrentUser');
            await shopClient.asUserWithCredentials(GUEST, GUEST_PASSWORD);
            const my = await mine('GET', 'account');
            expect(my.status).toBe(200);
            expect(my.body.account?.id).toBe(guestAccountId);
            expect(my.body.account?.status).toBe('active');
            expect((await customerByEmail(GUEST))[0].user.verified).toBe(true);

            // The link works once.
            expect((await resetPassword(token, 'another-pass-789')).resetPassword.__typename).toBe('PasswordResetTokenInvalidError');
        } finally {
            sub.unsubscribe();
            await shopClient.asUserWithCredentials(CUSTOMER_EMAIL, CUSTOMER_PASSWORD);
        }
    });

    it('a guest-checkout customer (no login) is given one on approval, with the set-password link', async () => {
        const SHOPPER = 'guest.shopper@guest-e2e.test';
        // A guest checkout: a customer record without a login.
        await shopClient.asAnonymousUser();
        const add = await shop('addItemToOrder', gql`mutation ($id: ID!) {
            addItemToOrder(productVariantId: $id, quantity: 1) { ... on Order { id } ... on ErrorResult { errorCode message } }
        }`, { id: variant12000 });
        expect(add.addItemToOrder.id).toBeTruthy();
        const guest = await shop('setCustomerForOrder', gql`mutation ($input: CreateCustomerInput!) {
            setCustomerForOrder(input: $input) { ... on Order { customer { id } } ... on ErrorResult { errorCode message } }
        }`, { input: { emailAddress: SHOPPER, firstName: 'Gus', lastName: 'Shopper' } });
        const shopperId = num(guest.setCustomerForOrder.customer.id);
        expect((await customerByEmail(SHOPPER))[0].user).toBeNull();

        const accounts = (server as any).app.get(AccountsService) as AccountsService;
        const app = await accounts.submitApplication(1, { email: SHOPPER, companyName: 'Shopper Supplies Ltd', requestedLimitMinor: 10000 } as any,
            { byAdmin: true, actor: 'storefront form (guest)' });
        expect(app.customerId).toBe(shopperId);

        const sub = ((server as any).app.get(EventBus) as EventBus).ofType(AccountRegistrationEvent)
            .subscribe(e => registrations.push(String(e.user?.identifier)));
        const approved = await admin('POST', `applications/${app.id}/approve`, { creditLimitMinor: 10000 });
        expect(approved.status).toBe(200);
        expect(approved.body.customerCreated).toBe(false);
        expect(approved.body.needsPassword).toBe(true);
        const after = await customerByEmail(SHOPPER);
        expect(after).toHaveLength(1);
        expect(num(after[0].id)).toBe(shopperId);
        expect(after[0].user).toEqual({ identifier: SHOPPER, verified: false });

        const { token } = await setPasswordToken(SHOPPER);
        sub.unsubscribe();
        expect(registrations).not.toContain(SHOPPER);
        try {
            expect((await resetPassword(token, 'shopper-pass-321')).resetPassword.__typename).toBe('CurrentUser');
            await shopClient.asUserWithCredentials(SHOPPER, 'shopper-pass-321');
            expect((await mine('GET', 'account')).body.account?.id).toBe(approved.body.account.id);
        } finally {
            await shopClient.asUserWithCredentials(CUSTOMER_EMAIL, CUSTOMER_PASSWORD);
        }
    });

    // ── A £0.00 limit on agreed terms (0.9.0) ─────────────────────────
    it('with "a £0.00 limit means no fixed limit" on, a £0.00 account pays on account on its terms; switched off it is prepaid only again', async () => {
        await adminClient.asSuperAdmin();
        const on = await admin('POST', 'config', { zeroLimitNoLimit: true });
        expect(on.status).toBe(200);
        expect(on.body.config.zeroLimitNoLimit).toBe(true);
        try {
            const detail = await admin('GET', `accounts/${prepaidAccountId}`);
            expect(detail.body.account.creditLimitMinor).toBe(0);
            expect(detail.body.account.noLimit).toBe(true);
            expect(detail.body.availability.noLimit).toBe(true);
            const graceDays = Number(detail.body.account.graceDays) || 0;

            await shopClient.asUserWithCredentials(SECOND_EMAIL, CUSTOMER_PASSWORD);
            await clearCart();
            const my = await mine('GET', 'account');
            expect(my.body.account.noLimit).toBe(true);
            expect(my.body.availability.noLimit).toBe(true);
            expect(my.body.availability.availableMinor).toBe(0);
            const exposureBefore = my.body.availability.exposureMinor;

            // Nothing held, nothing available — and a £400.00 order still goes on account, due in 30 days.
            const order = await startOrder(variant40000);
            expect(order.totalWithTax).toBe(40000);
            expect((await eligibility())?.isEligible).toBe(true);
            const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: null });
            expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
            const payment = paid.addPaymentToOrder.payments[0];
            const pub = payment.metadata?.public;
            expect(pub.amountMinor).toBe(40000);
            expect(pub.termsDays).toBe(30);
            const due = new Date(pub.dueAt).getTime();
            expect(due).toBeGreaterThan(Date.now() + 29 * 86_400_000);
            expect(due).toBeLessThan(Date.now() + 31 * 86_400_000);
            const after = await mine('GET', 'account');
            expect(after.body.availability.exposureMinor).toBe(exposureBefore + 40000);
            expect(after.body.availability.noLimit).toBe(true);
            const dash = await admin('GET', 'dashboard');
            const top = (dash.body.topExposures || []).find((t: any) => t.accountId === prepaidAccountId);
            expect(top?.noLimit).toBe(true);
            expect((dash.body.topExposures || []).filter((t: any) => t.noLimit).map((t: any) => t.accountId)).toEqual([prepaidAccountId]);
            const issued = await mail(new RegExp(`Invoice ${payment.transactionId} from HULO Test Ltd`));
            expect(issued.to).toBe(SECOND_EMAIL);
            expect(issued.text).toMatch(/Available credit now: No fixed limit\n/);
            expect(issued.text).not.toMatch(/\(limit /);

            // No fixed limit is not a blank cheque: an overdue invoice still holds new orders back.
            const invoices = await admin('GET', `invoices?accountId=${prepaidAccountId}`);
            const row = (invoices.body.items || []).find((i: any) => i.invoiceNumber === payment.transactionId);
            expect(row).toBeTruthy();
            await raw().query('UPDATE business_credit_invoice SET dueAt = ? WHERE id = ?', [sqlDate(daysAgo(graceDays + 3)), row.id]);
            try {
                await startOrder(variant12000, { arrange: false });
                const held = await eligibility();
                expect(held?.isEligible).toBe(false);
                expect(held?.eligibilityMessage).toMatch(/overdue/i);
            } finally {
                await raw().query('UPDATE business_credit_invoice SET dueAt = ? WHERE id = ?', [sqlDate(new Date(due)), row.id]);
            }
            expect((await eligibility())?.isEligible).toBe(true);
        } finally {
            await adminClient.asSuperAdmin();
            const off = await admin('POST', 'config', { zeroLimitNoLimit: false });
            expect(off.body.config.zeroLimitNoLimit).toBe(false);
        }
        try {
            // Switched off, £0.00 means prepaid funds only: the same cart no longer fits.
            const refused = await eligibility();
            expect(refused?.isEligible).toBe(false);
            expect(refused?.eligibilityMessage).toMatch(/exceeds your available credit of \S*0\.00/);
            expect((await mine('GET', 'account')).body.account.noLimit).toBe(false);
            await clearCart();
        } finally {
            await shopClient.asUserWithCredentials(CUSTOMER_EMAIL, CUSTOMER_PASSWORD);
        }
    });
});
