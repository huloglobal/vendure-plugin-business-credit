// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Pure loyalty maths — no DB, no Vendure. Unit-tested in `loyalty-math.test.ts`.
 *
 * Conventions: money is integer minor units, points are integers, rates are
 * decimals (`earnPointsPer100Minor` = points per £1, `redeemValueMinorPerPoint`
 * = pence per point). Every floor() adds a 1e-9 epsilon so binary floating
 * point (100 × 0.57 = 56.999…) never loses a point the customer earned.
 */
import { LoyaltyTier, RedeemCheck, RedeemCheckInput } from './types';

export const DEFAULT_TIERS: LoyaltyTier[] = [
    { name: 'Bronze', minLifetimePoints: 0, multiplier: 1 },
    { name: 'Silver', minLifetimePoints: 2000, multiplier: 1.25 },
    { name: 'Gold', minLifetimePoints: 10000, multiplier: 1.5 },
];

export const LOYALTY_SURCHARGE_SKU = 'LOYALTY-POINTS';

const EPS = 1e-9;

function floorEps(x: number): number {
    return Math.floor(x + EPS);
}

function finite(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

// ── Tiers ───────────────────────────────────────────────────────────

/**
 * Sanitise a tiers array from config/JSON: drop rows without a name, clamp
 * `minLifetimePoints` to a non-negative integer and `multiplier` to > 0
 * (default 1), de-duplicate names (first wins) and sort ascending by
 * threshold. Anything that is not an array yields `[]` (no tiers).
 */
export function normaliseTiers(input: unknown): LoyaltyTier[] {
    let arr: unknown = input;
    if (typeof arr === 'string') {
        try { arr = JSON.parse(arr); } catch { return []; }
    }
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    const out: LoyaltyTier[] = [];
    for (const raw of arr) {
        if (!raw || typeof raw !== 'object') continue;
        const name = String((raw as any).name ?? '').trim().slice(0, 64);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const min = Math.max(0, Math.trunc(finite((raw as any).minLifetimePoints, 0)));
        let mult = finite((raw as any).multiplier, 1);
        if (!(mult > 0)) mult = 1;
        mult = Math.min(100, Math.round(mult * 10000) / 10000);
        out.push({ name, minLifetimePoints: min, multiplier: mult });
    }
    return out.sort((a, b) => a.minLifetimePoints - b.minLifetimePoints);
}

/** Highest tier whose threshold the lifetime points reach, or null (no tiers / below the first). */
export function resolveTier(lifetimePoints: number, tiers: LoyaltyTier[]): LoyaltyTier | null {
    const lp = Math.max(0, finite(lifetimePoints, 0));
    let best: LoyaltyTier | null = null;
    for (const t of normaliseTiers(tiers)) {
        if (t.minLifetimePoints <= lp) best = t;
        else break;
    }
    return best;
}

/** The next tier above the current lifetime points and how far away it is, or null at the top. */
export function nextTier(lifetimePoints: number, tiers: LoyaltyTier[]): { name: string; pointsToGo: number } | null {
    const lp = Math.max(0, finite(lifetimePoints, 0));
    for (const t of normaliseTiers(tiers)) {
        if (t.minLifetimePoints > lp) return { name: t.name, pointsToGo: t.minLifetimePoints - lp };
    }
    return null;
}

/** Earn multiplier for the lifetime points (1 when no tier applies). */
export function tierMultiplier(lifetimePoints: number, tiers: LoyaltyTier[]): number {
    return resolveTier(lifetimePoints, tiers)?.multiplier ?? 1;
}

// ── Earning ─────────────────────────────────────────────────────────

/** `floor(totalWithTax / 100 × earnPointsPer100Minor × multiplier)`, never negative. */
export function earnPoints(totalWithTaxMinor: number, earnPointsPer100Minor: number, multiplier = 1): number {
    const total = finite(totalWithTaxMinor, 0);
    const rate = finite(earnPointsPer100Minor, 0);
    const mult = finite(multiplier, 1);
    if (total <= 0 || rate <= 0 || mult <= 0) return 0;
    return Math.max(0, floorEps((total / 100) * rate * mult));
}

// ── Redeeming ───────────────────────────────────────────────────────

/** Minor units a number of points is worth: `floor(points × valuePerPoint)`. */
export function redeemValueMinor(points: number, valueMinorPerPoint: number): number {
    const p = finite(points, 0);
    const v = finite(valueMinorPerPoint, 0);
    if (p <= 0 || v <= 0) return 0;
    return floorEps(p * v);
}

/** Largest discount allowed on an order: `floor(subTotalWithTax × maxPercent / 100)`. */
export function maxRedeemValueMinor(subTotalWithTax: number, maxRedeemPercent: number): number {
    const sub = Math.max(0, finite(subTotalWithTax, 0));
    const pct = Math.min(100, Math.max(0, finite(maxRedeemPercent, 0)));
    return floorEps((sub * pct) / 100);
}

/**
 * Most points the customer may redeem on this order: bounded by the balance
 * and by the percent cap converted back to points. 0 when even that is below
 * the minimum redemption.
 */
export function maxRedeemablePoints(input: Omit<RedeemCheckInput, 'points'>): number {
    const balance = Math.max(0, Math.trunc(finite(input.balancePoints, 0)));
    const value = finite(input.valueMinorPerPoint, 0);
    if (balance <= 0 || value <= 0) return 0;
    const capValue = maxRedeemValueMinor(input.subTotalWithTax, input.maxRedeemPercent);
    const byCap = floorEps(capValue / value);
    const max = Math.min(balance, byCap);
    const min = Math.max(0, Math.trunc(finite(input.minRedeemPoints, 0)));
    return max < min ? 0 : max;
}

/** Validate a redemption request; on success returns the discount value in minor units. */
export function validateRedeem(input: RedeemCheckInput): RedeemCheck {
    const maxPoints = maxRedeemablePoints(input);
    const points = finite(input.points, NaN);
    if (!Number.isInteger(points) || points <= 0) {
        return { ok: false, reason: 'invalid_points', message: 'points must be a positive whole number', maxPoints };
    }
    const min = Math.max(0, Math.trunc(finite(input.minRedeemPoints, 0)));
    if (points < min) {
        return { ok: false, reason: 'below_minimum', message: `At least ${min} points must be redeemed at a time`, maxPoints };
    }
    const balance = Math.max(0, Math.trunc(finite(input.balancePoints, 0)));
    if (points > balance) {
        return { ok: false, reason: 'insufficient_points', message: `Only ${balance} points are available`, maxPoints };
    }
    const value = redeemValueMinor(points, input.valueMinorPerPoint);
    if (value <= 0) {
        return { ok: false, reason: 'no_value', message: 'These points have no redemption value', maxPoints };
    }
    const cap = maxRedeemValueMinor(input.subTotalWithTax, input.maxRedeemPercent);
    if (value > cap) {
        const pct = Math.min(100, Math.max(0, finite(input.maxRedeemPercent, 0)));
        return {
            ok: false, reason: 'over_max_percent', maxPoints,
            message: maxPoints > 0
                ? `Points can cover at most ${pct}% of the order — up to ${maxPoints} points on this order`
                : `Points can cover at most ${pct}% of the order, which is below the minimum redemption`,
        };
    }
    return { ok: true, valueMinor: value, maxPoints };
}

// ── Expiry ──────────────────────────────────────────────────────────

/** Add calendar months, clamping the day to the target month's length (31 Jan + 1 → 28/29 Feb). */
export function addMonths(d: Date, months: number): Date {
    const m = Math.trunc(finite(months, 0));
    const out = new Date(d.getTime());
    const day = out.getUTCDate();
    out.setUTCDate(1);
    out.setUTCMonth(out.getUTCMonth() + m);
    const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
    out.setUTCDate(Math.min(day, last));
    return out;
}

/** Expiry timestamp for points earned now, or null when the programme never expires points. */
export function expiresAtFor(now: Date, expiryMonths: number | null | undefined): Date | null {
    if (expiryMonths === null || expiryMonths === undefined) return null;
    const m = Math.trunc(finite(expiryMonths, 0));
    if (m <= 0) return null;
    return addMonths(now, m);
}

/**
 * Points to expire now. Redemptions (and every other deduction) are assumed
 * to consume the oldest points first, so the expirable amount is what is
 * left of the expired earnings after all deductions so far:
 *
 *   expirable = max(0, min(balance, expiredEarnPoints − (consumedPoints − releasedRedeemPoints)))
 *
 * where `expiredEarnPoints` is the sum of positive credits whose `expiresAt`
 * has passed, `consumedPoints` is the sum of the magnitudes of every
 * negative row (redeem, expire, reversal, negative adjust) ever written and
 * `releasedRedeemPoints` the magnitudes of the redeem rows that were later
 * given back (`kind = 'redeem' AND status = 'released'`). A released redeem
 * never consumed anything — its `release` row put the points back — so it
 * must not shelter the expired earnings it briefly held.
 */
export function expirablePoints(input: { balancePoints: number; expiredEarnPoints: number; consumedPoints: number; releasedRedeemPoints?: number }): number {
    const balance = Math.max(0, Math.trunc(finite(input.balancePoints, 0)));
    const expired = Math.max(0, Math.trunc(finite(input.expiredEarnPoints, 0)));
    const released = Math.max(0, Math.trunc(finite(input.releasedRedeemPoints, 0)));
    const consumed = Math.max(0, Math.max(0, Math.trunc(finite(input.consumedPoints, 0))) - released);
    return Math.max(0, Math.min(balance, expired - consumed));
}
