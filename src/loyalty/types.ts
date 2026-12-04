// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { LoyaltyTxKind } from '../schema';
import { BUY_URL } from '../runtime';

/** Thrown by `LoyaltyService`; controllers map it with `sendLoyaltyError`. */
export class LoyaltyError extends Error {
    constructor(public status: number, public code: string, message?: string, public extra?: Record<string, unknown>) {
        super(message || code);
        this.name = 'LoyaltyError';
    }
    toJSON(): Record<string, unknown> {
        const body: Record<string, unknown> = { error: this.code, message: this.message, ...(this.extra || {}) };
        // A locked feature always says where the licence is bought.
        if (this.status === 402 || this.code === 'licence_required') body.buyUrl = BUY_URL;
        return body;
    }
}

export interface LoyaltyTier {
    name: string;
    /** Lifetime points needed to reach the tier (the lowest tier normally starts at 0). */
    minLifetimePoints: number;
    /** Earn multiplier while in the tier (1 = base rate). */
    multiplier: number;
}

export interface LoyaltyConfig {
    id: number;
    channelId: number;
    enabled: boolean;
    programmeName: string;
    /** Points earned per 100 minor units (per £1 / €1 / $1) of `order.totalWithTax`. */
    earnPointsPer100Minor: number;
    /** Minor units one point is worth when redeemed. */
    redeemValueMinorPerPoint: number;
    minRedeemPoints: number;
    /** Max share of `order.subTotalWithTax` a redemption may cover (0–100). */
    maxRedeemPercent: number;
    /** Months until earned points expire; `null` = never. */
    expiryMonths: number | null;
    /** Points granted when a loyalty account is first created (0 = off). */
    signupBonusPoints: number;
    /** Earn on orders paid with the `business-credit` (Pay on Account) handler. */
    earnOnAccountOrders: boolean;
    tiers: LoyaltyTier[];
    createdAt: string;
    updatedAt: string;
}

export type LoyaltyConfigPatch = Partial<Omit<LoyaltyConfig, 'id' | 'channelId' | 'createdAt' | 'updatedAt'>>;

export interface LoyaltyAccountRow {
    id: number;
    channelId: number;
    customerId: number;
    balancePoints: number;
    lifetimePoints: number;
    tier: string | null;
    createdAt: string;
    updatedAt: string;
    /** Present on list/detail reads (joined from `customer`). */
    customerName?: string | null;
    customerEmail?: string | null;
    balanceValueMinor?: number;
}

/** `pending` = redeem on an order not yet placed; `released` = a redeem that was given back. */
export type LoyaltyTxStatus = 'final' | 'pending' | 'released';

/**
 * One ledger row. `points` is signed: `earn`/`bonus`/`release` and positive
 * `adjust` add, `redeem`/`expire`/`reversal` and negative `adjust` subtract.
 * `balancePoints` on the account is the running sum.
 */
export interface LoyaltyTxRow {
    id: number;
    loyaltyAccountId: number;
    channelId: number;
    customerId: number;
    kind: LoyaltyTxKind;
    points: number;
    orderId: number | null;
    orderCode: string | null;
    /** The credit invoice the row belongs to (points redeemed against it, or earned on an admin-raised invoice). */
    invoiceId: number | null;
    surchargeId: number | null;
    /** Order total for `earn`, discount value for `redeem`/`release`. */
    valueMinor: number | null;
    status: LoyaltyTxStatus;
    note: string | null;
    expiresAt: string | null;
    actorName: string | null;
    createdAt: string;
}

export interface LoyaltySummary {
    enabled: boolean;
    programmeName: string;
    balancePoints: number;
    balanceValueMinor: number;
    currencyCode: string;
    lifetimePoints: number;
    tier: string | null;
    nextTier: { name: string; pointsToGo: number } | null;
    expiringSoon: { points: number; at: string } | null;
    earnRate: { pointsPer100Minor: number; multiplier: number };
    redeem: { minPoints: number; maxPercent: number; valueMinorPerPoint: number };
    /** A redemption sitting on the customer's current (unplaced) order, if any. */
    pendingRedemption: { points: number; valueMinor: number; orderCode: string | null } | null;
}

/** Returned by the shop endpoints when the programme is off or unlicensed. */
export interface LoyaltyDisabled {
    enabled: false;
    programmeName: string;
}

export interface LoyaltyStats {
    channelId: number;
    currencyCode: string;
    premium: boolean;
    enabled: boolean;
    members: number;
    pointsOutstanding: number;
    valueOutstandingMinor: number;
    pendingRedeemPoints: number;
    earnedLast30d: number;
    redeemedLast30d: number;
    redeemedValueLast30dMinor: number;
    expiredLast30d: number;
    tiers: Array<{ name: string; members: number }>;
}

export interface EarnResult {
    earned: boolean;
    points: number;
    /** Why nothing was earned (`licence_required`, `disabled`, `already_earned`, `on_account`, `no_customer`, `zero`, `in_flight`, `seller_order`). */
    reason?: string;
}

export interface RedeemResult {
    ok: true;
    pointsRedeemed: number;
    valueMinor: number;
    order: { code: string; totalWithTax: number };
}

export interface UnredeemResult {
    ok: true;
    pointsReleased: number;
    order: { code: string; totalWithTax: number } | null;
}

export interface LoyaltySweepReport {
    scanned: number;
    released: number;
    surchargesRemoved: number;
    finalised: number;
    errors: number;
}

export interface LoyaltyExpiryReport {
    premium: boolean;
    accounts: number;
    expired: number;
    pointsExpired: number;
    errors: number;
}

export interface LoyaltyPaged<T> {
    items: T[];
    total: number;
    page: number;
    pageSize: number;
}

export interface LoyaltyAccountFilters {
    channelId?: number;
    search?: string;
    tier?: string;
    page?: number;
    pageSize?: number;
}

export interface LoyaltyTxFilters {
    channelId?: number;
    customerId?: number;
    kind?: LoyaltyTxKind;
    status?: LoyaltyTxStatus;
    orderId?: number;
    page?: number;
    pageSize?: number;
}

export type LoyaltyExportKind = 'accounts' | 'transactions';

export type RedeemRejectReason = 'invalid_points' | 'below_minimum' | 'insufficient_points' | 'over_max_percent' | 'no_value';

export interface RedeemCheckInput {
    points: number;
    balancePoints: number;
    minRedeemPoints: number;
    maxRedeemPercent: number;
    valueMinorPerPoint: number;
    /** `order.subTotalWithTax` without any loyalty surcharge already on the order. */
    subTotalWithTax: number;
}

export type RedeemCheck =
    | { ok: true; valueMinor: number; maxPoints: number }
    | { ok: false; reason: RedeemRejectReason; message: string; maxPoints: number };

/** `POST /business-credit/my/loyalty/redeem-invoice` result. */
export interface InvoiceRedeemResult {
    ok: true;
    invoiceId: number;
    invoiceNumber: string;
    pointsRedeemed: number;
    valueMinor: number;
    settlementId: number;
    balanceMinor: number;
    balancePoints: number;
}
