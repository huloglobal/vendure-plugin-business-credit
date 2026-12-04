// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    StripeRequestError, buildCheckoutSessionParams, buildTopUpSessionParams, createCheckoutSession, encodeForm, fromStripeAmount,
    parseBusinessCreditMetadata, resolveWebhookSecret, toStripeAmount, webhookSecretEnvName,
} from './stripe-checkout';

function fakeFetch(status: number, payload: unknown, calls: Array<{ url: string; init: any }>) {
    return async (url: string, init: any) => {
        calls.push({ url, init });
        return { ok: status >= 200 && status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload) };
    };
}

describe('encodeForm', () => {
    it('nests objects and arrays the way Stripe expects', () => {
        const s = encodeForm({ mode: 'payment', line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: 5000 } }], metadata: { a: '1' } });
        expect(decodeURIComponent(s)).toBe('mode=payment&line_items[0][quantity]=1&line_items[0][price_data][currency]=gbp&line_items[0][price_data][unit_amount]=5000&metadata[a]=1');
    });
    it('skips null and undefined', () => {
        expect(encodeForm({ a: null, b: undefined, c: 0 })).toBe('c=0');
    });
});

describe('buildCheckoutSessionParams', () => {
    const params = buildCheckoutSessionParams({
        invoices: [
            { invoiceId: 12, invoiceNumber: 'INV-000012', amountMinor: 12000, orderCode: 'ABC123' },
            { invoiceId: 15, invoiceNumber: 'INV-000015', amountMinor: 300 },
        ],
        accountId: 7, channelId: 2, currencyCode: 'GBP',
        successUrl: 'https://shop.example/account/paid?s={CHECKOUT_SESSION_ID}', cancelUrl: 'https://shop.example/account',
        customerEmail: 'ap@example.com', businessName: 'Acme Ltd',
    });

    it('produces one line item per invoice with the balance and routing metadata', () => {
        expect(params.mode).toBe('payment');
        expect(params.client_reference_id).toBe('BC-7');
        expect(params.customer_email).toBe('ap@example.com');
        expect(params.metadata).toEqual({ business_credit: '1', invoiceIds: '12,15', accountId: '7', channelId: '2' });
        const items = params.line_items as any[];
        expect(items).toHaveLength(2);
        expect(items[0].price_data).toEqual({ currency: 'gbp', unit_amount: 12000, product_data: { name: 'Invoice INV-000012', description: 'Order ABC123' } });
        expect(items[1].price_data.product_data).toEqual({ name: 'Invoice INV-000015' });
        expect((params.payment_intent_data as any).description).toBe('Acme Ltd — INV-000012, INV-000015');
        expect((params.payment_intent_data as any).metadata.invoiceIds).toBe('12,15');
    });

    it('encodes to a form body Stripe accepts', () => {
        const body = decodeURIComponent(encodeForm(params));
        expect(body).toContain('line_items[0][price_data][unit_amount]=12000');
        expect(body).toContain('metadata[business_credit]=1');
        expect(body).toContain('success_url=https://shop.example/account/paid?s={CHECKOUT_SESSION_ID}');
    });

    it('rejects an empty invoice list', () => {
        expect(() => buildCheckoutSessionParams({ invoices: [], accountId: 1, channelId: 1, currencyCode: 'GBP', successUrl: 'a', cancelUrl: 'b' })).toThrow(/No invoices/);
    });
});

describe('buildTopUpSessionParams', () => {
    const params = buildTopUpSessionParams({
        accountId: 7, channelId: 2, amountMinor: 25000, currencyCode: 'GBP',
        successUrl: 'https://shop.example/account/credit?topup=success', cancelUrl: 'https://shop.example/account/credit?topup=cancelled',
        customerEmail: 'ap@example.com', businessName: 'Acme Ltd',
    });

    it('produces a single line item for the amount and flags the session as a top-up', () => {
        expect(params.mode).toBe('payment');
        expect(params.client_reference_id).toBe('BC-7-TOPUP');
        expect(params.customer_email).toBe('ap@example.com');
        expect(params.metadata).toEqual({ business_credit: '1', topup: '1', accountId: '7', channelId: '2', amountMinor: '25000' });
        const items = params.line_items as any[];
        expect(items).toHaveLength(1);
        expect(items[0].quantity).toBe(1);
        expect(items[0].price_data.currency).toBe('gbp');
        expect(items[0].price_data.unit_amount).toBe(25000);
        expect(items[0].price_data.product_data.name).toBe('Account funds top-up');
        expect(items[0].price_data.product_data.description).toMatch(/Acme Ltd business credit account/);
        expect((params.payment_intent_data as any).description).toBe('Acme Ltd — account funds top-up');
        expect((params.payment_intent_data as any).metadata).toEqual(params.metadata);
    });

    it('converts zero-decimal currencies and floors fractional minor amounts', () => {
        const jpy = buildTopUpSessionParams({ accountId: 1, channelId: 1, amountMinor: 123456, currencyCode: 'JPY', successUrl: 'a', cancelUrl: 'b' });
        expect((jpy.line_items as any[])[0].price_data.unit_amount).toBe(1235);
        expect((jpy.metadata as any).amountMinor).toBe('123456');
        const frac = buildTopUpSessionParams({ accountId: 1, channelId: 1, amountMinor: 1000.9, currencyCode: 'GBP', successUrl: 'a', cancelUrl: 'b' });
        expect((frac.metadata as any).amountMinor).toBe('1000');
        expect(frac.customer_email).toBeUndefined();
    });

    it('rejects a zero, negative or non-numeric amount', () => {
        for (const amountMinor of [0, -5, NaN] as number[]) {
            expect(() => buildTopUpSessionParams({ accountId: 1, channelId: 1, amountMinor, currencyCode: 'GBP', successUrl: 'a', cancelUrl: 'b' })).toThrow(/positive integer/);
        }
    });

    it('encodes to a form body Stripe accepts', () => {
        const body = decodeURIComponent(encodeForm(params));
        expect(body).toContain('line_items[0][price_data][unit_amount]=25000');
        expect(body).toContain('metadata[topup]=1');
        expect(body).toContain('client_reference_id=BC-7-TOPUP');
    });
});

describe('createCheckoutSession', () => {
    it('POSTs form-encoded to /v1/checkout/sessions with the bearer key and returns the session', async () => {
        const calls: Array<{ url: string; init: any }> = [];
        const session = await createCheckoutSession('sk_test_123', { mode: 'payment', metadata: { business_credit: '1' } }, {
            fetchImpl: fakeFetch(200, { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }, calls),
            idempotencyKey: 'bc-paylink-1',
        });
        expect(session.id).toBe('cs_test_1');
        expect(session.url).toContain('checkout.stripe.com');
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://api.stripe.com/v1/checkout/sessions');
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers.Authorization).toBe('Bearer sk_test_123');
        expect(calls[0].init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
        expect(calls[0].init.headers['Idempotency-Key']).toBe('bc-paylink-1');
        expect(calls[0].init.headers['Stripe-Version']).toBe('2022-11-15');
        expect(decodeURIComponent(calls[0].init.body)).toBe('mode=payment&metadata[business_credit]=1');
    });

    it('throws StripeRequestError carrying Stripe\'s error payload on non-2xx', async () => {
        const calls: Array<{ url: string; init: any }> = [];
        const p = createCheckoutSession('sk_test_123', { mode: 'payment' }, {
            fetchImpl: fakeFetch(400, { error: { type: 'invalid_request_error', code: 'parameter_missing', message: 'Missing line_items' } }, calls),
        });
        await expect(p).rejects.toBeInstanceOf(StripeRequestError);
        await expect(p).rejects.toMatchObject({ status: 400, code: 'parameter_missing', message: 'Missing line_items' });
    });

    it('refuses to run without a key', async () => {
        await expect(createCheckoutSession('', {}, { fetchImpl: fakeFetch(200, {}, []) })).rejects.toThrow(/key missing/);
    });
});

describe('amounts', () => {
    it('converts zero-decimal currencies both ways', () => {
        expect(toStripeAmount(123456, 'JPY')).toBe(1235);
        expect(fromStripeAmount(1235, 'jpy')).toBe(123500);
        expect(toStripeAmount(12345, 'GBP')).toBe(12345);
        expect(fromStripeAmount(12345, 'GBP')).toBe(12345);
    });
});

describe('parseBusinessCreditMetadata', () => {
    it('reads our metadata and rejects foreign sessions', () => {
        expect(parseBusinessCreditMetadata({ business_credit: '1', invoiceIds: '3, 4,x', accountId: '9', channelId: '1' })).toEqual({ invoiceIds: [3, 4], accountId: 9, channelId: 1, topUp: false });
        expect(parseBusinessCreditMetadata({ invoiceIds: '3', accountId: '9', channelId: '1' })).toBeNull();
        expect(parseBusinessCreditMetadata({ business_credit: '1', invoiceIds: '', accountId: '9', channelId: '1' })).toBeNull();
        expect(parseBusinessCreditMetadata(null)).toBeNull();
    });

    it('accepts a funds top-up with no invoice ids', () => {
        expect(parseBusinessCreditMetadata({ business_credit: '1', topup: '1', accountId: '9', channelId: '2', amountMinor: '25000' })).toEqual({ invoiceIds: [], accountId: 9, channelId: 2, topUp: true });
        // A top-up still needs a routable account and channel.
        expect(parseBusinessCreditMetadata({ business_credit: '1', topup: '1', accountId: 'x', channelId: '2' })).toBeNull();
        // `topup` alone does not make a session ours.
        expect(parseBusinessCreditMetadata({ topup: '1', accountId: '9', channelId: '2' })).toBeNull();
        // A pay-link session is not a top-up even if it also carries invoice ids.
        expect(parseBusinessCreditMetadata({ business_credit: '1', topup: '0', invoiceIds: '5', accountId: '9', channelId: '2' })?.topUp).toBe(false);
    });
});

describe('webhook secret resolution', () => {
    it('normalises the channel code into the env name', () => {
        expect(webhookSecretEnvName('licensedock')).toBe('BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_LICENSEDOCK');
        expect(webhookSecretEnvName('__default-channel__')).toBe('BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_DEFAULT_CHANNEL');
        expect(webhookSecretEnvName('')).toBe('BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_DEFAULT');
    });
    it('prefers the channel env var, then the plugin option', () => {
        const env = { BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_ELITE: ' whsec_env ' } as NodeJS.ProcessEnv;
        expect(resolveWebhookSecret('elite', 'whsec_opt', env)).toBe('whsec_env');
        expect(resolveWebhookSecret('other', 'whsec_opt', env)).toBe('whsec_opt');
        expect(resolveWebhookSecret(undefined, '  ', env)).toBeUndefined();
    });
});
