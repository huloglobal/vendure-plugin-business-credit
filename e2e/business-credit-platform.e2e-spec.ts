// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { dummyPaymentHandler, mergeConfig, TransactionalConnection } from '@vendure/core';
import { createTestEnvironment, testConfig } from '@vendure/testing';
import gql from 'graphql-tag';
import { initialData } from '../../../e2e-shared/initial-data';
import { e2eDatabase } from '../../../e2e-shared/db';
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { BusinessCreditPlugin } from '../src/plugin';
import { configureBusinessCredit } from '../src/runtime';
import { rateLimiter } from '../src/rate-limit';
import { MailerService } from '../src/dunning';

/**
 * 0.3.0 "credit customer platform": invitations, multi-user accounts
 * (members), auto-approval, review dates, payment plans and the reward
 * points programme. Same MariaDB harness as `business-credit.e2e-spec.ts`,
 * on its own port and database so the two suites never share state.
 * SKIPPED unless FP_E2E_DB_HOST / PORT / USER / PASS are set.
 */
const DB = e2eDatabase({ legacyPrefix: 'FP' });

const PORT = Number(process.env.BC2_E2E_PORT || 3069);
const BASE = `http://localhost:${PORT}`;
const PASSWORD = 'bc-platform-pass-123';
const OWNER_EMAIL = 'owner@platform-e2e.test';
const BUYER_EMAIL = 'buyer@platform-e2e.test';
const VIEWER_EMAIL = 'viewer@platform-e2e.test';
const INVITEE_EMAIL = 'invitee@platform-e2e.test';
const OTHER_EMAIL = 'other@platform-e2e.test';
const AUTO_EMAIL = 'auto@platform-e2e.test';
const MANUAL_EMAIL = 'manual@platform-e2e.test';
const LOYAL_EMAIL = 'loyal@platform-e2e.test';
const NOTIFY_EMAIL = 'credit-desk@platform-e2e.test';
const run = DB.describe;

interface SentMail { from: string; to: string; replyTo?: string; subject: string; text: string; html?: string }

run(`@huloglobal/vendure-plugin-business-credit 0.3.0 platform (${DB.label})`, () => {
    const config = mergeConfig(testConfig, {
        apiOptions: { port: PORT },
        dbConnectionOptions: DB.dbConnectionOptions,
        // A card-like method that settles at once, for orders that are not on account
        // (auto-approval facts, loyalty earning through the PaymentSettled transition).
        paymentOptions: { paymentMethodHandlers: [dummyPaymentHandler] },
        plugins: [
            BusinessCreditPlugin.init({
                publicBaseUrl: BASE,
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
    let premiumOn = true;

    beforeAll(async () => {
        await server.init({ initialData, productsCsvPath: '', customerCount: 0 } as any);
        // No licence in CI: unlock the premium paths the way a licence would.
        configureBusinessCredit({ hasPremiumAccess: () => premiumOn });
        ((server as any).app.get(MailerService) as MailerService).setSender(async m => { sent.push(m); });
        await adminClient.asSuperAdmin();
    }, 120_000);

    afterAll(async () => {
        await server.destroy();
    });

    // ── Helpers ────────────────────────────────────────────────────────
    async function shop(label: string, doc: any, vars?: any): Promise<any> {
        try { return await shopClient.query(doc, vars); }
        catch (e: any) { throw new Error(`${label}: ${e?.message || e}`); }
    }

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
    /** The first email after index `from` whose subject matches. */
    const mailAfter = (from: number, re: RegExp) => waitFor(() => sent.slice(from).find(m => re.test(m.subject)), `email matching ${re}`);
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    /** `YYYY-MM-DD HH:MM:SS.mmm` UTC — the format the plugin writes DATETIME(3) columns with. */
    const sqlDate = (d: Date) => d.toISOString().slice(0, 23).replace('T', ' ');
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
    const daysAhead = (n: number) => new Date(Date.now() + n * 86_400_000);

    let variant12000: string;
    let variant40000: string;
    let shippingId: string;
    const customerIds: Record<string, number> = {};
    let ownerAccountId: number;
    let currency = 'GBP';

    async function createCustomer(email: string, firstName: string, lastName: string): Promise<number> {
        await adminClient.asSuperAdmin();
        const { createCustomer } = await adminClient.query(gql`mutation ($input: CreateCustomerInput!, $password: String) {
            createCustomer(input: $input, password: $password) { ... on Customer { id emailAddress } ... on ErrorResult { errorCode message } }
        }`, { input: { emailAddress: email, firstName, lastName }, password: PASSWORD });
        if (!createCustomer.id) throw new Error(`createCustomer(${email}) failed: ${JSON.stringify(createCustomer)}`);
        customerIds[email] = num(createCustomer.id);
        return customerIds[email];
    }
    const signIn = (email: string) => shopClient.asUserWithCredentials(email, PASSWORD);

    /** One-off catalogue, shipping and the two payment methods. */
    async function ensureCatalogue() {
        await adminClient.asSuperAdmin();
        const { taxCategories } = await adminClient.query(gql`{ taxCategories { items { id isDefault } } }`);
        if (!taxCategories.items.length) {
            await adminClient.query(gql`mutation { createTaxCategory(input: { name: "Standard", isDefault: true }) { id } }`);
        }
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
        variant12000 = await product('bcp-goods-120', 'BCP-12000', 12000);
        variant40000 = await product('bcp-goods-400', 'BCP-40000', 40000);

        const { shippingMethods } = await adminClient.query(gql`{ shippingMethods { items { id code } } }`);
        shippingId = shippingMethods.items.find((m: any) => m.code === 'bcp-e2e-ship')?.id;
        if (!shippingId) {
            const { createShippingMethod } = await adminClient.query(gql`mutation {
                createShippingMethod(input: {
                    code: "bcp-e2e-ship", fulfillmentHandler: "manual-fulfillment",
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
        if (!paymentMethods.items.some((m: any) => m.code === 'test-card')) {
            await adminClient.query(gql`mutation {
                createPaymentMethod(input: {
                    code: "test-card", enabled: true,
                    translations: [{ languageCode: en, name: "Test card" }],
                    handler: { code: "dummy-payment-handler", arguments: [{ name: "automaticSettle", value: "true" }] }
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
            setOrderShippingAddress(input: { fullName: "Platform Buyer", streetLine1: "1 High St", city: "London", postalCode: "SW1A 1AA", countryCode: "GB" }) { ... on Order { id } ... on ErrorResult { errorCode message } }
        }`);
        const ship = await shop('setOrderShippingMethod', gql`mutation ($id: [ID!]!) {
            setOrderShippingMethod(shippingMethodId: $id) { ... on Order { id code totalWithTax } ... on ErrorResult { errorCode message } }
        }`, { id: [shippingId] });
        expect(ship.setOrderShippingMethod.id).toBeTruthy();
        if (opts.arrange !== false) await arrangePayment();
        return { id: ship.setOrderShippingMethod.id, code: ship.setOrderShippingMethod.code, totalWithTax: ship.setOrderShippingMethod.totalWithTax };
    }

    async function arrangePayment(): Promise<void> {
        const trans = await shop('transitionOrderToState', gql`mutation {
            transitionOrderToState(state: "ArrangingPayment") { ... on Order { id code state } ... on ErrorResult { errorCode message } }
        }`);
        expect(trans.transitionOrderToState.state).toBe('ArrangingPayment');
    }

    const PAY_ON_ACCOUNT = gql`mutation ($po: String) {
        addPaymentToOrder(input: { method: "business-credit", metadata: { purchaseOrder: $po } }) {
            ... on Order { id code state totalWithTax payments { id state method transactionId metadata } }
            ... on ErrorResult { errorCode message }
            ... on IneligiblePaymentMethodError { eligibilityCheckerMessage }
            ... on PaymentDeclinedError { paymentErrorMessage }
        }
    }`;
    const PAY_BY_CARD = gql`mutation {
        addPaymentToOrder(input: { method: "test-card", metadata: {} }) {
            ... on Order { id code state totalWithTax payments { id state method } }
            ... on ErrorResult { errorCode message }
        }
    }`;
    const ACTIVE_ORDER = gql`{ activeOrder { id code state subTotalWithTax totalWithTax surcharges { id sku description priceWithTax } } }`;

    /** Empties the signed-in customer's active cart. */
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

    /** A card order that settles at once for the signed-in customer. */
    async function cardOrder(variantId: string): Promise<{ id: number; code: string; totalWithTax: number }> {
        await startOrder(variantId);
        const paid = await shop('addPaymentToOrder', PAY_BY_CARD);
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        return { id: num(paid.addPaymentToOrder.id), code: paid.addPaymentToOrder.code, totalWithTax: paid.addPaymentToOrder.totalWithTax };
    }

    const monthsFromNow = (iso: string) => (new Date(iso).getTime() - Date.now()) / (30.4 * 86_400_000);

    // ── Setup ──────────────────────────────────────────────────────────
    it('the channel config carries the 0.3.0 fields and an admin opens the company account', async () => {
        await ensureCatalogue();
        for (const [email, first, last] of [
            [OWNER_EMAIL, 'Olivia', 'Owner'], [BUYER_EMAIL, 'Ben', 'Buyer'], [VIEWER_EMAIL, 'Vera', 'Viewer'],
            [INVITEE_EMAIL, 'Ivy', 'Invitee'], [OTHER_EMAIL, 'Oscar', 'Other'], [AUTO_EMAIL, 'Alan', 'Auto'],
            [MANUAL_EMAIL, 'Mia', 'Manual'], [LOYAL_EMAIL, 'Liam', 'Loyal'],
        ]) await createCustomer(email, first, last);

        const before = await admin('GET', 'config');
        expect(before.status).toBe(200);
        currency = before.body.config.currencyCode;
        expect(before.body.config.autoApproveEnabled).toBe(false);
        expect(before.body.config.autoApproveRequireCompanyNumber).toBe(true);
        expect(before.body.config.autoApproveMinOrders).toBe(1);
        expect(before.body.config.reviewEveryMonths).toBe(12);
        expect(before.body.config.invitationDays).toBe(14);
        expect(before.body.config.allowCustomerPlanRequests).toBe(true);
        expect(before.body.config.allowMemberManagement).toBe(true);

        const updated = await admin('POST', 'config', {
            businessName: 'HULO Test Ltd', notifyEmail: NOTIFY_EMAIL, remittanceText: 'Pay by BACS to 12-34-56 12345678.',
            lateFeePercentMonthly: 2, defaultTermsDays: 30, invitationDays: 10,
        });
        expect(updated.status).toBe(200);
        expect(updated.body.config.notifyEmail).toBe(NOTIFY_EMAIL);
        expect(updated.body.config.invitationDays).toBe(10);
        expect(updated.body.config.lateFeePercentMonthly).toBe(2);

        const created = await admin('POST', 'accounts', { customerId: customerIds[OWNER_EMAIL], creditLimitMinor: 100000, termsDays: 30, companyName: 'Platform Co' });
        expect(created.status).toBe(201);
        expect(created.body.account.status).toBe('active');
        expect(created.body.account.accountRef).toBe('BC-000001');
        expect(created.body.account.reviewDue).toBe(false);
        expect(created.body.account.reviewAt).toBeTruthy();
        expect(monthsFromNow(created.body.account.reviewAt)).toBeGreaterThan(11.5);
        expect(monthsFromNow(created.body.account.reviewAt)).toBeLessThan(12.5);
        ownerAccountId = created.body.account.id;

        const detail = await admin('GET', `accounts/${ownerAccountId}`);
        expect(detail.body.members).toEqual([]);
        expect(detail.body.events.map((e: any) => e.type)).toContain('account.created');
    });

    // ── Invitations ────────────────────────────────────────────────────
    let inviteToken: string;
    let invitationId: number;
    let expiredToken: string;

    it('an admin invites a business by e-mail; the public lookup shows the terms with a masked address', async () => {
        const before = sent.length;
        const bad = await admin('POST', 'invitations', { email: 'not-an-email', creditLimitMinor: 30000 });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('email_required');
        const noLimit = await admin('POST', 'invitations', { email: INVITEE_EMAIL, creditLimitMinor: 0 });
        expect(noLimit.status).toBe(400);
        expect(noLimit.body.error).toBe('bad_limit');

        const created = await admin('POST', 'invitations', {
            email: INVITEE_EMAIL.toUpperCase(), creditLimitMinor: 30000, termsDays: 14, companyName: 'Invited Co', message: 'Welcome aboard — order now, pay in 14 days.',
        });
        expect(created.status).toBe(201);
        const inv = created.body.invitation;
        expect(inv.status).toBe('pending');
        expect(inv.email).toBe(INVITEE_EMAIL);
        expect(inv.customerId).toBe(customerIds[INVITEE_EMAIL]);
        expect(inv.creditLimitMinor).toBe(30000);
        expect(inv.termsDays).toBe(14);
        expect(inv.token).toMatch(/^[0-9a-f]{64}$/);
        expect(inv.acceptUrl).toBe(`${BASE}/account/credit/accept?token=${inv.token}`);
        expect(inv.sentCount).toBe(1);
        const expiresIn = (new Date(inv.expiresAt).getTime() - Date.now()) / 86_400_000;
        expect(expiresIn).toBeGreaterThan(9.9);
        expect(expiresIn).toBeLessThan(10.1);
        inviteToken = inv.token;
        invitationId = inv.id;

        const email = await mailAfter(before, /HULO Test Ltd has invited you to open a credit account/);
        expect(email.to).toBe(INVITEE_EMAIL);
        expect(email.text).toContain(inv.acceptUrl);
        expect(email.text).toMatch(/Credit limit: \S*300\.00/);
        expect(email.text).toMatch(/Payment terms: 14 days/);
        expect(email.text).toMatch(/Welcome aboard/);
        expect(email.text).toMatch(/Invited Co/);

        // Public lookup for the accept page: no session, masked e-mail, no token echoed.
        const pub = await rest(undefined, 'GET', `invitations/${inv.token}`);
        expect(pub.status).toBe(200);
        expect(pub.body.invitation).toEqual(expect.objectContaining({
            status: 'pending', email: 'in***@platform-e2e.test', companyName: 'Invited Co', creditLimitMinor: 30000, noLimit: false, termsDays: 14, businessName: 'HULO Test Ltd',
        }));
        expect(pub.body.invitation.token).toBeUndefined();
        expect(pub.body.invitation.message).toMatch(/Welcome aboard/);
        const unknown = await rest(undefined, 'GET', `invitations/${'0'.repeat(64)}`);
        expect(unknown.status).toBe(404);
        const malformed = await rest(undefined, 'GET', 'invitations/not-a-token');
        expect(malformed.status).toBe(404);

        const dup = await admin('POST', 'invitations', { email: INVITEE_EMAIL, creditLimitMinor: 10000 });
        expect(dup.status).toBe(409);
        expect(dup.body.error).toBe('invitation_pending');
        expect(dup.body.invitationId).toBe(invitationId);

        const resent = await admin('POST', `invitations/${invitationId}/resend`);
        expect(resent.status).toBe(200);
        expect(resent.body.invitation.sentCount).toBe(2);
        expect(resent.body.invitation.token).toBe(inviteToken);
        await waitFor(() => sent.slice(before).filter(m => /has invited you/.test(m.subject) && m.to === INVITEE_EMAIL).length >= 2 ? true : null, 'second invitation email');

        const list = await admin('GET', 'invitations?status=pending');
        expect(list.status).toBe(200);
        expect(list.body.items.map((i: any) => i.id)).toEqual([invitationId]);
        expect(list.body.premium).toBe(true);
        const byEmail = await admin('GET', 'invitations?email=invitee');
        expect(byEmail.body.total).toBe(1);
    });

    it('the invitee accepts once signed in with the matching e-mail; mismatches, expiry and revocation are refused', async () => {
        const before = sent.length;
        await signIn(OTHER_EMAIL);
        const mismatch = await mine('POST', 'invitations/accept', { token: inviteToken });
        expect(mismatch.status).toBe(403);
        expect(mismatch.body.error).toBe('email_mismatch');
        const empty = await mine('POST', 'invitations/accept', {});
        expect(empty.status).toBe(400);
        expect(empty.body.error).toBe('token_required');
        const nobody = await rest(undefined, 'POST', 'my/invitations/accept', { token: inviteToken });
        expect(nobody.status).toBe(401);

        await signIn(INVITEE_EMAIL);
        const none = await mine('GET', 'account');
        expect(none.body.account).toBeNull();
        const accepted = await mine('POST', 'invitations/accept', { token: inviteToken });
        expect(accepted.status).toBe(201);
        expect(accepted.body.invitation.status).toBe('accepted');
        expect(accepted.body.invitation.companyName).toBe('Invited Co');
        expect(accepted.body.account.status).toBe('active');
        expect(accepted.body.account.creditLimitMinor).toBe(30000);
        expect(accepted.body.account.termsDays).toBe(14);
        expect(accepted.body.account.companyName).toBe('Invited Co');
        expect(accepted.body.availability.availableMinor).toBe(30000);
        const invitedAccountId = accepted.body.account.id;

        const my = await mine('GET', 'account');
        expect(my.body.account.status).toBe('active');
        expect(my.body.role).toBe('owner');
        expect(my.body.isOwner).toBe(true);
        expect(my.body.availability.availableMinor).toBe(30000);
        expect(my.body.canApply).toBe(false);

        const detail = await admin('GET', `accounts/${invitedAccountId}`);
        expect(detail.body.account.approvedBy).toBe('invitation');
        expect(detail.body.account.billingEmail).toBe(INVITEE_EMAIL);
        expect(monthsFromNow(detail.body.account.reviewAt)).toBeGreaterThan(11.5);
        expect(detail.body.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['account.created', 'invitation.accepted']));

        const notice = await mailAfter(before, /Credit account invitation accepted: Invited Co/);
        expect(notice.to).toBe(NOTIFY_EMAIL);
        expect(notice.text).toContain(INVITEE_EMAIL);
        expect(notice.text).toMatch(/Credit limit: \S*300\.00/);

        const again = await mine('POST', 'invitations/accept', { token: inviteToken });
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('invitation_not_pending');
        const pub = await rest(undefined, 'GET', `invitations/${inviteToken}`);
        expect(pub.body.invitation.status).toBe('accepted');
        const revokeAccepted = await admin('POST', `invitations/${invitationId}/revoke`);
        expect(revokeAccepted.status).toBe(409);
        expect(revokeAccepted.body.error).toBe('invitation_accepted');

        // An invitation for a customer who already holds an account is refused.
        const holds = await admin('POST', 'invitations', { email: OWNER_EMAIL, creditLimitMinor: 10000 });
        expect(holds.status).toBe(409);
        expect(holds.body.error).toBe('account_exists');

        // Expired: the row is still `pending` until the daily pass, but reads and accepts as expired.
        const late = await admin('POST', 'invitations', { email: OTHER_EMAIL, creditLimitMinor: 5000, companyName: 'Late Co' });
        expect(late.status).toBe(201);
        expiredToken = late.body.invitation.token;
        await raw().query('UPDATE business_credit_invitation SET expiresAt = ? WHERE id = ?', [sqlDate(daysAgo(1)), late.body.invitation.id]);
        const pubLate = await rest(undefined, 'GET', `invitations/${expiredToken}`);
        expect(pubLate.body.invitation.status).toBe('expired');
        await signIn(OTHER_EMAIL);
        const expired = await mine('POST', 'invitations/accept', { token: expiredToken });
        expect(expired.status).toBe(409);
        expect(expired.body.error).toBe('invitation_expired');
        const listExpired = await admin('GET', 'invitations?status=expired');
        expect(listExpired.body.items.map((i: any) => i.id)).toEqual([late.body.invitation.id]);
        const resendExpired = await admin('POST', `invitations/${late.body.invitation.id}/resend`);
        expect(resendExpired.status).toBe(409);

        // Revoked.
        const rev = await admin('POST', 'invitations', { email: 'revoked@platform-e2e.test', creditLimitMinor: 5000 });
        expect(rev.status).toBe(201);
        const revoked = await admin('POST', `invitations/${rev.body.invitation.id}/revoke`);
        expect(revoked.status).toBe(200);
        expect(revoked.body.invitation.status).toBe('revoked');
        const pubRevoked = await rest(undefined, 'GET', `invitations/${rev.body.invitation.token}`);
        expect(pubRevoked.body.invitation.status).toBe('revoked');

        // The daily pass marks the expired row and reports it.
        const report = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(report.status).toBe(200);
        expect(report.body.invitationsExpired).toBe(1);
        expect(report.body.reviewsDue).toBe(0);
        expect(report.body.planInstalmentsOverdue).toBe(0);
        expect(report.body.errors).toBe(0);
        const [row] = await raw().query('SELECT status FROM business_credit_invitation WHERE token = ?', [expiredToken]);
        expect(row.status).toBe('expired');
        const again2 = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(again2.body.invitationsExpired).toBe(0);
    });

    // ── Members ────────────────────────────────────────────────────────
    let buyerMemberId: number;
    let viewerMemberId: number;

    it('the account holder adds a buyer and a viewer; each sees the company account in their role', async () => {
        const before = sent.length;
        await signIn(OWNER_EMAIL);
        const my = await mine('GET', 'account');
        expect(my.body.role).toBe('owner');
        expect(my.body.isOwner).toBe(true);
        expect(my.body.memberManagement).toBe(true);

        const buyer = await mine('POST', 'members', { email: BUYER_EMAIL, role: 'buyer' });
        expect(buyer.status).toBe(201);
        // Added from the storefront = invited: pending until the colleague accepts, and
        // nothing about them (name, customer id) is disclosed to the holder before that.
        expect(buyer.body.member).toEqual(expect.objectContaining({ role: 'buyer', email: BUYER_EMAIL, status: 'pending', name: null }));
        expect(buyer.body.member.customerId).toBeUndefined();
        buyerMemberId = buyer.body.member.id;
        const viewer = await mine('POST', 'members', { email: VIEWER_EMAIL, role: 'viewer' });
        expect(viewer.status).toBe(201);
        expect(viewer.body.member.role).toBe('viewer');
        expect(viewer.body.member.status).toBe('pending');
        viewerMemberId = viewer.body.member.id;
        const invitedMail = await waitFor(() => sent.slice(before).find(m => /invited you to the Platform Co credit account/.test(m.subject) && m.to === BUYER_EMAIL), 'member invitation');
        expect(invitedMail.text).toContain(`${BASE}/account/credit`);

        // Consent: a pending invitee does not act on the company account — no account, no pay on account.
        await signIn(BUYER_EMAIL);
        const pendingView = await mine('GET', 'account');
        expect(pendingView.body.account).toBeNull();
        expect(pendingView.body.memberInvitations).toEqual([expect.objectContaining({ id: buyerMemberId, role: 'buyer', companyName: 'Platform Co' })]);
        await startOrder(variant12000, { arrange: false });
        expect((await eligibility())?.isEligible).toBe(false);
        await clearCart();
        // Someone else cannot answer the invitation for them.
        await signIn(VIEWER_EMAIL);
        const wrongPerson = await mine('POST', `memberships/${buyerMemberId}/accept`);
        expect(wrongPerson.status).toBe(404);
        // A colleague can decline; the holder sees the row go.
        await signIn(OWNER_EMAIL);
        const declineMe = await mine('POST', 'members', { email: MANUAL_EMAIL, role: 'buyer' });
        expect(declineMe.status).toBe(201);
        await signIn(MANUAL_EMAIL);
        const invites = await mine('GET', 'memberships');
        expect(invites.body.items.map((i: any) => i.id)).toEqual([declineMe.body.member.id]);
        const declined = await mine('POST', `memberships/${declineMe.body.member.id}/decline`);
        expect(declined.status).toBe(200);
        expect((await mine('GET', 'account')).body.account).toBeNull();
        expect((await mine('GET', 'memberships')).body.items).toEqual([]);
        // The two colleagues accept.
        await signIn(BUYER_EMAIL);
        const accepted = await mine('POST', `memberships/${buyerMemberId}/accept`);
        expect(accepted.status).toBe(200);
        expect(accepted.body.account.accountRef).toBe('BC-000001');
        expect(accepted.body.role).toBe('buyer');
        expect((await mine('POST', `memberships/${buyerMemberId}/accept`)).status).toBe(404);
        await signIn(VIEWER_EMAIL);
        expect((await mine('POST', `memberships/${viewerMemberId}/accept`)).status).toBe(200);
        await signIn(OWNER_EMAIL);

        // 0.5.0: colleague invitations are limited to 5 an hour per account; the refusal cases below are
        // separate attempts, so start them with a fresh window (the limit itself is tested in the parity suite).
        rateLimiter.reset();
        const dup = await mine('POST', 'members', { email: BUYER_EMAIL, role: 'buyer' });
        expect(dup.status).toBe(409);
        expect(dup.body.error).toBe('already_member');
        expect(dup.body.memberId).toBe(buyerMemberId);
        const self = await mine('POST', 'members', { email: OWNER_EMAIL, role: 'buyer' });
        expect(self.status).toBe(409);
        expect(self.body.error).toBe('is_owner');
        const stranger = await mine('POST', 'members', { email: 'nobody@platform-e2e.test', role: 'buyer' });
        expect(stranger.status).toBe(404);
        expect(stranger.body.error).toBe('no_customer');
        const badRole = await mine('POST', 'members', { email: AUTO_EMAIL, role: 'owner' });
        expect(badRole.status).toBe(400);
        expect(badRole.body.error).toBe('bad_role');
        const owns = await mine('POST', 'members', { email: INVITEE_EMAIL, role: 'buyer' });
        expect(owns.status).toBe(409);
        expect(owns.body.error).toBe('owns_account');

        const list = await mine('GET', 'members');
        expect(list.status).toBe(200);
        expect(list.body.items.map((m: any) => [m.email, m.role])).toEqual([[BUYER_EMAIL, 'buyer'], [VIEWER_EMAIL, 'viewer']]);
        expect(list.body.isOwner).toBe(true);
        expect(list.body.canManage).toBe(true);
        expect(list.body.owner.email).toBe(OWNER_EMAIL);
        expect(list.body.items[0].addedBy).toBeUndefined();

        const welcome = await mailAfter(before, /You have been added to the Platform Co credit account at HULO Test Ltd/);
        expect(welcome.to).toBe(BUYER_EMAIL);
        expect(welcome.text).toMatch(/as a buyer/);
        expect(welcome.text).toContain(`${BASE}/account/credit`);
        const welcomeViewer = await waitFor(() => sent.slice(before).find(m => /You have been added/.test(m.subject) && m.to === VIEWER_EMAIL), 'viewer welcome');
        expect(welcomeViewer.text).toMatch(/as a viewer/);
        expect(welcomeViewer.text).toMatch(/cannot place orders on account/);

        // The buyer sees the company account, not their own.
        await signIn(BUYER_EMAIL);
        const asBuyer = await mine('GET', 'account');
        expect(asBuyer.body.account.accountRef).toBe('BC-000001');
        expect(asBuyer.body.account.companyName).toBe('Platform Co');
        expect(asBuyer.body.role).toBe('buyer');
        expect(asBuyer.body.isOwner).toBe(false);
        expect(asBuyer.body.canApply).toBe(false);
        const buyerList = await mine('GET', 'members');
        expect(buyerList.status).toBe(200);
        expect(buyerList.body.role).toBe('buyer');
        expect(buyerList.body.canManage).toBe(false);
        const buyerAdds = await mine('POST', 'members', { email: AUTO_EMAIL, role: 'buyer' });
        expect(buyerAdds.status).toBe(403);
        const buyerRemoves = await mine('DELETE', `members/${viewerMemberId}`);
        expect(buyerRemoves.status).toBe(403);

        await signIn(VIEWER_EMAIL);
        const asViewer = await mine('GET', 'account');
        expect(asViewer.body.account.accountRef).toBe('BC-000001');
        expect(asViewer.body.role).toBe('viewer');
        const viewerList = await mine('GET', 'members');
        expect(viewerList.status).toBe(403);

        // A customer with no account and no membership: nothing.
        await signIn(AUTO_EMAIL);
        const nobody = await mine('GET', 'members');
        expect(nobody.status).toBe(404);
        expect(nobody.body.error).toBe('no_account');
    });

    let invoice1Id: number;

    it('a buyer orders on the company account; a viewer is declined with member_viewer', async () => {
        await signIn(BUYER_EMAIL);
        const order = await startOrder(variant12000);
        expect(order.totalWithTax).toBe(12000);
        const elig = await eligibility();
        expect(elig?.isEligible).toBe(true);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-BUYER-1' });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        expect(paid.addPaymentToOrder.payments[0].transactionId).toBe('INV-000001');
        expect(paid.addPaymentToOrder.payments[0].metadata.public.accountRef).toBe('BC-000001');

        const invoices = await admin('GET', `invoices?accountId=${ownerAccountId}`);
        expect(invoices.body.total).toBe(1);
        expect(invoices.body.items[0].customerId).toBe(customerIds[OWNER_EMAIL]); // the invoice belongs to the account holder …
        expect(invoices.body.items[0].orderId).toBe(num(paid.addPaymentToOrder.id)); // … for the buyer's order
        invoice1Id = invoices.body.items[0].id;
        const myInvoices = await mine('GET', 'invoices');
        expect(myInvoices.body.total).toBe(1);
        const myInvoice = await mine('GET', `invoices/${invoice1Id}`);
        expect(myInvoice.status).toBe(200);
        expect(myInvoice.body.plan).toBeNull();

        await signIn(OWNER_EMAIL);
        const owner = await mine('GET', 'account');
        expect(owner.body.availability.exposureMinor).toBe(12000);
        expect(owner.body.availability.availableMinor).toBe(88000);

        await signIn(VIEWER_EMAIL);
        const viewerOrder = await startOrder(variant12000);
        expect(viewerOrder.totalWithTax).toBe(12000);
        const notAllowed = await eligibility();
        expect(notAllowed?.isEligible).toBe(false);
        expect(notAllowed?.eligibilityMessage).toMatch(/role does not allow placing orders on account/);
        const refused = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: null });
        expect(['INELIGIBLE_PAYMENT_METHOD_ERROR', 'PAYMENT_DECLINED_ERROR']).toContain(refused.addPaymentToOrder.errorCode);
        const message = refused.addPaymentToOrder.eligibilityCheckerMessage || refused.addPaymentToOrder.paymentErrorMessage || refused.addPaymentToOrder.message;
        expect(message).toMatch(/role does not allow/);
        await clearCart();
        const still = await admin('GET', `invoices?accountId=${ownerAccountId}`);
        expect(still.body.total).toBe(1);
    });

    it('an admin promotes the viewer to buyer, then members are removed; management can be switched off per channel', async () => {
        const members = await admin('GET', `accounts/${ownerAccountId}/members`);
        expect(members.status).toBe(200);
        expect(members.body.items.map((m: any) => m.role)).toEqual(['buyer', 'viewer']);
        expect(members.body.owner.email).toBe(OWNER_EMAIL);
        expect(members.body.items[0].addedBy).toBe(`customer:${OWNER_EMAIL}`);

        const promoted = await admin('POST', `accounts/${ownerAccountId}/members/${viewerMemberId}`, { role: 'buyer' });
        expect(promoted.status).toBe(200);
        expect(promoted.body.member.role).toBe('buyer');
        const badRole = await admin('POST', `accounts/${ownerAccountId}/members/${viewerMemberId}`, { role: 'admin' });
        expect(badRole.status).toBe(400);

        await signIn(VIEWER_EMAIL);
        expect((await mine('GET', 'account')).body.role).toBe('buyer');
        await startOrder(variant12000, { arrange: false });
        expect((await eligibility())?.isEligible).toBe(true);
        await clearCart();

        const removed = await admin('DELETE', `accounts/${ownerAccountId}/members/${viewerMemberId}`);
        expect(removed.status).toBe(200);
        expect(removed.body.ok).toBe(true);
        expect(removed.body.member.id).toBe(viewerMemberId);
        const gone = await admin('DELETE', `accounts/${ownerAccountId}/members/${viewerMemberId}`);
        expect(gone.status).toBe(404);
        expect(gone.body.error).toBe('member_not_found');
        const after = await mine('GET', 'account');
        expect(after.body.account).toBeNull();
        expect(after.body.role).toBeNull();

        // The holder removes the buyer from the storefront.
        await signIn(OWNER_EMAIL);
        const ownerRemoves = await mine('DELETE', `members/${buyerMemberId}`);
        expect(ownerRemoves.status).toBe(200);
        expect(ownerRemoves.body.member.email).toBe(BUYER_EMAIL);
        expect((await mine('GET', 'members')).body.items).toEqual([]);
        await signIn(BUYER_EMAIL);
        expect((await mine('GET', 'account')).body.account).toBeNull();
        expect((await mine('GET', 'invoices')).body.total).toBe(0);

        const events = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        expect(events.body.items.map((e: any) => e.type)).toEqual(expect.arrayContaining(['member.added', 'member.role_changed', 'member.removed']));

        // Channel switch.
        await signIn(OWNER_EMAIL);
        await admin('POST', 'config', { allowMemberManagement: false });
        expect((await mine('GET', 'account')).body.memberManagement).toBe(false);
        const off = await mine('POST', 'members', { email: BUYER_EMAIL, role: 'buyer' });
        expect(off.status).toBe(403);
        expect(off.body.error).toBe('member_management_disabled');
        expect((await mine('GET', 'members')).body.canManage).toBe(false);
        await admin('POST', 'config', { allowMemberManagement: true });
        expect((await mine('GET', 'members')).body.canManage).toBe(true);
    });

    // ── Auto-approval ──────────────────────────────────────────────────
    it('a storefront application is auto-approved when the customer meets the channel rule, else stays pending', async () => {
        const cfg = await admin('POST', 'config', {
            autoApproveEnabled: true, autoApproveMaxLimitMinor: 25000, autoApproveMinOrders: 1, autoApproveMinSpendMinor: 10000, autoApproveRequireCompanyNumber: true,
        });
        expect(cfg.body.config.autoApproveEnabled).toBe(true);
        expect(cfg.body.config.autoApproveMaxLimitMinor).toBe(25000);

        // One settled card order = enough history.
        await signIn(AUTO_EMAIL);
        const order = await cardOrder(variant12000);
        expect(order.totalWithTax).toBe(12000);
        const before = sent.length;
        const applied = await mine('POST', 'apply', { companyName: 'Auto Co', companyNumber: '09999999', requestedLimitMinor: 40000 });
        expect(applied.status).toBe(201);
        expect(applied.body.autoApproved).toBe(true);
        expect(applied.body.application.status).toBe('approved');
        expect(applied.body.application.decidedBy).toBe('auto');
        expect(applied.body.application.decisionNote).toBe('Auto-approved by rule');
        expect(applied.body.account.status).toBe('active');
        expect(applied.body.account.creditLimitMinor).toBe(25000); // requested 400.00, capped by the rule
        expect(applied.body.account.companyName).toBe('Auto Co');
        expect(applied.body.availability.availableMinor).toBe(25000);
        const my = await mine('GET', 'account');
        expect(my.body.account.status).toBe('active');
        expect(my.body.role).toBe('owner');
        const decision = await mailAfter(before, /has been approved/);
        expect(decision.to).toBe(AUTO_EMAIL);
        expect(decision.text).toMatch(/Credit limit: \S*250\.00/);
        const detail = await admin('GET', `accounts/${applied.body.account.id}`);
        expect(detail.body.account.approvedBy).toBe('auto');
        expect(detail.body.account.reviewAt).toBeTruthy();

        // No order history: the application waits for a human.
        await signIn(MANUAL_EMAIL);
        const manual = await mine('POST', 'apply', { companyName: 'Manual Co', companyNumber: '08888888', requestedLimitMinor: 10000 });
        expect(manual.status).toBe(201);
        expect(manual.body.autoApproved).toBe(false);
        expect(manual.body.application.status).toBe('pending');
        expect(manual.body.account).toBeNull();
        const queue = await admin('GET', 'applications?status=pending');
        expect(queue.body.items.map((a: any) => a.id)).toContain(manual.body.application.id);
        expect(queue.body.items.map((a: any) => a.email)).not.toContain(AUTO_EMAIL);

        await admin('POST', 'config', { autoApproveEnabled: false });
    });

    // ── Reviews ────────────────────────────────────────────────────────
    it('review dates are set on approval, flagged by the daily pass and moved on by a completed review', async () => {
        const before = sent.length;
        await raw().query('UPDATE business_credit_account SET reviewAt = ? WHERE id = ?', [sqlDate(daysAgo(2)), ownerAccountId]);
        const due = await admin('GET', 'accounts?reviewDueOnly=true');
        expect(due.body.items.map((a: any) => a.id)).toEqual([ownerAccountId]);
        expect(due.body.items[0].reviewDue).toBe(true);
        const all = await admin('GET', 'accounts');
        expect(all.body.items.filter((a: any) => a.reviewDue).length).toBe(1);
        const dash = await admin('GET', 'dashboard');
        expect(dash.body.reviewsDue).toBe(1);

        const report = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(report.body.reviewsDue).toBe(1);
        expect(report.body.errors).toBe(0);
        const notice = await mailAfter(before, /Credit account review due: Platform Co/);
        expect(notice.to).toBe(NOTIFY_EMAIL);
        expect(notice.text).toMatch(/Credit limit: \S*1,?000\.00/);
        expect(notice.text).toMatch(/Payment terms: 30 days/);
        const events = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        expect(events.body.items.map((e: any) => e.type)).toContain('account.review_due');

        // Flagged once; quiet for the next 30 days.
        const again = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(again.body.reviewsDue).toBe(0);

        const reviewed = await admin('POST', `accounts/${ownerAccountId}/review`, { note: 'Accounts filed, trade references fine.' });
        expect(reviewed.status).toBe(200);
        expect(reviewed.body.account.reviewDue).toBe(false);
        expect(reviewed.body.account.reviewNote).toBe('Accounts filed, trade references fine.');
        expect(monthsFromNow(reviewed.body.account.reviewAt)).toBeGreaterThan(11.5);
        expect(monthsFromNow(reviewed.body.account.reviewAt)).toBeLessThan(12.5);
        expect((await admin('GET', 'accounts?reviewDueOnly=true')).body.items).toEqual([]);
        expect((await admin('GET', 'dashboard')).body.reviewsDue).toBe(0);
        const events2 = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        const reviewedEvent = events2.body.items.find((e: any) => e.type === 'account.reviewed');
        expect(reviewedEvent).toBeTruthy();
        expect(reviewedEvent.payload.note).toBe('Accounts filed, trade references fine.');
        expect(reviewedEvent.payload.reviewEveryMonths).toBe(12);
    });

    // ── Payment plans ──────────────────────────────────────────────────
    let invoice2Id: number;
    let planId: number;

    it('a payment plan splits an open invoice into instalments that settlements pay off in order', async () => {
        await signIn(OWNER_EMAIL);
        const order = await startOrder(variant40000);
        expect(order.totalWithTax).toBe(40000);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-PLAN' });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        expect(paid.addPaymentToOrder.payments[0].transactionId).toBe('INV-000002');
        const inv = (await admin('GET', `invoices?accountId=${ownerAccountId}&search=INV-000002`)).body.items.find((i: any) => i.invoiceNumber === 'INV-000002');
        invoice2Id = inv.id;
        expect(inv.balanceMinor).toBe(40000);

        expect((await admin('GET', `invoices/${invoice2Id}/plan`)).body.plan).toBeNull();
        const tooFew = await admin('POST', `invoices/${invoice2Id}/plan`, { instalments: 1 });
        expect(tooFew.status).toBe(400);
        expect(tooFew.body.error).toBe('invalid_instalments');
        const mismatch = await admin('POST', `invoices/${invoice2Id}/plan`, { instalments: [{ dueAt: daysAhead(10).toISOString(), amountMinor: 10000 }, { dueAt: daysAhead(20).toISOString(), amountMinor: 10000 }] });
        expect(mismatch.status).toBe(400);
        expect(mismatch.body.error).toBe('instalments_mismatch');

        const before = sent.length;
        const created = await admin('POST', `invoices/${invoice2Id}/plan`, { instalments: 3, intervalDays: 30, note: 'Agreed by phone' });
        expect(created.status).toBe(201);
        expect(created.body.ok).toBe(true);
        const plan = created.body.plan;
        expect(plan.status).toBe('active');
        expect(plan.instalments.map((i: any) => [i.n, i.amountMinor, i.paidMinor, i.status])).toEqual([[1, 13333, 0, 'due'], [2, 13333, 0, 'due'], [3, 13334, 0, 'due']]);
        expect(plan.totalMinor).toBe(40000);
        expect(plan.remainingMinor).toBe(40000);
        expect(plan.nextInstalment).toBe(1);
        expect(plan.note).toBe('Agreed by phone');
        const firstDue = (new Date(plan.instalments[0].dueAt).getTime() - Date.now()) / 86_400_000;
        expect(firstDue).toBeGreaterThan(29.9);
        expect(firstDue).toBeLessThan(30.1);
        expect((new Date(plan.instalments[2].dueAt).getTime() - new Date(plan.instalments[0].dueAt).getTime()) / 86_400_000).toBeCloseTo(60, 3);
        expect(created.body.invoice.status).toBe('open');
        planId = plan.id;

        const email = await mailAfter(before, /Payment plan for invoice INV-000002 from HULO Test Ltd/);
        expect(email.to).toBe(OWNER_EMAIL);
        expect(email.text).toMatch(/outstanding \S*400\.00/);
        expect(email.text).toMatch(/1\. .*: \S*133\.33/);
        expect(email.text).toMatch(/3\. .*: \S*133\.34/);
        expect(email.text).toMatch(/Agreed by phone/);
        expect(email.text).toContain(`${BASE}/account/credit/invoices/${invoice2Id}`);

        const dup = await admin('POST', `invoices/${invoice2Id}/plan`, { instalments: 2 });
        expect(dup.status).toBe(409);
        expect(dup.body.error).toBe('plan_exists');
        expect(dup.body.planId).toBe(planId);
        const get = await admin('GET', `invoices/${invoice2Id}/plan`);
        expect(get.body.plan.id).toBe(planId);
        expect(get.body.plan.invoiceNumber).toBe('INV-000002');
        const list = await admin('GET', `plans?accountId=${ownerAccountId}&status=active`);
        expect(list.body.total).toBe(1);
        expect(list.body.items[0].companyName).toBe('Platform Co');
        const detail = await admin('GET', `invoices/${invoice2Id}`);
        expect(detail.body.plan.id).toBe(planId);

        // The customer sees the schedule, minus internal bookkeeping.
        const myInvoice = await mine('GET', `invoices/${invoice2Id}`);
        expect(myInvoice.body.plan.status).toBe('active');
        expect(myInvoice.body.plan.instalments.length).toBe(3);
        expect(myInvoice.body.plan.note).toBeUndefined();
        expect(myInvoice.body.plan.createdBy).toBeUndefined();
        expect(myInvoice.body.planRequests).toBe(true);
        const requestWhilePlanned = await mine('POST', `invoices/${invoice2Id}/plan/request`, { instalments: 4 });
        expect(requestWhilePlanned.status).toBe(409);
        expect(requestWhilePlanned.body.error).toBe('plan_exists');

        // The first instalment is paid off by a settlement allocated to the invoice.
        const rec = await admin('POST', 'settlements', { accountId: ownerAccountId, method: 'bank_transfer', amountMinor: 13333, reference: 'BACS PLAN 1', allocations: [{ invoiceId: invoice2Id, amountMinor: 13333 }] });
        expect(rec.status).toBe(201);
        const after = await admin('GET', `invoices/${invoice2Id}/plan`);
        expect(after.body.plan.instalments.map((i: any) => [i.paidMinor, i.status])).toEqual([[13333, 'paid'], [0, 'due'], [0, 'due']]);
        expect(after.body.plan.paidMinor).toBe(13333);
        expect(after.body.plan.remainingMinor).toBe(26667);
        expect(after.body.plan.paidCount).toBe(1);
        expect(after.body.plan.nextInstalment).toBe(2);
        expect(after.body.plan.status).toBe('active');
        expect((await admin('GET', `invoices/${invoice2Id}`)).body.invoice.status).toBe('part_paid');
        const events = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        expect(events.body.items.map((e: any) => e.type)).toContain('plan.created');
    });

    it('dunning follows the next unpaid instalment (overdue + reminder, no late fee); cancelling the plan restores the invoice terms', async () => {
        // The invoice itself is long past due; the plan says instalment 2 fell due 10 days ago.
        await raw().query('UPDATE business_credit_invoice SET dueAt = ?, issuedAt = ? WHERE id = ?', [sqlDate(daysAgo(40)), sqlDate(daysAgo(70)), invoice2Id]);
        const [row] = await raw().query('SELECT instalments FROM business_credit_plan WHERE id = ?', [planId]);
        const instalments = JSON.parse(row.instalments);
        instalments[1].dueAt = daysAgo(10).toISOString();
        await raw().query('UPDATE business_credit_plan SET instalments = ? WHERE id = ?', [JSON.stringify(instalments), planId]);

        const before = sent.length;
        const report = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(report.status).toBe(200);
        expect(report.body.planInstalmentsOverdue).toBe(1);
        expect(report.body.markedOverdue).toBe(1);
        expect(report.body.remindersSent).toBe(1);
        expect(report.body.feesApplied).toBe(0);
        expect(report.body.suspended).toBe(0);
        expect(report.body.errors).toBe(0);

        const inv = await admin('GET', `invoices/${invoice2Id}`);
        expect(inv.body.invoice.status).toBe('overdue');
        expect(inv.body.invoice.lateFeeMinor).toBe(0);
        expect(inv.body.invoice.balanceMinor).toBe(26667);
        expect(inv.body.invoice.lastReminderAt).toBeTruthy();
        expect(inv.body.invoice.remindersSent).toEqual([]); // bookkeeping lives on the instalment
        expect(inv.body.plan.instalments.map((i: any) => i.status)).toEqual(['paid', 'overdue', 'due']);
        expect(inv.body.plan.instalments[1].remindersSent).toEqual([-3, 0, 7]);
        expect(inv.body.plan.overdueCount).toBe(1);

        const reminder = await mailAfter(before, /^Overdue: invoice INV-000002 from HULO Test Ltd \(10 days\)/);
        expect(reminder.to).toBe(OWNER_EMAIL);
        expect(reminder.text).toMatch(/for \S*133\.33 was due/);
        expect(reminder.text).toMatch(/instalment 2 of 3 of your payment plan/);
        expect(reminder.text).toMatch(/\S*266\.67 still outstanding/);
        const events = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        const overdue = events.body.items.find((e: any) => e.type === 'invoice.overdue');
        expect(overdue.payload.planId).toBe(planId);
        expect(overdue.payload.instalment).toBe(2);
        expect(overdue.payload.daysOverdue).toBe(10);
        const sentEvent = events.body.items.find((e: any) => e.type === 'reminder.sent');
        expect(sentEvent.payload.instalment).toBe(2);

        // Same day again: nothing new.
        const again = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(again.body.planInstalmentsOverdue).toBe(0);
        expect(again.body.markedOverdue).toBe(0);
        expect(again.body.remindersSent).toBe(0);
        expect(again.body.feesApplied).toBe(0);

        // The overdue instalment puts the account on hold like any overdue invoice.
        await signIn(OWNER_EMAIL);
        expect((await mine('GET', 'account')).body.availability.overdueHold).toBe(true);

        // Cancel the plan: the invoice is past its own due date, so it stays overdue and fees resume.
        const noPlan = await admin('POST', `invoices/${invoice1Id}/plan/cancel`, {});
        expect(noPlan.status).toBe(404);
        const cancelled = await admin('POST', `invoices/${invoice2Id}/plan/cancel`, { note: 'Customer missed instalment 2' });
        expect(cancelled.status).toBe(200);
        expect(cancelled.body.plan.status).toBe('cancelled');
        expect(cancelled.body.plan.note).toMatch(/Cancelled: Customer missed instalment 2/);
        expect(cancelled.body.invoice.status).toBe('overdue');
        expect((await admin('GET', `plans?accountId=${ownerAccountId}&status=active`)).body.total).toBe(0);
        expect((await admin('GET', `plans?accountId=${ownerAccountId}&status=cancelled`)).body.total).toBe(1);
        expect((await mine('GET', `invoices/${invoice2Id}`)).body.plan).toBeNull(); // cancelled plans are not shown to the customer

        const resumed = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
        expect(resumed.body.feesApplied).toBe(1);
        expect(resumed.body.remindersSent).toBe(1); // the invoice's own schedule, caught up
        const fee = await admin('GET', `invoices/${invoice2Id}`);
        // 2 % per month on 266.67 for 40 days = round(26667 × 0.02 × 40 / 30) = 711
        expect(fee.body.invoice.lateFeeMinor).toBe(711);
        expect(fee.body.invoice.balanceMinor).toBe(26667 + 711);
        expect(fee.body.invoice.remindersSent).toEqual([-3, 0, 7, 14, 30]);

        // Settle the rest so the account trades again; a paid invoice cannot be planned.
        const settle = await admin('POST', 'settlements', { accountId: ownerAccountId, method: 'bank_transfer', amountMinor: 26667 + 711, reference: 'BACS PLAN REST', allocations: [{ invoiceId: invoice2Id, amountMinor: 26667 + 711 }] });
        expect(settle.status).toBe(201);
        expect((await admin('GET', `invoices/${invoice2Id}`)).body.invoice.status).toBe('paid');
        expect((await mine('GET', 'account')).body.availability.overdueHold).toBe(false);
        const paidPlan = await admin('POST', `invoices/${invoice2Id}/plan`, { instalments: 2 });
        expect(paidPlan.status).toBe(409);
        expect(paidPlan.body.error).toBe('invoice_not_open');
    });

    it('a customer can ask for a plan; the merchant is e-mailed; requests can be switched off', async () => {
        await signIn(OWNER_EMAIL);
        const before = sent.length;
        const tooFew = await mine('POST', `invoices/${invoice1Id}/plan/request`, { instalments: 1 });
        expect(tooFew.status).toBe(400);
        expect(tooFew.body.error).toBe('invalid_instalments');
        const requested = await mine('POST', `invoices/${invoice1Id}/plan/request`, { instalments: 4, message: 'Cash flow is tight this quarter.' });
        expect(requested.status).toBe(202);
        expect(requested.body).toEqual(expect.objectContaining({ ok: true, invoiceId: invoice1Id, invoiceNumber: 'INV-000001', instalments: 4, message: 'Cash flow is tight this quarter.' }));
        const email = await mailAfter(before, /Payment plan requested: invoice INV-000001 \(Platform Co\)/);
        expect(email.to).toBe(NOTIFY_EMAIL);
        expect(email.text).toMatch(/Requested instalments: 4/);
        expect(email.text).toMatch(/Cash flow is tight/);
        expect(email.text).toMatch(/Outstanding: \S*120\.00/);
        const events = await admin('GET', `accounts/${ownerAccountId}/events?limit=50`);
        expect(events.body.items.find((e: any) => e.type === 'plan.requested')?.payload.instalments).toBe(4);
        expect((await admin('GET', `invoices/${invoice1Id}/plan`)).body.plan).toBeNull(); // nothing is created by a request

        // Someone else's invoice: not found.
        await signIn(AUTO_EMAIL);
        const notMine = await mine('POST', `invoices/${invoice1Id}/plan/request`, { instalments: 3 });
        expect(notMine.status).toBe(404);

        await signIn(OWNER_EMAIL);
        await admin('POST', 'config', { allowCustomerPlanRequests: false });
        const off = await mine('POST', `invoices/${invoice1Id}/plan/request`, { instalments: 3 });
        expect(off.status).toBe(403);
        expect(off.body.error).toBe('plan_requests_disabled');
        await admin('POST', 'config', { allowCustomerPlanRequests: true });
    });

    // ── Loyalty ────────────────────────────────────────────────────────
    it('the reward programme is off until an admin enables it with a tier ladder', async () => {
        await signIn(LOYAL_EMAIL);
        const off = await mine('GET', 'loyalty');
        expect(off.status).toBe(200);
        expect(off.body.enabled).toBe(false);
        expect(off.body.programmeName).toBe('Reward points');
        const noRedeem = await mine('POST', 'loyalty/redeem', { points: 100 });
        expect(noRedeem.status).toBe(409);
        expect(noRedeem.body.error).toBe('loyalty_disabled');
        const preview = await rest(undefined, 'GET', 'loyalty/preview?amountMinor=10000');
        expect(preview.status).toBe(200);
        expect(preview.body).toEqual(expect.objectContaining({ enabled: false, points: 0 }));
        expect((await rest(undefined, 'GET', 'my/loyalty')).status).toBe(401);

        const cfg = await admin('GET', 'loyalty/config');
        expect(cfg.status).toBe(200);
        expect(cfg.body.config.enabled).toBe(false);
        expect(cfg.body.config.earnPointsPer100Minor).toBe(1);
        expect(cfg.body.config.minRedeemPoints).toBe(100);
        expect(cfg.body.config.maxRedeemPercent).toBe(50);
        expect(cfg.body.config.expiryMonths).toBe(12);
        expect(cfg.body.config.tiers.map((t: any) => t.name)).toEqual(['Bronze', 'Silver', 'Gold']);
        expect(cfg.body.defaults.tiers.length).toBe(3);

        const on = await admin('POST', 'loyalty/config', {
            enabled: true, programmeName: 'HULO Rewards', earnPointsPer100Minor: 1, redeemValueMinorPerPoint: 1, minRedeemPoints: 50, maxRedeemPercent: 20, expiryMonths: 12,
            tiers: [{ name: 'Silver', minLifetimePoints: 100, multiplier: 1.5 }, { name: 'Bronze', minLifetimePoints: 0, multiplier: 1 }],
        });
        expect(on.status).toBe(200);
        expect(on.body.config.enabled).toBe(true);
        expect(on.body.config.programmeName).toBe('HULO Rewards');
        expect(on.body.config.tiers).toEqual([{ name: 'Bronze', minLifetimePoints: 0, multiplier: 1 }, { name: 'Silver', minLifetimePoints: 100, multiplier: 1.5 }]);

        const summary = await mine('GET', 'loyalty');
        expect(summary.body).toEqual(expect.objectContaining({
            enabled: true, programmeName: 'HULO Rewards', balancePoints: 0, balanceValueMinor: 0, currencyCode: currency, lifetimePoints: 0, tier: 'Bronze',
            nextTier: { name: 'Silver', pointsToGo: 100 }, expiringSoon: null, earnRate: { pointsPer100Minor: 1, multiplier: 1 },
            redeem: { minPoints: 50, maxPercent: 20, valueMinorPerPoint: 1 }, pendingRedemption: null,
        }));
        const previewOn = await rest(undefined, 'GET', 'loyalty/preview?amountMinor=10000');
        expect(previewOn.body).toEqual({ enabled: true, points: 100, programmeName: 'HULO Rewards', multiplier: 1, tier: 'Bronze' });
    });

    let loyalOrder1: { id: number; code: string };

    it('a settled order earns points at the tier multiplier and a tier change is e-mailed', async () => {
        const before = sent.length;
        await signIn(LOYAL_EMAIL);
        loyalOrder1 = await cardOrder(variant12000);
        // The earn and the tier recompute are separate writes: wait for the tier e-mail (sent after the
        // recompute) before reading the summary, or a read in between sees 120 points at Bronze.
        await mailAfter(before, /You are now Silver in HULO Rewards/);
        const summary = await waitFor(async () => {
            const r = await mine('GET', 'loyalty');
            return r.body.balancePoints > 0 ? r.body : null;
        }, 'points to be earned');
        expect(summary.balancePoints).toBe(120);
        expect(summary.lifetimePoints).toBe(120);
        expect(summary.tier).toBe('Silver');
        expect(summary.nextTier).toBeNull();
        expect(summary.earnRate.multiplier).toBe(1.5);
        expect(summary.balanceValueMinor).toBe(120);

        const tx = await mine('GET', 'loyalty/transactions');
        expect(tx.body.enabled).toBe(true);
        expect(tx.body.total).toBe(1);
        expect(tx.body.items[0]).toEqual(expect.objectContaining({ kind: 'earn', points: 120, orderCode: loyalOrder1.code, valueMinor: 12000, status: 'final' }));
        expect(tx.body.items[0].actorName).toBeUndefined();
        expect(monthsFromNow(tx.body.items[0].expiresAt)).toBeGreaterThan(11.5);

        const tier = await mailAfter(before, /You are now Silver in HULO Rewards at HULO Test Ltd/);
        expect(tier.to).toBe(LOYAL_EMAIL);
        expect(tier.text).toMatch(/Points balance: 120/);
        expect(tier.text).toContain(`${BASE}/account/rewards`);

        // Exactly one earn row for the order even though two events fired for it.
        const rows = await admin('GET', `loyalty/transactions?orderId=${loyalOrder1.id}`);
        expect(rows.body.items.filter((t: any) => t.kind === 'earn').length).toBe(1);

        // Second order at the Silver rate.
        await cardOrder(variant12000);
        const after = await waitFor(async () => {
            const r = await mine('GET', 'loyalty');
            return r.body.balancePoints > 120 ? r.body : null;
        }, 'second earn');
        expect(after.balancePoints).toBe(300);
        expect(after.lifetimePoints).toBe(300);

        const anon = await rest(undefined, 'GET', 'loyalty/preview?amountMinor=10000');
        expect(anon.body).toEqual(expect.objectContaining({ points: 100, multiplier: 1, tier: 'Bronze' }));
        const known = await rest(shopClient.getAuthToken(), 'GET', 'loyalty/preview?amountMinor=10000');
        expect(known.body).toEqual(expect.objectContaining({ points: 150, multiplier: 1.5, tier: 'Silver' }));
    });

    let redeemedOrder: { id: number; code: string };

    it('points are redeemed as a negative surcharge, released on unredeem and finalised when the order is placed', async () => {
        const customerId = customerIds[LOYAL_EMAIL];
        const zero = await admin('POST', `loyalty/accounts/${customerId}/adjust`, { points: 0 });
        expect(zero.status).toBe(400);
        expect(zero.body.error).toBe('invalid_points');
        const tooMuch = await admin('POST', `loyalty/accounts/${customerId}/adjust`, { points: -99999 });
        expect(tooMuch.status).toBe(400);
        expect(tooMuch.body.error).toBe('insufficient_points');
        const adjusted = await admin('POST', `loyalty/accounts/${customerId}/adjust`, { points: 5000, note: 'Goodwill after a late delivery' });
        expect(adjusted.status).toBe(200);
        expect(adjusted.body.account.balancePoints).toBe(5300);
        expect(adjusted.body.account.lifetimePoints).toBe(5300);
        expect(adjusted.body.tx).toEqual(expect.objectContaining({ kind: 'adjust', points: 5000, note: 'Goodwill after a late delivery' }));

        await signIn(LOYAL_EMAIL);
        const noOrder = await mine('POST', 'loyalty/redeem', { points: 100 });
        expect(noOrder.status).toBe(404);
        expect(noOrder.body.error).toBe('no_active_order');

        const order = await startOrder(variant12000, { arrange: false });
        expect(order.totalWithTax).toBe(12000);
        const low = await mine('POST', 'loyalty/redeem', { points: 10 });
        expect(low.status).toBe(400);
        expect(low.body.error).toBe('below_minimum');
        const over = await mine('POST', 'loyalty/redeem', { points: 99999 });
        expect(over.status).toBe(400);
        expect(over.body.error).toBe('insufficient_points');
        const cap = await mine('POST', 'loyalty/redeem', { points: 3000 }); // 30.00 > 20 % of 120.00
        expect(cap.status).toBe(400);
        expect(cap.body.error).toBe('over_max_percent');
        expect(cap.body.maxPoints).toBe(2400);
        const bad = await mine('POST', 'loyalty/redeem', { points: 1.5 });
        expect(bad.status).toBe(400);
        expect(bad.body.error).toBe('invalid_points');

        const redeemed = await mine('POST', 'loyalty/redeem', { points: 200 });
        expect(redeemed.status).toBe(200);
        expect(redeemed.body).toEqual({ ok: true, pointsRedeemed: 200, valueMinor: 200, order: { code: order.code, totalWithTax: 11800 } });
        const { activeOrder } = await shop('activeOrder', ACTIVE_ORDER);
        expect(activeOrder.totalWithTax).toBe(11800);
        expect(activeOrder.surcharges).toEqual([expect.objectContaining({ sku: 'LOYALTY-POINTS', description: 'HULO Rewards: 200 points', priceWithTax: -200 })]);
        const pending = await mine('GET', 'loyalty');
        expect(pending.body.balancePoints).toBe(5100);
        expect(pending.body.pendingRedemption).toEqual({ points: 200, valueMinor: 200, orderCode: order.code });

        const released = await mine('POST', 'loyalty/unredeem');
        expect(released.status).toBe(200);
        expect(released.body.pointsReleased).toBe(200);
        expect(released.body.order.totalWithTax).toBe(12000);
        expect((await shop('activeOrder', ACTIVE_ORDER)).activeOrder.surcharges).toEqual([]);
        expect((await mine('GET', 'loyalty')).body.balancePoints).toBe(5300);
        expect((await mine('GET', 'loyalty')).body.pendingRedemption).toBeNull();

        // Redeem, then redeem a different amount: the second replaces the first.
        expect((await mine('POST', 'loyalty/redeem', { points: 200 })).status).toBe(200);
        const replaced = await mine('POST', 'loyalty/redeem', { points: 300 });
        expect(replaced.status).toBe(200);
        expect(replaced.body.order.totalWithTax).toBe(11700);
        const cart = (await shop('activeOrder', ACTIVE_ORDER)).activeOrder;
        expect(cart.surcharges.length).toBe(1);
        expect(cart.surcharges[0].priceWithTax).toBe(-300);
        expect((await mine('GET', 'loyalty')).body.balancePoints).toBe(5000);

        // Place the order: the redemption is final and the (reduced) total earns.
        await arrangePayment();
        const paid = await shop('addPaymentToOrder', PAY_BY_CARD);
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        expect(paid.addPaymentToOrder.totalWithTax).toBe(11700);
        redeemedOrder = { id: num(paid.addPaymentToOrder.id), code: paid.addPaymentToOrder.code };
        const settled = await waitFor(async () => {
            const r = await mine('GET', 'loyalty');
            return r.body.balancePoints > 5000 ? r.body : null;
        }, 'earn on the redeemed order');
        expect(settled.balancePoints).toBe(5000 + 175); // floor(117 × 1.5)
        expect(settled.pendingRedemption).toBeNull();
        const rows = await admin('GET', `loyalty/transactions?orderId=${redeemedOrder.id}`);
        const kinds = rows.body.items.map((t: any) => [t.kind, t.points, t.status]).sort();
        // Two earlier redemptions on this order were given back (unredeem, then the replacement); the 300 stands.
        expect(kinds).toEqual([
            ['earn', 175, 'final'], ['redeem', -200, 'released'], ['redeem', -200, 'released'], ['redeem', -300, 'final'], ['release', 200, 'final'], ['release', 200, 'final'],
        ].sort());
        expect(rows.body.items.find((t: any) => t.kind === 'redeem' && t.points === -300).surchargeId).toBeTruthy();
    });

    it('cancelling the order reverses the earn and gives the redeemed points back', async () => {
        await adminClient.asSuperAdmin();
        const { cancelOrder } = await adminClient.query(gql`mutation ($input: CancelOrderInput!) {
            cancelOrder(input: $input) { ... on Order { id state } ... on ErrorResult { errorCode message } }
        }`, { input: { orderId: `${redeemedOrder.id}`, reason: 'Customer changed their mind', cancelShipping: true } });
        expect(cancelOrder.state).toBe('Cancelled');

        await signIn(LOYAL_EMAIL);
        const after = await waitFor(async () => {
            const r = await mine('GET', 'loyalty');
            return r.body.balancePoints === 5300 ? r.body : null;
        }, 'reversal + release');
        expect(after.balancePoints).toBe(5300); // 5175 − 175 + 300
        expect(after.lifetimePoints).toBe(5300); // credits net of reversals: 120 + 180 + 5000 + 175 − 175
        const rows = await admin('GET', `loyalty/transactions?orderId=${redeemedOrder.id}`);
        const kinds = rows.body.items.map((t: any) => [t.kind, t.points]).sort();
        expect(kinds).toEqual([
            ['earn', 175], ['redeem', -200], ['redeem', -200], ['redeem', -300], ['release', 200], ['release', 200], ['release', 300], ['reversal', -175],
        ].sort());
        expect(rows.body.items.filter((t: any) => t.kind === 'redeem').every((t: any) => t.status === 'released')).toBe(true);
        expect(rows.body.items.find((t: any) => t.kind === 'reversal').note).toMatch(/cancelled/);
    });

    it('an order paid on account earns exactly once, and not at all when earnOnAccountOrders is off', async () => {
        await signIn(OWNER_EMAIL);
        expect((await mine('GET', 'loyalty')).body.balancePoints).toBe(0);
        const before = sent.length;
        await startOrder(variant12000);
        const paid = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-POINTS' });
        expect(paid.addPaymentToOrder.state).toBe('PaymentSettled');
        const orderId = num(paid.addPaymentToOrder.id);
        // As above, the earn and the tier recompute are separate writes: wait for the owner's tier e-mail
        // (sent after the recompute) before reading the summary, or a read in between sees 120 points at Bronze.
        await waitFor(() => sent.slice(before).find(m => /You are now Silver in HULO Rewards/.test(m.subject) && m.to === OWNER_EMAIL), "the owner's tier e-mail");
        const summary = await waitFor(async () => {
            const r = await mine('GET', 'loyalty');
            return r.body.balancePoints > 0 ? r.body : null;
        }, 'on-account earn');
        expect(summary.balancePoints).toBe(120);
        expect(summary.tier).toBe('Silver');
        await sleep(500); // both events have long since fired; make sure the second one did not double-book
        const rows = await admin('GET', `loyalty/transactions?orderId=${orderId}`);
        expect(rows.body.items.map((t: any) => t.kind)).toEqual(['earn']);

        await admin('POST', 'loyalty/config', { earnOnAccountOrders: false });
        await startOrder(variant12000);
        const paid2 = await shop('addPaymentToOrder', PAY_ON_ACCOUNT, { po: 'PO-NO-POINTS' });
        expect(paid2.addPaymentToOrder.state).toBe('PaymentSettled');
        await sleep(1500);
        expect((await admin('GET', `loyalty/transactions?orderId=${num(paid2.addPaymentToOrder.id)}`)).body.total).toBe(0);
        expect((await mine('GET', 'loyalty')).body.balancePoints).toBe(120);
        await admin('POST', 'loyalty/config', { earnOnAccountOrders: true });
    });

    it('admin listings, stats and exports; the expiry pass retires what is left of old earnings', async () => {
        const customerId = customerIds[LOYAL_EMAIL];
        const accounts = await admin('GET', 'loyalty/accounts?channelId=1');
        expect(accounts.status).toBe(200);
        const loyal = accounts.body.items.find((a: any) => a.customerId === customerId);
        expect(loyal).toEqual(expect.objectContaining({ balancePoints: 5300, lifetimePoints: 5300, tier: 'Silver', customerEmail: LOYAL_EMAIL, balanceValueMinor: 5300 }));
        expect(accounts.body.items[0].customerId).toBe(customerId); // ordered by lifetime points
        const search = await admin('GET', 'loyalty/accounts?search=liam');
        expect(search.body.total).toBe(1);
        const one = await admin('GET', `loyalty/accounts/${customerId}`);
        expect(one.body.account.balancePoints).toBe(5300);
        expect(one.body.summary.tier).toBe('Silver');
        expect(one.body.transactions.length).toBeGreaterThan(5);
        expect((await admin('GET', `loyalty/accounts/${customerIds[MANUAL_EMAIL]}`)).status).toBe(404);

        const stats = await admin('GET', 'loyalty/stats');
        expect(stats.status).toBe(200);
        expect(stats.body.enabled).toBe(true);
        expect(stats.body.members).toBe(2);
        expect(stats.body.pointsOutstanding).toBe(5300 + 120);
        expect(stats.body.valueOutstandingMinor).toBe(5300 + 120);
        expect(stats.body.earnedLast30d).toBe(120 + 180 + 175 + 120);
        expect(stats.body.pendingRedeemPoints).toBe(0);
        expect(stats.body.tiers).toEqual(expect.arrayContaining([{ name: 'Silver', members: 2 }, { name: 'Bronze', members: 0 }]));
        expect(stats.body.cron.nextRunAt).toBeNull(); // crons.enabled=false and this is not the worker
        const top = await admin('GET', 'loyalty/top-customers?limit=1');
        expect(top.body.items.map((a: any) => a.customerId)).toEqual([customerId]);

        const csvA = await admin('GET', 'loyalty/export.csv?kind=accounts');
        expect(csvA.status).toBe(200);
        expect(csvA.headers.get('content-type')).toMatch(/text\/csv/);
        expect(csvA.headers.get('cache-control')).toBe('private, no-store');
        expect(csvA.text.split('\n')[0]).toMatch(/^id,channelId,customerId,customerName,customerEmail,balancePoints/);
        expect(csvA.text).toContain(LOYAL_EMAIL);
        const csvT = await admin('GET', `loyalty/export.csv?kind=transactions&customerId=${customerId}`);
        expect(csvT.text.split('\n').filter(Boolean).length).toBeGreaterThan(8);

        // Age the first earn and the goodwill adjustment: expiry retires what deductions have not already consumed.
        const all = (await admin('GET', `loyalty/transactions?customerId=${customerId}&pageSize=100`)).body.items;
        const firstEarn = all.find((t: any) => t.kind === 'earn' && t.orderId === loyalOrder1.id);
        const adjust = all.find((t: any) => t.kind === 'adjust');
        await raw().query('UPDATE business_credit_loyalty_tx SET expiresAt = ? WHERE id IN (?, ?)', [sqlDate(daysAgo(1)), firstEarn.id, adjust.id]);
        // Every deduction counts as consumption except a redeem that was later released (its
        // `release` row gave the points back, so it never really spent anything) — 0.3.3.
        const consumed = all
            .filter((t: any) => t.points < 0 && !(t.kind === 'redeem' && t.status === 'released'))
            .reduce((s: number, t: any) => s + -t.points, 0);
        const releasedRedeems = all.filter((t: any) => t.kind === 'redeem' && t.status === 'released').length;
        expect(releasedRedeems).toBeGreaterThan(0); // the scenario has abandoned redemptions, so the rule is exercised
        const expectedExpiry = Math.max(0, Math.min(5300, 5120 - consumed));
        expect(expectedExpiry).toBeGreaterThan(0);

        const ran = await admin('POST', 'loyalty/run', { expire: true });
        expect(ran.status).toBe(200);
        expect(ran.body.ok).toBe(true);
        expect(ran.body.sweep).toEqual(expect.objectContaining({ scanned: 0, released: 0, errors: 0 }));
        expect(ran.body.expiry.expired).toBe(1);
        expect(ran.body.expiry.pointsExpired).toBe(expectedExpiry);
        expect(ran.body.expiry.errors).toBe(0);
        await signIn(LOYAL_EMAIL);
        const after = await mine('GET', 'loyalty');
        expect(after.body.balancePoints).toBe(5300 - expectedExpiry);
        expect(after.body.lifetimePoints).toBe(5300); // expiry never touches the tier
        expect(after.body.tier).toBe('Silver');
        const expireTx = (await mine('GET', 'loyalty/transactions')).body.items.find((t: any) => t.kind === 'expire');
        expect(expireTx.points).toBe(-expectedExpiry);
        const again = await admin('POST', 'loyalty/run', { expire: true });
        expect(again.body.expiry.expired).toBe(0);
        expect((await admin('GET', 'loyalty/stats')).body.expiredLast30d).toBe(expectedExpiry);
    });

    // ── Licensing ──────────────────────────────────────────────────────
    it('without a licence the platform features answer 402 and the programme reads as off', async () => {
        premiumOn = false;
        try {
            const invite = await admin('POST', 'invitations', { email: 'locked@platform-e2e.test', creditLimitMinor: 5000 });
            expect(invite.status).toBe(402);
            expect(invite.body).toEqual(expect.objectContaining({ error: 'licence_required', feature: 'invitations' }));
            expect((await admin('GET', 'invitations')).body.premium).toBe(false);

            await signIn(OWNER_EMAIL);
            const member = await mine('POST', 'members', { email: BUYER_EMAIL, role: 'buyer' });
            expect(member.status).toBe(402);
            expect(member.body.feature).toBe('members');
            expect((await mine('GET', 'account')).body.memberManagement).toBe(false);
            const request = await mine('POST', `invoices/${invoice1Id}/plan/request`, { instalments: 3 });
            expect(request.status).toBe(402);
            expect(request.body.feature).toBe('payment_plans');
            const plan = await admin('POST', `invoices/${invoice1Id}/plan`, { instalments: 2 });
            expect(plan.status).toBe(402);
            expect(plan.body.feature).toBe('payment_plans');

            await signIn(LOYAL_EMAIL);
            expect((await mine('GET', 'loyalty')).body.enabled).toBe(false);
            expect((await rest(undefined, 'GET', 'loyalty/preview?amountMinor=10000')).body.enabled).toBe(false);
            await startOrder(variant12000, { arrange: false });
            const redeem = await mine('POST', 'loyalty/redeem', { points: 100 });
            expect(redeem.status).toBe(402);
            expect(redeem.body.feature).toBe('loyalty');
            await clearCart();
            const config = await admin('POST', 'loyalty/config', { programmeName: 'Locked' });
            expect(config.status).toBe(402);
            expect((await admin('GET', 'loyalty/config')).body.premium).toBe(false);
            const adjust = await admin('POST', `loyalty/accounts/${customerIds[LOYAL_EMAIL]}/adjust`, { points: 10 });
            expect(adjust.status).toBe(402);
            const csv = await admin('GET', 'loyalty/export.csv');
            expect(csv.status).toBe(402);

            // The free daily pass still expires invitations and flags reviews, but sends nothing.
            const report = await admin('POST', 'dunning/run', { now: new Date().toISOString(), wait: true });
            expect(report.body.premium).toBe(false);
            expect(report.body.errors).toBe(0);
        } finally {
            premiumOn = true;
        }
        await signIn(LOYAL_EMAIL);
        expect((await mine('GET', 'loyalty')).body.enabled).toBe(true);
    });
});
