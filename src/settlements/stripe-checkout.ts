// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Stripe Checkout Sessions over the platform `fetch` — no SDK. Bodies are
 * form-encoded the way the SDK does it (`a[b][0][c]=v`). The fetch
 * implementation is injectable so the wrapper is unit-testable offline.
 */

export const STRIPE_API_VERSION = '2022-11-15';

export interface StripeApiError {
    type?: string;
    code?: string;
    message?: string;
    param?: string;
}

export class StripeRequestError extends Error {
    constructor(public readonly status: number, public readonly error: StripeApiError, public readonly path: string) {
        super(error?.message || `Stripe ${path} returned HTTP ${status}`);
        this.name = 'StripeRequestError';
    }
    get code(): string | undefined { return this.error?.code; }
    get type(): string | undefined { return this.error?.type; }
}

export type FetchLike = (url: string, init: any) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

export interface StripeRequestOptions {
    idempotencyKey?: string;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    apiVersion?: string;
    baseUrl?: string;
}

export function encodeForm(params: Record<string, unknown>, prefix = ''): string {
    const pairs: string[] = [];
    const walk = (value: unknown, key: string) => {
        if (value === undefined || value === null) return;
        if (Array.isArray(value)) {
            value.forEach((v, i) => walk(v, `${key}[${i}]`));
        } else if (typeof value === 'object') {
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                walk(v, key ? `${key}[${k}]` : k);
            }
        } else {
            pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
        }
    };
    walk(params, prefix);
    return pairs.join('&');
}

export async function stripeRequest<T = any>(
    apiKey: string,
    method: 'GET' | 'POST',
    path: string,
    params: Record<string, unknown> = {},
    opts: StripeRequestOptions = {},
): Promise<T> {
    if (!apiKey) throw new Error('Stripe API key missing');
    const fetchImpl: FetchLike = opts.fetchImpl || ((globalThis as any).fetch as FetchLike);
    if (typeof fetchImpl !== 'function') throw new Error('Platform fetch is not available (Node 18+ required)');
    const base = (opts.baseUrl || 'https://api.stripe.com').replace(/\/+$/, '');
    const cleanPath = path.replace(/^\/+/, '');
    const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        'Stripe-Version': opts.apiVersion || STRIPE_API_VERSION,
    };
    let url = `${base}/${cleanPath}`;
    let body: string | undefined;
    const encoded = encodeForm(params);
    if (method === 'GET') {
        if (encoded) url += (url.includes('?') ? '&' : '?') + encoded;
    } else {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = encoded;
        if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
    }
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = ac ? setTimeout(() => ac.abort(), opts.timeoutMs ?? 15_000) : undefined;
    try {
        const res = await fetchImpl(url, { method, headers, body, signal: ac?.signal });
        let payload: any = null;
        try { payload = await res.json(); } catch { payload = null; }
        if (!res.ok) {
            throw new StripeRequestError(res.status, (payload && payload.error) || { message: `HTTP ${res.status}` }, cleanPath);
        }
        return payload as T;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// ── Amounts ─────────────────────────────────────────────────────────
/** Currencies Stripe bills in whole units. Vendure keeps every currency in
 *  hundredths, so these are divided by 100 on the way out and multiplied
 *  back on the way in. */
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);

export function isZeroDecimalCurrency(currency: string): boolean {
    return ZERO_DECIMAL.has(String(currency || '').toUpperCase());
}

export function toStripeAmount(minor: number, currency: string): number {
    return isZeroDecimalCurrency(currency) ? Math.round(minor / 100) : Math.round(minor);
}

export function fromStripeAmount(stripeAmount: number, currency: string): number {
    return isZeroDecimalCurrency(currency) ? Math.round(stripeAmount * 100) : Math.round(stripeAmount);
}

// ── Checkout Sessions ───────────────────────────────────────────────
export interface CheckoutInvoiceLine {
    invoiceId: number;
    invoiceNumber: string;
    /** Open balance to collect, in Vendure minor units. */
    amountMinor: number;
    orderCode?: string | null;
}

export interface BuildCheckoutParamsInput {
    invoices: CheckoutInvoiceLine[];
    accountId: number;
    channelId: number;
    currencyCode: string;
    successUrl: string;
    cancelUrl: string;
    customerEmail?: string | null;
    businessName?: string | null;
}

export interface StripeCheckoutSessionLike {
    id: string;
    url: string | null;
    amount_total?: number;
    currency?: string;
    payment_intent?: string | { id: string } | null;
    payment_status?: 'paid' | 'unpaid' | 'no_payment_required' | string;
    client_reference_id?: string | null;
    customer_email?: string | null;
    customer_details?: { email?: string | null } | null;
    metadata?: Record<string, string>;
}

/** The form body for `POST /v1/checkout/sessions`: one line item per invoice,
 *  metadata the webhook uses to route the payment back to the invoices. */
export function buildCheckoutSessionParams(input: BuildCheckoutParamsInput): Record<string, unknown> {
    if (!input.invoices.length) throw new Error('No invoices to collect');
    const currency = String(input.currencyCode || 'GBP').toLowerCase();
    const line_items = input.invoices.map(inv => ({
        quantity: 1,
        price_data: {
            currency,
            unit_amount: toStripeAmount(inv.amountMinor, currency),
            product_data: {
                name: `Invoice ${inv.invoiceNumber}`,
                ...(inv.orderCode ? { description: `Order ${inv.orderCode}` } : {}),
            },
        },
    }));
    const invoiceIds = input.invoices.map(i => String(i.invoiceId)).join(',');
    const numbers = input.invoices.map(i => i.invoiceNumber).join(', ');
    const params: Record<string, unknown> = {
        mode: 'payment',
        line_items,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        client_reference_id: `BC-${input.accountId}`,
        metadata: {
            business_credit: '1',
            invoiceIds,
            accountId: String(input.accountId),
            channelId: String(input.channelId),
        },
        payment_intent_data: {
            description: `${input.businessName ? `${input.businessName} — ` : ''}${numbers}`.slice(0, 1000),
            metadata: {
                business_credit: '1',
                invoiceIds,
                accountId: String(input.accountId),
                channelId: String(input.channelId),
            },
        },
    };
    if (input.customerEmail) params.customer_email = input.customerEmail;
    return params;
}

/** The form body for a prepaid **funds top-up**: one line item for the
 *  amount, metadata flags it as a top-up so the webhook holds the money as
 *  account funds (and applies it to any open invoices) instead of routing it
 *  to specific invoices. */
export function buildTopUpSessionParams(input: {
    accountId: number; channelId: number; amountMinor: number; currencyCode: string;
    successUrl: string; cancelUrl: string; customerEmail?: string | null; businessName?: string | null;
}): Record<string, unknown> {
    const amount = Math.floor(Number(input.amountMinor));
    if (!Number.isInteger(amount) || amount <= 0) throw new Error('Top-up amount must be a positive integer');
    const currency = String(input.currencyCode || 'GBP').toLowerCase();
    const meta = { business_credit: '1', topup: '1', accountId: String(input.accountId), channelId: String(input.channelId), amountMinor: String(amount) };
    const params: Record<string, unknown> = {
        mode: 'payment',
        line_items: [{
            quantity: 1,
            price_data: { currency, unit_amount: toStripeAmount(amount, currency), product_data: { name: 'Account funds top-up', description: `Prepaid funds held on your ${input.businessName ? `${input.businessName} ` : ''}business credit account` } },
        }],
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        client_reference_id: `BC-${input.accountId}-TOPUP`,
        metadata: meta,
        payment_intent_data: { description: `${input.businessName ? `${input.businessName} — ` : ''}account funds top-up`.slice(0, 1000), metadata: meta },
    };
    if (input.customerEmail) params.customer_email = input.customerEmail;
    return params;
}

export function createCheckoutSession(apiKey: string, params: Record<string, unknown>, opts: StripeRequestOptions = {}): Promise<StripeCheckoutSessionLike> {
    return stripeRequest<StripeCheckoutSessionLike>(apiKey, 'POST', 'v1/checkout/sessions', params, opts);
}

export function retrieveCheckoutSession(apiKey: string, id: string, opts: StripeRequestOptions = {}): Promise<StripeCheckoutSessionLike> {
    return stripeRequest<StripeCheckoutSessionLike>(apiKey, 'GET', `v1/checkout/sessions/${encodeURIComponent(id)}`, {}, opts);
}

/** Session metadata written by `buildCheckoutSessionParams`, or null when
 *  the session is not one of ours. */
export function parseBusinessCreditMetadata(meta: unknown): { invoiceIds: number[]; accountId: number; channelId: number; topUp: boolean } | null {
    const m = (meta && typeof meta === 'object' ? meta : null) as Record<string, string> | null;
    if (!m || String(m.business_credit) !== '1') return null;
    const topUp = String(m.topup) === '1';
    const invoiceIds = String(m.invoiceIds || '').split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
    const accountId = Number(m.accountId);
    const channelId = Number(m.channelId);
    if ((!invoiceIds.length && !topUp) || !Number.isInteger(accountId) || !Number.isInteger(channelId)) return null;
    return { invoiceIds, accountId, channelId, topUp };
}

/** Env name for a channel-specific webhook secret:
 *  `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>` (upper-cased, non-alphanumerics → `_`). */
export function webhookSecretEnvName(channelCode: string): string {
    const norm = String(channelCode || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    return `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_${norm || 'DEFAULT'}`;
}

/** Channel env override first, then the plugin option. */
export function resolveWebhookSecret(channelCode: string | undefined, optionSecret: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (channelCode) {
        const v = env[webhookSecretEnvName(channelCode)];
        if (v && v.trim()) return v.trim();
    }
    const o = (optionSecret || '').trim();
    return o || undefined;
}
