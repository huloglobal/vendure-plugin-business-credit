// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Module L — loyalty points: per-channel programme config with tiers,
 * lazily created accounts, earning on settled orders, redemption at
 * checkout via a negative surcharge, expiry, admin + storefront REST.
 */
export { LoyaltyService, PENDING_REDEEM_MAX_DAYS, mapLoyaltyConfigRow, mapLoyaltyAccountRow, mapLoyaltyTxRow } from './loyalty.service';
export { LoyaltyController, sendLoyaltyError } from './loyalty.controller';
export { ShopLoyaltyController } from './shop-loyalty.controller';
export { LoyaltyCron, LOYALTY_CRON } from './loyalty.cron';
export type { LoyaltyCronReport } from './loyalty.cron';
export {
    DEFAULT_TIERS, LOYALTY_SURCHARGE_SKU, normaliseTiers, resolveTier, nextTier, tierMultiplier, earnPoints, redeemValueMinor,
    maxRedeemValueMinor, maxRedeemablePoints, validateRedeem, addMonths as addMonthsLoyalty, expiresAtFor, expirablePoints,
} from './loyalty-math';
export * from './types';
