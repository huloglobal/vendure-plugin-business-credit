// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    DEFAULT_TIERS, addMonths, earnPoints, expirablePoints, expiresAtFor, maxRedeemValueMinor, maxRedeemablePoints, nextTier,
    normaliseTiers, redeemValueMinor, resolveTier, tierMultiplier, validateRedeem,
} from './loyalty-math';

describe('tiers', () => {
    it('resolves the highest tier reached, boundaries inclusive', () => {
        expect(resolveTier(0, DEFAULT_TIERS)?.name).toBe('Bronze');
        expect(resolveTier(1999, DEFAULT_TIERS)?.name).toBe('Bronze');
        expect(resolveTier(2000, DEFAULT_TIERS)?.name).toBe('Silver');
        expect(resolveTier(9999, DEFAULT_TIERS)?.name).toBe('Silver');
        expect(resolveTier(10000, DEFAULT_TIERS)?.name).toBe('Gold');
        expect(resolveTier(1_000_000, DEFAULT_TIERS)?.name).toBe('Gold');
    });

    it('returns null with no tiers or below the first threshold', () => {
        expect(resolveTier(500, [])).toBeNull();
        expect(resolveTier(50, [{ name: 'VIP', minLifetimePoints: 100, multiplier: 2 }])).toBeNull();
        expect(tierMultiplier(50, [{ name: 'VIP', minLifetimePoints: 100, multiplier: 2 }])).toBe(1);
        expect(tierMultiplier(100, [{ name: 'VIP', minLifetimePoints: 100, multiplier: 2 }])).toBe(2);
    });

    it('reports the next tier and the distance to it', () => {
        expect(nextTier(0, DEFAULT_TIERS)).toEqual({ name: 'Silver', pointsToGo: 2000 });
        expect(nextTier(2500, DEFAULT_TIERS)).toEqual({ name: 'Gold', pointsToGo: 7500 });
        expect(nextTier(10000, DEFAULT_TIERS)).toBeNull();
        expect(nextTier(0, [])).toBeNull();
    });

    it('normalises unsorted / dirty tier input', () => {
        const tiers = normaliseTiers([
            { name: 'Gold', minLifetimePoints: '10000', multiplier: '1.5' },
            { name: '', minLifetimePoints: 5, multiplier: 3 },
            { name: 'Bronze', minLifetimePoints: -5, multiplier: 0 },
            { name: 'bronze', minLifetimePoints: 1, multiplier: 1 },
            { name: 'Silver', minLifetimePoints: 2000, multiplier: 1.25 },
            null, 'junk',
        ]);
        expect(tiers).toEqual([
            { name: 'Bronze', minLifetimePoints: 0, multiplier: 1 },
            { name: 'Silver', minLifetimePoints: 2000, multiplier: 1.25 },
            { name: 'Gold', minLifetimePoints: 10000, multiplier: 1.5 },
        ]);
        expect(normaliseTiers('[{"name":"X","minLifetimePoints":10,"multiplier":2}]')).toEqual([{ name: 'X', minLifetimePoints: 10, multiplier: 2 }]);
        expect(normaliseTiers('not json')).toEqual([]);
        expect(normaliseTiers({ name: 'obj' })).toEqual([]);
    });
});

describe('earnPoints', () => {
    it('gives 1 point per £1 at the base rate, flooring', () => {
        expect(earnPoints(12345, 1)).toBe(123);
        expect(earnPoints(99, 1)).toBe(0);
        expect(earnPoints(100, 1)).toBe(1);
    });

    it('applies tier multipliers and fractional rates', () => {
        expect(earnPoints(12000, 1, 1.25)).toBe(150);
        expect(earnPoints(12345, 1, 1.25)).toBe(154); // 123.45 × 1.25 = 154.3125
        expect(earnPoints(12345, 0.5)).toBe(61);
        expect(earnPoints(12345, 2, 1.5)).toBe(370); // 123.45 × 3 = 370.35
    });

    it('is robust to floating point (100 × 0.57 = 56.999…) and bad input', () => {
        expect(earnPoints(10000, 0.57)).toBe(57);
        expect(earnPoints(30000, 0.1)).toBe(30);
        expect(earnPoints(-500, 1)).toBe(0);
        expect(earnPoints(500, 0)).toBe(0);
        expect(earnPoints(NaN, 1)).toBe(0);
        expect(earnPoints(500, 1, 0)).toBe(0);
    });

    it('uses the tier multiplier of the customer', () => {
        expect(earnPoints(10000, 1, tierMultiplier(0, DEFAULT_TIERS))).toBe(100);
        expect(earnPoints(10000, 1, tierMultiplier(2000, DEFAULT_TIERS))).toBe(125);
        expect(earnPoints(10000, 1, tierMultiplier(10000, DEFAULT_TIERS))).toBe(150);
    });
});

describe('redeem limits', () => {
    const base = { balancePoints: 1000, minRedeemPoints: 100, maxRedeemPercent: 50, valueMinorPerPoint: 1, subTotalWithTax: 10000 };

    it('values points at the configured rate', () => {
        expect(redeemValueMinor(150, 1)).toBe(150);
        expect(redeemValueMinor(150, 0.5)).toBe(75);
        expect(redeemValueMinor(3, 0.33)).toBe(0);
        expect(redeemValueMinor(0, 1)).toBe(0);
        expect(redeemValueMinor(100, 0.07)).toBe(7);
    });

    it('caps the discount at the configured share of the subtotal', () => {
        expect(maxRedeemValueMinor(10000, 50)).toBe(5000);
        expect(maxRedeemValueMinor(999, 50)).toBe(499);
        expect(maxRedeemValueMinor(10000, 150)).toBe(10000);
        expect(maxRedeemValueMinor(10000, -5)).toBe(0);
    });

    it('accepts a valid redemption', () => {
        expect(validateRedeem({ ...base, points: 500 })).toEqual({ ok: true, valueMinor: 500, maxPoints: 1000 });
        expect(validateRedeem({ ...base, points: 100 })).toMatchObject({ ok: true, valueMinor: 100 });
    });

    it('rejects below the minimum', () => {
        expect(validateRedeem({ ...base, points: 99 })).toMatchObject({ ok: false, reason: 'below_minimum' });
    });

    it('rejects more than the balance', () => {
        expect(validateRedeem({ ...base, points: 1001 })).toMatchObject({ ok: false, reason: 'insufficient_points', maxPoints: 1000 });
    });

    it('rejects when the value exceeds the percent cap and tells the caller the max', () => {
        const r = validateRedeem({ ...base, balancePoints: 20000, points: 6000 });
        expect(r).toMatchObject({ ok: false, reason: 'over_max_percent', maxPoints: 5000 });
        expect(validateRedeem({ ...base, balancePoints: 20000, points: 5000 })).toMatchObject({ ok: true, valueMinor: 5000 });
    });

    it('rejects non-integers, zero, negatives and zero-value redemptions', () => {
        expect(validateRedeem({ ...base, points: 0 })).toMatchObject({ ok: false, reason: 'invalid_points' });
        expect(validateRedeem({ ...base, points: -5 })).toMatchObject({ ok: false, reason: 'invalid_points' });
        expect(validateRedeem({ ...base, points: 10.5 })).toMatchObject({ ok: false, reason: 'invalid_points' });
        expect(validateRedeem({ ...base, points: NaN })).toMatchObject({ ok: false, reason: 'invalid_points' });
        expect(validateRedeem({ ...base, points: 100, valueMinorPerPoint: 0 })).toMatchObject({ ok: false, reason: 'no_value' });
    });

    it('computes the most points redeemable on an order', () => {
        expect(maxRedeemablePoints(base)).toBe(1000); // balance-bound
        expect(maxRedeemablePoints({ ...base, balancePoints: 20000 })).toBe(5000); // cap-bound
        expect(maxRedeemablePoints({ ...base, balancePoints: 20000, valueMinorPerPoint: 0.5 })).toBe(10000);
        expect(maxRedeemablePoints({ ...base, subTotalWithTax: 150 })).toBe(0); // cap 75 < min 100
        expect(maxRedeemablePoints({ ...base, balancePoints: 0 })).toBe(0);
        expect(maxRedeemablePoints({ ...base, balancePoints: 50 })).toBe(0); // below minimum
    });
});

describe('expiry', () => {
    it('adds months clamping to the end of the month', () => {
        expect(addMonths(new Date('2026-01-31T10:00:00.000Z'), 1).toISOString()).toBe('2026-02-28T10:00:00.000Z');
        expect(addMonths(new Date('2024-01-31T00:00:00.000Z'), 1).toISOString()).toBe('2024-02-29T00:00:00.000Z');
        expect(addMonths(new Date('2026-03-15T00:00:00.000Z'), 12).toISOString()).toBe('2027-03-15T00:00:00.000Z');
        expect(addMonths(new Date('2026-11-30T00:00:00.000Z'), 3).toISOString()).toBe('2027-02-28T00:00:00.000Z');
    });

    it('computes the expiry timestamp for new earnings, null when disabled', () => {
        const now = new Date('2026-09-16T12:00:00.000Z');
        expect(expiresAtFor(now, 12)?.toISOString()).toBe('2027-09-16T12:00:00.000Z');
        expect(expiresAtFor(now, null)).toBeNull();
        expect(expiresAtFor(now, 0)).toBeNull();
        expect(expiresAtFor(now, undefined)).toBeNull();
    });

    it('expires what is left of expired earnings after oldest-first consumption', () => {
        // 1000 earned and expired, nothing spent → all 1000 expire
        expect(expirablePoints({ balancePoints: 1000, expiredEarnPoints: 1000, consumedPoints: 0 })).toBe(1000);
        // 1000 expired, 400 redeemed (oldest first) → 600 expire
        expect(expirablePoints({ balancePoints: 600, expiredEarnPoints: 1000, consumedPoints: 400 })).toBe(600);
        // expired earn was fully spent → nothing
        expect(expirablePoints({ balancePoints: 500, expiredEarnPoints: 1000, consumedPoints: 1000 })).toBe(0);
        // second monthly pass: 1000 expired last month (consumed=1000), new 200 expired now
        expect(expirablePoints({ balancePoints: 700, expiredEarnPoints: 1200, consumedPoints: 1000 })).toBe(200);
        // reversal of an expired earn does not touch newer points
        expect(expirablePoints({ balancePoints: 100, expiredEarnPoints: 100, consumedPoints: 100 })).toBe(0);
        // never more than the balance
        expect(expirablePoints({ balancePoints: 50, expiredEarnPoints: 1000, consumedPoints: 0 })).toBe(50);
        expect(expirablePoints({ balancePoints: 0, expiredEarnPoints: 1000, consumedPoints: 0 })).toBe(0);
    });

    it('a redeem that was later released does not count as consumption', () => {
        // 1000 earned (now expired); 400 redeemed at checkout, then the order was abandoned and the
        // 400 released: the ledger holds -400 (redeem, released) and +400 (release); balance is 1000.
        expect(expirablePoints({ balancePoints: 1000, expiredEarnPoints: 1000, consumedPoints: 400, releasedRedeemPoints: 400 })).toBe(1000);
        // Same, but a real (final) 300 redeem also happened: only the 300 shelters points.
        expect(expirablePoints({ balancePoints: 700, expiredEarnPoints: 1000, consumedPoints: 700, releasedRedeemPoints: 400 })).toBe(700);
        // Released points never exceed what was consumed (defensive).
        expect(expirablePoints({ balancePoints: 1000, expiredEarnPoints: 1000, consumedPoints: 100, releasedRedeemPoints: 400 })).toBe(1000);
        // Omitted → behaves as before.
        expect(expirablePoints({ balancePoints: 600, expiredEarnPoints: 1000, consumedPoints: 400 })).toBe(600);
    });
});
