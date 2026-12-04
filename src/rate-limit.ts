// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Fixed-window rate limits for the public and storefront routes (credit
 * applications, colleague invitations, invitation-token lookups).
 *
 * In-process counters: each Vendure server process keeps its own windows,
 * so with N server processes a client gets at most N× the limit. That is
 * enough to stop a script hammering one route (the purpose here); the
 * numbers are the WordPress edition's (5 applications an hour, 5 colleague
 * invitations an hour / 20 a day per account, 30 token lookups a minute),
 * plus 20 storefront pay links / top-ups per 10 minutes per customer and 5
 * payment-plan requests an hour per account.
 */
export interface RateLimitRule {
    /** Bucket prefix, e.g. `apply`. */
    name: string;
    limit: number;
    windowMs: number;
}

export const RATE_LIMITS = {
    applyPerCustomer: { name: 'apply:c', limit: 5, windowMs: 3_600_000 },
    applyPerIp: { name: 'apply:ip', limit: 20, windowMs: 3_600_000 },
    memberInviteHour: { name: 'invite:h', limit: 5, windowMs: 3_600_000 },
    memberInviteDay: { name: 'invite:d', limit: 20, windowMs: 86_400_000 },
    tokenLookupPerIp: { name: 'token:ip', limit: 30, windowMs: 60_000 },
    tokenLookupGlobal: { name: 'token:all', limit: 600, windowMs: 60_000 },
    invitationAcceptPerCustomer: { name: 'accept:c', limit: 10, windowMs: 600_000 },
    /** Storefront card pay links and top-ups: each one creates a Stripe Checkout Session. */
    payLinkPerCustomer: { name: 'paylink:c', limit: 20, windowMs: 600_000 },
    /** Storefront payment-plan requests: each one e-mails the merchant. */
    planRequestPerAccount: { name: 'plan:a', limit: 5, windowMs: 3_600_000 },
} as const satisfies Record<string, RateLimitRule>;

interface Bucket { count: number; resetAt: number }

const MAX_BUCKETS = 50_000;

export class RateLimiter {
    private buckets = new Map<string, Bucket>();

    constructor(private now: () => number = () => Date.now()) {}

    /**
     * Count one hit against `rule` for `key`. Returns `{ ok: true }` while
     * within the limit, else `{ ok: false, retryAfterSeconds }` (the hit is
     * not counted once the limit is reached).
     */
    hit(rule: RateLimitRule, key: string | number | null | undefined): { ok: true } | { ok: false; retryAfterSeconds: number } {
        const t = this.now();
        const k = `${rule.name}|${key ?? '-'}`;
        let b = this.buckets.get(k);
        if (!b || b.resetAt <= t) {
            if (this.buckets.size >= MAX_BUCKETS) this.sweep(t);
            b = { count: 0, resetAt: t + rule.windowMs };
            this.buckets.set(k, b);
        }
        if (b.count >= rule.limit) return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
        b.count++;
        return { ok: true };
    }

    /** Check several rules; all must pass. A refusal by a later rule does not count the hit on that one. */
    hitAll(rules: Array<[RateLimitRule, string | number | null | undefined]>): { ok: true } | { ok: false; retryAfterSeconds: number } {
        for (const [rule, key] of rules) {
            const r = this.hit(rule, key);
            if (!r.ok) return r;
        }
        return { ok: true };
    }

    reset(): void {
        this.buckets.clear();
    }

    private sweep(t: number): void {
        for (const [k, b] of this.buckets) if (b.resetAt <= t) this.buckets.delete(k);
        // Still full (a flood of distinct keys): drop the oldest half rather than grow without bound.
        if (this.buckets.size >= MAX_BUCKETS) {
            let n = 0;
            for (const k of this.buckets.keys()) {
                this.buckets.delete(k);
                if (++n >= MAX_BUCKETS / 2) break;
            }
        }
    }
}

/** The process-wide limiter the controllers share (tests call `rateLimiter.reset()`). */
export const rateLimiter = new RateLimiter();

/** Client IP as Express resolved it (honours the host's `trust proxy` setting). */
export function clientIp(req: { ip?: string | null; socket?: { remoteAddress?: string | null } } | null | undefined): string {
    return String(req?.ip || req?.socket?.remoteAddress || 'unknown').slice(0, 64);
}
