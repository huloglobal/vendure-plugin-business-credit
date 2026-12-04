// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { forwardRef, Inject, Injectable, OnModuleInit } from '@nestjs/common';
import {
    ActiveOrderService, EventBus, ID, Logger, Order, OrderPlacedEvent, OrderService, OrderStateTransitionEvent, RequestContext,
    RequestContextService, TransactionalConnection,
} from '@vendure/core';

import { BusinessCreditEvent, writeEventRow } from '../accounts/events';
import { hasPremium, noteLocked } from '../runtime';
import { LOYALTY_TX_KINDS, LoyaltyTxKind, T, ensureBusinessCreditSchema } from '../schema';
import { SettlementsService } from '../settlements/settlements.service';
import {
    DEFAULT_TIERS, LOYALTY_SURCHARGE_SKU, earnPoints, expirablePoints, expiresAtFor, maxRedeemablePoints, nextTier, normaliseTiers,
    redeemValueMinor, resolveTier, tierMultiplier, validateRedeem,
} from './loyalty-math';
import {
    EarnResult, InvoiceRedeemResult, LoyaltyAccountFilters, LoyaltyAccountRow, LoyaltyConfig, LoyaltyConfigPatch, LoyaltyDisabled, LoyaltyError,
    LoyaltyExpiryReport, LoyaltyExportKind, LoyaltyPaged, LoyaltyStats, LoyaltySummary, LoyaltySweepReport, LoyaltyTxFilters,
    LoyaltyTxRow, LoyaltyTxStatus, RedeemResult, UnredeemResult,
} from './types';

const loggerCtx = 'BusinessCredit:Loyalty';

/** Order states in which the storefront may still change the order (surcharges included). */
const EDITABLE_ORDER_STATES = new Set<string>(['AddingItems', 'ArrangingPayment']);
/** Pending redemptions older than this are given back by the daily sweep. */
export const PENDING_REDEEM_MAX_DAYS = 7;

// ── Row helpers (tolerant of string/Date/bigint-as-string) ──────────
function num(v: unknown, fallback = 0): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
}

function toIso(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value as any);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** `YYYY-MM-DD HH:MM:SS.mmm` in UTC — accepted by MariaDB DATETIME(3) and Postgres TIMESTAMP. */
function toSqlDateTime(d: Date): string {
    return d.toISOString().slice(0, 23).replace('T', ' ');
}

function clampPage(page?: number, pageSize?: number, maxSize = 500): { page: number; pageSize: number; offset: number } {
    const p = Math.max(1, Math.floor(num(page, 1)) || 1);
    const ps = Math.max(1, Math.min(maxSize, Math.floor(num(pageSize, 50)) || 50));
    return { page: p, pageSize: ps, offset: (p - 1) * ps };
}

function csvEscape(v: unknown): string {
    if (v === null || v === undefined) return '';
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Text a spreadsheet would run as a formula (customer-entered company names,
    // purchase orders, references) gets a leading apostrophe; numbers stay numbers.
    if (typeof v !== 'number' && typeof v !== 'bigint' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function mapLoyaltyConfigRow(r: any): LoyaltyConfig {
    return {
        id: num(r.id), channelId: num(r.channelId),
        enabled: !!Number(r.enabled || 0),
        programmeName: String(r.programmeName || 'Reward points'),
        earnPointsPer100Minor: num(r.earnPointsPer100Minor, 1),
        redeemValueMinorPerPoint: num(r.redeemValueMinorPerPoint, 1),
        minRedeemPoints: Math.max(0, Math.trunc(num(r.minRedeemPoints, 100))),
        maxRedeemPercent: Math.min(100, Math.max(0, Math.trunc(num(r.maxRedeemPercent, 50)))),
        expiryMonths: r.expiryMonths === null || r.expiryMonths === undefined ? null : Math.trunc(num(r.expiryMonths, 12)) || null,
        signupBonusPoints: Math.max(0, Math.trunc(num(r.signupBonusPoints, 0))),
        earnOnAccountOrders: r.earnOnAccountOrders == null ? true : !!Number(r.earnOnAccountOrders),
        tiers: normaliseTiers(r.tiers),
        createdAt: toIso(r.createdAt) || '', updatedAt: toIso(r.updatedAt) || '',
    };
}

export function mapLoyaltyAccountRow(r: any, valueMinorPerPoint?: number): LoyaltyAccountRow {
    const balance = Math.trunc(num(r.balancePoints));
    const customerName = [r.firstName, r.lastName].filter(Boolean).join(' ').trim();
    return {
        id: num(r.id), channelId: num(r.channelId), customerId: num(r.customerId),
        balancePoints: balance, lifetimePoints: Math.trunc(num(r.lifetimePoints)),
        tier: r.tier ?? null,
        createdAt: toIso(r.createdAt) || '', updatedAt: toIso(r.updatedAt) || '',
        ...(r.emailAddress !== undefined ? { customerName: customerName || null, customerEmail: r.emailAddress ?? null } : {}),
        ...(valueMinorPerPoint !== undefined ? { balanceValueMinor: redeemValueMinor(Math.max(0, balance), valueMinorPerPoint) } : {}),
    };
}

export function mapLoyaltyTxRow(r: any): LoyaltyTxRow {
    return {
        id: num(r.id), loyaltyAccountId: num(r.loyaltyAccountId), channelId: num(r.channelId), customerId: num(r.customerId),
        kind: String(r.kind) as LoyaltyTxKind, points: Math.trunc(num(r.points)),
        orderId: r.orderId === null || r.orderId === undefined ? null : num(r.orderId),
        orderCode: r.orderCode ?? null,
        invoiceId: r.invoiceId === null || r.invoiceId === undefined ? null : num(r.invoiceId),
        surchargeId: r.surchargeId === null || r.surchargeId === undefined ? null : num(r.surchargeId),
        valueMinor: r.valueMinor === null || r.valueMinor === undefined ? null : num(r.valueMinor),
        status: String(r.status || 'final') as LoyaltyTxStatus,
        note: r.note ?? null, expiresAt: toIso(r.expiresAt), actorName: r.actorName ?? null,
        createdAt: toIso(r.createdAt) || '',
    };
}

interface TxInsert {
    loyaltyAccountId: number; channelId: number; customerId: number; kind: LoyaltyTxKind; points: number;
    orderId?: number | null; orderCode?: string | null; invoiceId?: number | null; surchargeId?: number | null; valueMinor?: number | null;
    status?: LoyaltyTxStatus; note?: string | null; expiresAt?: Date | null; actorName?: string | null;
}

/**
 * Loyalty points programme (premium feature `loyalty`), one config per channel.
 *
 * Earning: `OrderStateTransitionEvent` → `PaymentSettled` and `OrderPlacedEvent`
 * (orders whose handler settles at once, e.g. Pay on Account) both call
 * `earnForOrder`, de-duplicated per order by a DB check plus an in-process
 * in-flight set. `Cancelled` reverses the earn (clamped so the balance never
 * goes negative) and gives back any redemption on that order.
 *
 * Redeeming: a negative Vendure surcharge (`sku LOYALTY-POINTS`) on the active
 * order plus a `pending` redeem row; `OrderPlacedEvent` makes it `final`,
 * `unredeem` or the daily sweep (`LoyaltyCron`) give it back.
 *
 * Ledger: `business_credit_loyalty_tx.points` is signed and the account's
 * `balancePoints` is its running sum; `lifetimePoints` only ever counts
 * credits (earn, bonus, positive adjust) minus reversals and drives tiers.
 * A tier change publishes `BusinessCreditEvent('loyalty.tier_changed', …)`
 * which the dunning module emails.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class LoyaltyService implements OnModuleInit {
    /** Orders being processed by `earnForOrder` right now (both events can fire back to back). */
    private inFlight = new Set<number>();
    private currencyCache = new Map<number, string>();

    constructor(
        private connection: TransactionalConnection,
        private eventBus: EventBus,
        private orderService: OrderService,
        private activeOrderService: ActiveOrderService,
        private requestContextService: RequestContextService,
        // forwardRef: the module graph imports this file while the settlements module is still loading.
        @Inject(forwardRef(() => SettlementsService)) private settlements: SettlementsService,
    ) {}

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e?.message || e}`, loggerCtx);
        }
        try {
            this.eventBus.ofType(OrderStateTransitionEvent).subscribe((event) => {
                this.onOrderTransition(event).catch((e: any) =>
                    Logger.error(`loyalty handling of ${event?.order?.code} → ${event?.toState} failed: ${e?.message || e}`, loggerCtx));
            });
            this.eventBus.ofType(OrderPlacedEvent).subscribe((event) => {
                this.onOrderPlaced(event).catch((e: any) =>
                    Logger.error(`loyalty handling of placed order ${event?.order?.code} failed: ${e?.message || e}`, loggerCtx));
            });
            // Admin-raised invoices (no order) earn when they are paid in full (0.5.0, premium).
            this.eventBus.ofType(BusinessCreditEvent).subscribe((event: any) => {
                if (event?.type !== 'invoice.paid') return;
                const invoiceId = Number(event?.payload?.invoiceId);
                if (!Number.isInteger(invoiceId) || invoiceId <= 0) return;
                this.earnForInvoice(invoiceId).catch((e: any) =>
                    Logger.error(`loyalty earning on invoice ${invoiceId} failed: ${e?.message || e}`, loggerCtx));
            });
        } catch (e: any) {
            Logger.error(`loyalty event subscription failed: ${e?.message || e}`, loggerCtx);
        }
    }

    // ── Event handlers ──────────────────────────────────────────────
    async onOrderTransition(event: OrderStateTransitionEvent): Promise<void> {
        if (event.toState === 'PaymentSettled') {
            await this.earnForOrder(event.ctx, event.order);
        } else if (event.toState === 'Cancelled') {
            await this.reverseForOrder(event.ctx, event.order);
        }
    }

    async onOrderPlaced(event: OrderPlacedEvent): Promise<void> {
        await this.finaliseRedemption(Number(event.order.id));
        if (event.toState === 'PaymentSettled' || event.order.state === 'PaymentSettled') {
            await this.earnForOrder(event.ctx, event.order);
        }
    }

    // ── Config ──────────────────────────────────────────────────────
    /** The channel's programme config, creating the row with defaults on first read. */
    async getConfig(channelId: number): Promise<LoyaltyConfig> {
        const id = Number(channelId);
        if (!Number.isFinite(id) || id <= 0) throw new LoyaltyError(400, 'bad_channel', 'channelId is required');
        const rows = await this.db.query(`SELECT * FROM ${T.loyaltyConfig} WHERE channelId = ?`, [id]);
        if (rows?.length) return mapLoyaltyConfigRow(rows[0]);
        try {
            await this.db.query(
                `INSERT INTO ${T.loyaltyConfig} (channelId, tiers, createdAt, updatedAt) VALUES (?, ?, NOW(3), NOW(3))`,
                [id, JSON.stringify(DEFAULT_TIERS)],
            );
        } catch (e: any) {
            Logger.debug(`loyalty config row for channel ${id} already created: ${e?.message || e}`, loggerCtx);
        }
        const again = await this.db.query(`SELECT * FROM ${T.loyaltyConfig} WHERE channelId = ?`, [id]);
        if (!again?.length) throw new LoyaltyError(500, 'config_unavailable', `Could not create loyalty config for channel ${id}`);
        return mapLoyaltyConfigRow(again[0]);
    }

    /** Partial update; unknown keys ignored, each known key sanitised. Premium `loyalty`. */
    async updateConfig(channelId: number, patch: LoyaltyConfigPatch, actor: string | null): Promise<LoyaltyConfig> {
        this.requirePremium();
        const before = await this.getConfig(channelId);
        const p: any = patch || {};
        const sets: string[] = [];
        const params: any[] = [];
        const changed: string[] = [];
        const set = (col: string, value: any) => { sets.push(`${col} = ?`); params.push(value); changed.push(col); };
        const rate = (v: unknown, fallback: number) => {
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? Math.min(999999, Math.round(n * 10000) / 10000) : fallback;
        };

        if (p.enabled !== undefined) set('enabled', p.enabled ? 1 : 0);
        if (p.programmeName !== undefined) set('programmeName', String(p.programmeName || '').trim().slice(0, 64) || 'Reward points');
        if (p.earnPointsPer100Minor !== undefined) set('earnPointsPer100Minor', rate(p.earnPointsPer100Minor, before.earnPointsPer100Minor));
        if (p.redeemValueMinorPerPoint !== undefined) set('redeemValueMinorPerPoint', rate(p.redeemValueMinorPerPoint, before.redeemValueMinorPerPoint));
        if (p.minRedeemPoints !== undefined) set('minRedeemPoints', Math.max(0, Math.trunc(num(p.minRedeemPoints, before.minRedeemPoints))));
        if (p.maxRedeemPercent !== undefined) set('maxRedeemPercent', Math.min(100, Math.max(0, Math.trunc(num(p.maxRedeemPercent, before.maxRedeemPercent)))));
        if (p.expiryMonths !== undefined) {
            const n = p.expiryMonths === null || p.expiryMonths === '' ? null : Math.trunc(num(p.expiryMonths, 0));
            set('expiryMonths', n == null || n <= 0 ? null : Math.min(240, n));
        }
        if (p.signupBonusPoints !== undefined) set('signupBonusPoints', Math.max(0, Math.trunc(num(p.signupBonusPoints, 0))));
        if (p.earnOnAccountOrders !== undefined) set('earnOnAccountOrders', p.earnOnAccountOrders ? 1 : 0);
        if (p.tiers !== undefined) set('tiers', JSON.stringify(normaliseTiers(p.tiers)));

        if (!sets.length) return before;
        sets.push('updatedAt = NOW(3)');
        params.push(Number(channelId));
        await this.db.query(`UPDATE ${T.loyaltyConfig} SET ${sets.join(', ')} WHERE channelId = ?`, params);
        await this.audit(Number(channelId), 'loyalty.config_updated', { changed }, actor);
        Logger.info(`Loyalty config updated for channel ${channelId}: ${changed.join(', ')}`, loggerCtx);
        return this.getConfig(channelId);
    }

    /** Premium licence AND the channel switch — the programme is live for customers. */
    async isActive(channelId: number): Promise<{ active: boolean; cfg: LoyaltyConfig }> {
        const cfg = await this.getConfig(channelId);
        if (!hasPremium()) {
            if (cfg.enabled) noteLocked('loyalty');
            return { active: false, cfg };
        }
        return { active: cfg.enabled, cfg };
    }

    private requirePremium(): void {
        if (hasPremium()) return;
        noteLocked('loyalty');
        throw new LoyaltyError(402, 'licence_required', 'The loyalty programme needs a licence', { feature: 'loyalty' });
    }

    async channelCurrency(channelId: number): Promise<string> {
        const cached = this.currencyCache.get(channelId);
        if (cached) return cached;
        let code = 'GBP';
        try {
            const rows = await this.db.query(`SELECT \`defaultCurrencyCode\` FROM channel WHERE id = ?`, [channelId]);
            if (rows?.[0]?.defaultCurrencyCode) code = String(rows[0].defaultCurrencyCode).toUpperCase().slice(0, 8);
        } catch { /* default */ }
        this.currencyCache.set(channelId, code);
        return code;
    }

    // ── Accounts ────────────────────────────────────────────────────
    private async loadAccountById(id: number): Promise<LoyaltyAccountRow | null> {
        const [r] = await this.db.query(`SELECT * FROM ${T.loyaltyAccount} WHERE id = ?`, [id]);
        return r ? mapLoyaltyAccountRow(r) : null;
    }

    async findAccount(channelId: number, customerId: number): Promise<LoyaltyAccountRow | null> {
        const [r] = await this.db.query(
            `SELECT a.*, c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\` FROM ${T.loyaltyAccount} a LEFT JOIN customer c ON c.id = a.customerId
             WHERE a.channelId = ? AND a.customerId = ?`, [Number(channelId), Number(customerId)],
        );
        return r ? mapLoyaltyAccountRow(r) : null;
    }

    /**
     * The customer's loyalty account in the channel, created on first use.
     * A new account receives `signupBonusPoints` (when the programme is
     * active) as a `bonus` row with the usual expiry.
     */
    async getOrCreate(channelId: number, customerId: number, cfg?: LoyaltyConfig): Promise<LoyaltyAccountRow> {
        const chId = Number(channelId);
        const cuId = Number(customerId);
        if (!Number.isInteger(cuId) || cuId <= 0) throw new LoyaltyError(400, 'bad_customer', 'customerId is required');
        const existing = await this.findAccount(chId, cuId);
        if (existing) return existing;
        const config = cfg || await this.getConfig(chId);
        const tier = resolveTier(0, config.tiers)?.name ?? null;
        let created = false;
        try {
            await this.db.query(
                `INSERT INTO ${T.loyaltyAccount} (channelId, customerId, balancePoints, lifetimePoints, tier, createdAt, updatedAt)
                 VALUES (?, ?, 0, 0, ?, NOW(3), NOW(3))`, [chId, cuId, tier],
            );
            created = true;
        } catch (e: any) {
            Logger.debug(`loyalty account for customer ${cuId} in channel ${chId} already exists: ${e?.message || e}`, loggerCtx);
        }
        const account = await this.findAccount(chId, cuId);
        if (!account) throw new LoyaltyError(500, 'account_unavailable', 'Could not create the loyalty account');
        if (created && config.signupBonusPoints > 0 && config.enabled && hasPremium()) {
            await this.insertTx({
                loyaltyAccountId: account.id, channelId: chId, customerId: cuId, kind: 'bonus', points: config.signupBonusPoints,
                note: 'Welcome bonus', expiresAt: expiresAtFor(new Date(), config.expiryMonths), actorName: 'system',
            });
            await this.applyDelta(account.id, config.signupBonusPoints, config.signupBonusPoints);
            await this.recomputeTier(chId, account.id, config);
            return (await this.findAccount(chId, cuId)) || account;
        }
        return account;
    }

    /** Take `points` off the balance only if they are there; false when they are not. */
    private async debitIfAvailable(accountId: number, points: number): Promise<boolean> {
        const p = Math.trunc(points);
        if (p <= 0) return true;
        const res = await this.db.query(
            `UPDATE ${T.loyaltyAccount} SET balancePoints = balancePoints - ?, updatedAt = NOW(3) WHERE id = ? AND balancePoints >= ?`,
            [p, accountId, p], { needAffected: true },
        );
        return Number(res?.affectedRows ?? res?.rowCount ?? 1) > 0;
    }

    /** Atomic balance/lifetime increments (no read-modify-write). */
    private async applyDelta(accountId: number, balanceDelta: number, lifetimeDelta: number): Promise<void> {
        await this.db.query(
            `UPDATE ${T.loyaltyAccount} SET balancePoints = balancePoints + ?, lifetimePoints = GREATEST(0, lifetimePoints + ?), updatedAt = NOW(3) WHERE id = ?`,
            [Math.trunc(balanceDelta), Math.trunc(lifetimeDelta), accountId],
        );
    }

    /**
     * Re-derive the tier from lifetime points; on change update the row,
     * write an audit row and publish `loyalty.tier_changed` (module P emails
     * it). Downgrades (after a reversal) publish too.
     */
    async recomputeTier(channelId: number, accountId: number, cfg?: LoyaltyConfig): Promise<{ changed: boolean; tier: string | null }> {
        const config = cfg || await this.getConfig(channelId);
        const [r] = await this.db.query(
            `SELECT a.*, c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\` FROM ${T.loyaltyAccount} a LEFT JOIN customer c ON c.id = a.customerId WHERE a.id = ?`,
            [accountId],
        );
        if (!r) return { changed: false, tier: null };
        const account = mapLoyaltyAccountRow(r);
        const newTier = resolveTier(account.lifetimePoints, config.tiers)?.name ?? null;
        if ((newTier ?? null) === (account.tier ?? null)) return { changed: false, tier: newTier };
        await this.db.query(`UPDATE ${T.loyaltyAccount} SET tier = ?, updatedAt = NOW(3) WHERE id = ?`, [newTier, accountId]);
        const payload = {
            customerId: account.customerId, customerEmail: account.customerEmail ?? null, customerName: account.customerName ?? null,
            programmeName: config.programmeName, tier: newTier, previousTier: account.tier ?? null,
            points: account.balancePoints, lifetimePoints: account.lifetimePoints,
        };
        await this.audit(channelId, 'loyalty.tier_changed', payload, 'system');
        // Only an upgrade is announced to the customer; a downgrade after a
        // cancellation is audited but never emailed as "you have reached…".
        const rank = (name: string | null) => (config.tiers || []).findIndex((t: any) => t?.name === name);
        const upgrade = !!newTier && (account.tier == null || rank(newTier) > rank(account.tier));
        if (upgrade) {
            try {
                await this.eventBus.publish(new BusinessCreditEvent('loyalty.tier_changed', Number(channelId), null, payload, 'system'));
            } catch (e: any) {
                Logger.error(`Could not publish loyalty.tier_changed: ${e?.message || e}`, loggerCtx);
            }
        }
        Logger.info(`Loyalty tier for customer ${account.customerId} (channel ${channelId}): ${account.tier ?? '—'} → ${newTier ?? '—'}`, loggerCtx);
        return { changed: true, tier: newTier };
    }

    /** Storefront summary; `{ enabled:false }` when unlicensed or switched off. */
    async summary(channelId: number, customerId: number): Promise<LoyaltySummary | LoyaltyDisabled> {
        const chId = Number(channelId);
        const { active, cfg } = await this.isActive(chId);
        if (!active) return { enabled: false, programmeName: cfg.programmeName };
        const account = await this.getOrCreate(chId, Number(customerId), cfg);
        const currencyCode = await this.channelCurrency(chId);
        const balance = Math.max(0, account.balancePoints);
        const [pending] = await this.db.query(
            `SELECT points, valueMinor, orderCode FROM ${T.loyaltyTx} WHERE loyaltyAccountId = ? AND kind = 'redeem' AND status = 'pending' ORDER BY id DESC LIMIT 1`,
            [account.id],
        );
        return {
            enabled: true,
            programmeName: cfg.programmeName,
            balancePoints: balance,
            balanceValueMinor: redeemValueMinor(balance, cfg.redeemValueMinorPerPoint),
            currencyCode,
            lifetimePoints: account.lifetimePoints,
            tier: account.tier,
            nextTier: nextTier(account.lifetimePoints, cfg.tiers),
            expiringSoon: await this.expiringSoon(account.id, balance, new Date()),
            earnRate: { pointsPer100Minor: cfg.earnPointsPer100Minor, multiplier: tierMultiplier(account.lifetimePoints, cfg.tiers) },
            redeem: { minPoints: cfg.minRedeemPoints, maxPercent: cfg.maxRedeemPercent, valueMinorPerPoint: cfg.redeemValueMinorPerPoint },
            pendingRedemption: pending ? { points: Math.abs(Math.trunc(num(pending.points))), valueMinor: num(pending.valueMinor), orderCode: pending.orderCode ?? null } : null,
        };
    }

    /** Next expiry batch within 90 days, sized with the same oldest-first rule as the monthly pass. */
    private async expiringSoon(accountId: number, balance: number, now: Date): Promise<{ points: number; at: string } | null> {
        if (balance <= 0) return null;
        const horizon = new Date(now.getTime() + 90 * 86_400_000);
        const [next] = await this.db.query(
            `SELECT MIN(expiresAt) AS at FROM ${T.loyaltyTx} WHERE loyaltyAccountId = ? AND points > 0 AND expiresAt IS NOT NULL AND expiresAt > ? AND expiresAt <= ?`,
            [accountId, toSqlDateTime(now), toSqlDateTime(horizon)],
        );
        const at = toIso(next?.at);
        if (!at) return null;
        const sums = await this.expirySums(accountId, new Date(at));
        const points = expirablePoints({ balancePoints: balance, expiredEarnPoints: sums.expiredEarn, consumedPoints: sums.consumed, releasedRedeemPoints: sums.releasedRedeem });
        return points > 0 ? { points, at } : null;
    }

    async transactions(channelId: number, customerId: number, page = 1, pageSize = 50): Promise<LoyaltyPaged<LoyaltyTxRow>> {
        return this.listTransactions({ channelId: Number(channelId), customerId: Number(customerId), page, pageSize });
    }

    async listTransactions(filters: LoyaltyTxFilters = {}): Promise<LoyaltyPaged<LoyaltyTxRow>> {
        const { page, pageSize, offset } = clampPage(filters.page, filters.pageSize);
        const where: string[] = [];
        const params: any[] = [];
        if (filters.channelId) { where.push('channelId = ?'); params.push(Number(filters.channelId)); }
        if (filters.customerId) { where.push('customerId = ?'); params.push(Number(filters.customerId)); }
        if (filters.orderId) { where.push('orderId = ?'); params.push(Number(filters.orderId)); }
        if (filters.kind && (LOYALTY_TX_KINDS as readonly string[]).includes(filters.kind)) { where.push('kind = ?'); params.push(filters.kind); }
        if (filters.status) { where.push('status = ?'); params.push(String(filters.status)); }
        const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.loyaltyTx}${w}`, params);
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.loyaltyTx}${w} ORDER BY id DESC LIMIT ${pageSize} OFFSET ${offset}`, params,
        );
        return { items: (rows || []).map(mapLoyaltyTxRow), total: num(cnt?.n ?? cnt?.N), page, pageSize };
    }

    /**
     * Manual credit/debit by an admin (premium). Positive adjustments count
     * towards lifetime points (and so tiers) and expire like earnings;
     * negative ones may not exceed the balance.
     */
    async adjust(channelId: number, customerId: number, points: number, note: string | null, actor: string | null): Promise<{ account: LoyaltyAccountRow; tx: LoyaltyTxRow }> {
        this.requirePremium();
        const chId = Number(channelId);
        const delta = Math.trunc(Number(points));
        if (!Number.isFinite(delta) || delta === 0) throw new LoyaltyError(400, 'invalid_points', 'points must be a non-zero whole number');
        const cfg = await this.getConfig(chId);
        const account = await this.getOrCreate(chId, Number(customerId), cfg);
        if (delta < 0 && -delta > account.balancePoints) {
            throw new LoyaltyError(400, 'insufficient_points', `Only ${account.balancePoints} points are available`, { balancePoints: account.balancePoints });
        }
        if (delta < 0) {
            if (!(await this.debitIfAvailable(account.id, -delta))) {
                throw new LoyaltyError(400, 'insufficient_points', `Only ${account.balancePoints} points are available`, { balancePoints: account.balancePoints });
            }
        } else {
            await this.applyDelta(account.id, delta, delta);
        }
        const txId = await this.insertTx({
            loyaltyAccountId: account.id, channelId: chId, customerId: account.customerId, kind: 'adjust', points: delta,
            note: note ? String(note).slice(0, 500) : null, expiresAt: delta > 0 ? expiresAtFor(new Date(), cfg.expiryMonths) : null, actorName: actor || 'admin',
        });
        await this.recomputeTier(chId, account.id, cfg);
        await this.audit(chId, 'loyalty.adjusted', { customerId: account.customerId, points: delta, note }, actor);
        const [txRow] = await this.db.query(`SELECT * FROM ${T.loyaltyTx} WHERE id = ?`, [txId]);
        const after = (await this.findAccount(chId, account.customerId)) || account;
        return { account: { ...after, balanceValueMinor: redeemValueMinor(Math.max(0, after.balancePoints), cfg.redeemValueMinorPerPoint) }, tx: mapLoyaltyTxRow(txRow) };
    }

    async listAccounts(filters: LoyaltyAccountFilters = {}): Promise<LoyaltyPaged<LoyaltyAccountRow>> {
        const { page, pageSize, offset } = clampPage(filters.page, filters.pageSize);
        const where: string[] = [];
        const params: any[] = [];
        if (filters.channelId) { where.push('a.channelId = ?'); params.push(Number(filters.channelId)); }
        if (filters.tier) { where.push('a.tier = ?'); params.push(String(filters.tier).slice(0, 64)); }
        const search = (filters.search || '').trim().toLowerCase();
        if (search) {
            where.push(`(LOWER(c.\`emailAddress\`) LIKE ? OR LOWER(c.\`firstName\`) LIKE ? OR LOWER(c.\`lastName\`) LIKE ? OR LOWER(CONCAT(c.\`firstName\`, ' ', c.\`lastName\`)) LIKE ?)`);
            const like = `%${search}%`;
            params.push(like, like, like, like);
        }
        const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const from = `FROM ${T.loyaltyAccount} a LEFT JOIN customer c ON c.id = a.customerId${w}`;
        const [cnt] = await this.db.query(`SELECT COUNT(*) AS n ${from}`, params);
        const rows: any[] = await this.db.query(
            `SELECT a.*, c.\`firstName\`, c.\`lastName\`, c.\`emailAddress\` ${from} ORDER BY a.lifetimePoints DESC, a.id ASC LIMIT ${pageSize} OFFSET ${offset}`, params,
        );
        const valueByChannel = new Map<number, number>();
        const items: LoyaltyAccountRow[] = [];
        for (const r of rows || []) {
            const chId = num(r.channelId);
            if (!valueByChannel.has(chId)) valueByChannel.set(chId, (await this.getConfig(chId)).redeemValueMinorPerPoint);
            items.push(mapLoyaltyAccountRow(r, valueByChannel.get(chId)));
        }
        return { items, total: num(cnt?.n ?? cnt?.N), page, pageSize };
    }

    async topCustomers(channelId: number, limit = 10): Promise<LoyaltyAccountRow[]> {
        const r = await this.listAccounts({ channelId: Number(channelId), page: 1, pageSize: Math.min(100, Math.max(1, Math.trunc(num(limit, 10)))) });
        return r.items;
    }

    async stats(channelId: number, now: Date = new Date()): Promise<LoyaltyStats> {
        const chId = Number(channelId);
        const cfg = await this.getConfig(chId);
        const since = toSqlDateTime(new Date(now.getTime() - 30 * 86_400_000));
        const [acc] = await this.db.query(
            `SELECT COUNT(*) AS members, COALESCE(SUM(CASE WHEN balancePoints > 0 THEN balancePoints ELSE 0 END), 0) AS outstanding
             FROM ${T.loyaltyAccount} WHERE channelId = ?`, [chId],
        );
        const [tx] = await this.db.query(
            `SELECT
                COALESCE(SUM(CASE WHEN kind IN ('earn','bonus') AND createdAt >= ? THEN points ELSE 0 END), 0) AS earned,
                COALESCE(SUM(CASE WHEN kind = 'redeem' AND status = 'final' AND createdAt >= ? THEN -points ELSE 0 END), 0) AS redeemed,
                COALESCE(SUM(CASE WHEN kind = 'redeem' AND status = 'final' AND createdAt >= ? THEN valueMinor ELSE 0 END), 0) AS redeemedValue,
                COALESCE(SUM(CASE WHEN kind = 'expire' AND createdAt >= ? THEN -points ELSE 0 END), 0) AS expired,
                COALESCE(SUM(CASE WHEN kind = 'redeem' AND status = 'pending' THEN -points ELSE 0 END), 0) AS pendingRedeem
             FROM ${T.loyaltyTx} WHERE channelId = ?`, [since, since, since, since, chId],
        );
        const tierRows: any[] = await this.db.query(
            `SELECT tier, COUNT(*) AS n FROM ${T.loyaltyAccount} WHERE channelId = ? GROUP BY tier`, [chId],
        );
        const counts = new Map<string, number>();
        for (const r of tierRows || []) counts.set(String(r.tier ?? ''), num(r.n ?? r.N));
        const tiers = cfg.tiers.map(t => ({ name: t.name, members: counts.get(t.name) || 0 }));
        const untiered = counts.get('') || 0;
        if (untiered) tiers.push({ name: '(none)', members: untiered });
        const outstanding = num(acc?.outstanding);
        return {
            channelId: chId, currencyCode: await this.channelCurrency(chId), premium: hasPremium(), enabled: cfg.enabled,
            members: num(acc?.members), pointsOutstanding: outstanding,
            valueOutstandingMinor: redeemValueMinor(outstanding, cfg.redeemValueMinorPerPoint),
            pendingRedeemPoints: num(tx?.pendingRedeem),
            earnedLast30d: num(tx?.earned), redeemedLast30d: num(tx?.redeemed), redeemedValueLast30dMinor: num(tx?.redeemedValue),
            expiredLast30d: num(tx?.expired), tiers,
        };
    }

    /** CSV of accounts or transactions (premium `exports`). */
    async exportCsv(kind: LoyaltyExportKind, filters: { channelId?: number; customerId?: number } = {}): Promise<string> {
        if (!hasPremium()) {
            noteLocked('exports');
            throw new LoyaltyError(402, 'licence_required', 'CSV exports need a licence', { feature: 'exports' });
        }
        if (kind === 'transactions') {
            const { items } = await this.listTransactions({ channelId: filters.channelId, customerId: filters.customerId, page: 1, pageSize: 500 });
            const all: LoyaltyTxRow[] = [...items];
            for (let page = 2; all.length < 50_000; page++) {
                const more = await this.listTransactions({ channelId: filters.channelId, customerId: filters.customerId, page, pageSize: 500 });
                all.push(...more.items);
                if (more.items.length < 500) break;
            }
            const head = ['id', 'channelId', 'customerId', 'kind', 'points', 'status', 'orderCode', 'valueMinor', 'note', 'expiresAt', 'actorName', 'createdAt'];
            return [head.join(','), ...all.map(t => head.map(h => csvEscape((t as any)[h])).join(','))].join('\n') + '\n';
        }
        const all: LoyaltyAccountRow[] = [];
        for (let page = 1; all.length < 50_000; page++) {
            const r = await this.listAccounts({ channelId: filters.channelId, page, pageSize: 500 });
            all.push(...r.items);
            if (r.items.length < 500) break;
        }
        const head = ['id', 'channelId', 'customerId', 'customerName', 'customerEmail', 'balancePoints', 'balanceValueMinor', 'lifetimePoints', 'tier', 'createdAt', 'updatedAt'];
        return [head.join(','), ...all.map(a => head.map(h => csvEscape((a as any)[h])).join(','))].join('\n') + '\n';
    }

    // ── Earning ─────────────────────────────────────────────────────
    /**
     * Award points for a settled order (idempotent per order). Called from
     * both the `PaymentSettled` transition and `OrderPlacedEvent`.
     */
    async earnForOrder(ctx: RequestContext, order: Order): Promise<EarnResult> {
        const channelId = Number(ctx.channelId);
        const orderId = Number(order.id);
        if (!hasPremium()) {
            const cfg = await this.getConfig(channelId).catch(() => null);
            if (cfg?.enabled) noteLocked('loyalty');
            return { earned: false, points: 0, reason: 'licence_required' };
        }
        const cfg = await this.getConfig(channelId);
        if (!cfg.enabled) return { earned: false, points: 0, reason: 'disabled' };
        if (this.inFlight.has(orderId)) return { earned: false, points: 0, reason: 'in_flight' };
        this.inFlight.add(orderId);
        try {
            if (await this.hasTx(orderId, 'earn')) return { earned: false, points: 0, reason: 'already_earned' };
            let o: Order = order;
            if (!o.customer || !o.payments) {
                o = (await this.orderService.findOne(ctx, orderId, ['customer', 'payments'])) || order;
            }
            if ((o as any).type === 'Seller') return { earned: false, points: 0, reason: 'seller_order' };
            const customerId = Number(o.customer?.id);
            if (!Number.isInteger(customerId) || customerId <= 0) return { earned: false, points: 0, reason: 'no_customer' };
            if (!cfg.earnOnAccountOrders && this.isOnAccount(o)) return { earned: false, points: 0, reason: 'on_account' };
            const account = await this.getOrCreate(channelId, customerId, cfg);
            const multiplier = tierMultiplier(account.lifetimePoints, cfg.tiers);
            const points = earnPoints(num(o.totalWithTax), cfg.earnPointsPer100Minor, multiplier);
            if (points <= 0) return { earned: false, points: 0, reason: 'zero' };
            const now = new Date();
            await this.insertTx({
                loyaltyAccountId: account.id, channelId, customerId, kind: 'earn', points, orderId, orderCode: o.code,
                valueMinor: num(o.totalWithTax), status: 'final',
                note: `Order ${o.code}` + (multiplier !== 1 ? ` (${account.tier || 'tier'} ×${multiplier})` : ''),
                expiresAt: expiresAtFor(now, cfg.expiryMonths), actorName: 'system',
            });
            await this.applyDelta(account.id, points, points);
            await this.recomputeTier(channelId, account.id, cfg);
            Logger.verbose(`Loyalty: ${points} points earned on order ${o.code} (customer ${customerId})`, loggerCtx);
            return { earned: true, points };
        } finally {
            this.inFlight.delete(orderId);
        }
    }

    private isOnAccount(order: Order): boolean {
        const payments = order.payments || [];
        return payments.some(p => p.method === 'business-credit' && !['Declined', 'Cancelled', 'Error'].includes(String(p.state)));
    }

    /**
     * Order cancelled: reverse its earn (clamped so the balance stays ≥ 0 —
     * the note records any shortfall) and give back every redemption on it,
     * pending or final. The surcharge is left alone: the order is dead.
     */
    async reverseForOrder(ctx: RequestContext, order: Order): Promise<{ reversed: number; released: number }> {
        const orderId = Number(order.id);
        const channelId = Number(ctx.channelId);
        let reversed = 0;
        let released = 0;
        const [earn] = await this.db.query(`SELECT * FROM ${T.loyaltyTx} WHERE orderId = ? AND kind = 'earn' ORDER BY id ASC LIMIT 1`, [orderId]);
        if (earn && !(await this.hasTx(orderId, 'reversal'))) {
            const e = mapLoyaltyTxRow(earn);
            const account = await this.loadAccountById(e.loyaltyAccountId);
            if (account) {
                const points = Math.min(e.points, Math.max(0, account.balancePoints));
                const shortfall = e.points - points;
                await this.insertTx({
                    loyaltyAccountId: account.id, channelId: e.channelId, customerId: e.customerId, kind: 'reversal', points: -points, orderId, orderCode: e.orderCode,
                    valueMinor: e.valueMinor, note: `Order ${e.orderCode || orderId} cancelled` + (shortfall > 0 ? ` (${shortfall} points already spent, not recovered)` : ''),
                    actorName: 'system',
                });
                await this.applyDelta(account.id, -points, -e.points);
                await this.recomputeTier(channelId || e.channelId, account.id);
                reversed = points;
            }
        }
        const redeems: any[] = await this.db.query(
            `SELECT * FROM ${T.loyaltyTx} WHERE orderId = ? AND kind = 'redeem' AND status IN ('pending','final') ORDER BY id ASC`, [orderId],
        );
        for (const r of redeems || []) {
            released += await this.releaseRedemption(mapLoyaltyTxRow(r), `Order ${r.orderCode || orderId} cancelled`);
        }
        return { reversed, released };
    }

    // ── Redeeming ───────────────────────────────────────────────────
    /**
     * Redeem points against the customer's active order: a negative surcharge
     * (`sku LOYALTY-POINTS`, `listPrice = -value`, tax-inclusive, no tax
     * lines) plus a `pending` redeem row. An earlier pending redemption on the
     * same order is replaced.
     */
    async redeem(ctx: RequestContext, customerId: number, points: number): Promise<RedeemResult> {
        this.requirePremium();
        const channelId = Number(ctx.channelId);
        const cfg = await this.getConfig(channelId);
        if (!cfg.enabled) throw new LoyaltyError(409, 'loyalty_disabled', 'The loyalty programme is not enabled', { enabled: false });
        const wanted = Number(points);
        if (!Number.isInteger(wanted) || wanted <= 0) throw new LoyaltyError(400, 'invalid_points', 'points must be a positive whole number');
        let order = await this.activeOrderService.getActiveOrder(ctx, undefined);
        if (!order) throw new LoyaltyError(404, 'no_active_order', 'There is no active order to redeem against');
        if (order.customer && Number(order.customer.id) !== Number(customerId)) throw new LoyaltyError(403, 'not_your_order', 'The active order belongs to another customer');
        if (!EDITABLE_ORDER_STATES.has(String(order.state))) throw new LoyaltyError(409, 'order_not_editable', `Order ${order.code} can no longer be changed`);
        const account = await this.getOrCreate(channelId, Number(customerId), cfg);
        const orderId = Number(order.id);
        let balance = account.balancePoints;

        // Replace an earlier pending redemption on this order.
        const [existing] = await this.db.query(
            `SELECT * FROM ${T.loyaltyTx} WHERE loyaltyAccountId = ? AND orderId = ? AND kind = 'redeem' AND status = 'pending' ORDER BY id DESC LIMIT 1`,
            [account.id, orderId],
        );
        if (existing) {
            const prev = mapLoyaltyTxRow(existing);
            const afterRemoval = prev.surchargeId ? await this.removeSurchargeSafe(ctx, orderId, prev.surchargeId) : null;
            if (afterRemoval) order = afterRemoval;
            balance += await this.releaseRedemption(prev, 'Replaced by a new redemption');
        }
        // Any stray loyalty surcharge without a pending row (e.g. released by the sweep while the order lived on).
        for (const s of (order.surcharges || []).filter(s => s.sku === LOYALTY_SURCHARGE_SKU)) {
            const afterRemoval = await this.removeSurchargeSafe(ctx, orderId, s.id);
            if (afterRemoval) order = afterRemoval;
        }

        const check = validateRedeem({
            points: wanted, balancePoints: balance, minRedeemPoints: cfg.minRedeemPoints, maxRedeemPercent: cfg.maxRedeemPercent,
            valueMinorPerPoint: cfg.redeemValueMinorPerPoint, subTotalWithTax: num(order.subTotalWithTax),
        });
        if (!check.ok) throw new LoyaltyError(400, check.reason, check.message, { maxPoints: check.maxPoints, balancePoints: balance });

        // Debit first, conditionally (compare-and-set on the live balance), so
        // two simultaneous redemptions cannot both pass the JS check and take
        // the account negative; the surcharge is only added once the points are held.
        if (!(await this.debitIfAvailable(account.id, wanted))) {
            const [live] = await this.db.query(`SELECT balancePoints FROM ${T.loyaltyAccount} WHERE id = ?`, [account.id]);
            const balancePoints = num(live?.balancePoints);
            throw new LoyaltyError(400, 'insufficient_points', `Only ${balancePoints} points are available`, { balancePoints });
        }
        let updated;
        try {
            updated = await this.orderService.addSurchargeToOrder(ctx, order.id, {
                description: `${cfg.programmeName}: ${wanted} points`,
                sku: LOYALTY_SURCHARGE_SKU,
                listPrice: -check.valueMinor,
                listPriceIncludesTax: true,
                taxLines: [],
            });
        } catch (e) {
            await this.applyDelta(account.id, wanted, 0).catch(() => undefined);
            throw e;
        }
        const surcharge = (updated.surcharges || [])
            .filter(s => s.sku === LOYALTY_SURCHARGE_SKU)
            .sort((a, b) => Number(b.id) - Number(a.id))[0];
        await this.insertTx({
            loyaltyAccountId: account.id, channelId, customerId: account.customerId, kind: 'redeem', points: -wanted, orderId, orderCode: updated.code,
            surchargeId: surcharge ? Number(surcharge.id) : null, valueMinor: check.valueMinor, status: 'pending',
            note: `Order ${updated.code}`, actorName: 'customer',
        });
        Logger.verbose(`Loyalty: ${wanted} points (${check.valueMinor} minor) redeemed on order ${updated.code}`, loggerCtx);
        return { ok: true, pointsRedeemed: wanted, valueMinor: check.valueMinor, order: { code: updated.code, totalWithTax: num(updated.totalWithTax) } };
    }

    /** Give back the pending redemption on the active order (surcharge removed, `release` row written). */
    async unredeem(ctx: RequestContext, customerId: number): Promise<UnredeemResult> {
        const channelId = Number(ctx.channelId);
        let order = await this.activeOrderService.getActiveOrder(ctx, undefined);
        if (!order) throw new LoyaltyError(404, 'no_active_order', 'There is no active order');
        if (order.customer && Number(order.customer.id) !== Number(customerId)) throw new LoyaltyError(403, 'not_your_order', 'The active order belongs to another customer');
        const account = await this.findAccount(channelId, Number(customerId));
        const orderId = Number(order.id);
        let released = 0;
        if (account) {
            const rows: any[] = await this.db.query(
                `SELECT * FROM ${T.loyaltyTx} WHERE loyaltyAccountId = ? AND orderId = ? AND kind = 'redeem' AND status = 'pending' ORDER BY id ASC`,
                [account.id, orderId],
            );
            for (const r of rows || []) {
                const tx = mapLoyaltyTxRow(r);
                if (tx.surchargeId) {
                    const afterRemoval = await this.removeSurchargeSafe(ctx, orderId, tx.surchargeId);
                    if (afterRemoval) order = afterRemoval;
                }
                released += await this.releaseRedemption(tx, 'Removed at checkout');
            }
        }
        if (EDITABLE_ORDER_STATES.has(String(order.state))) {
            for (const s of (order.surcharges || []).filter(s => s.sku === LOYALTY_SURCHARGE_SKU)) {
                const afterRemoval = await this.removeSurchargeSafe(ctx, orderId, s.id);
                if (afterRemoval) order = afterRemoval;
            }
        }
        return { ok: true, pointsReleased: released, order: { code: order.code, totalWithTax: num(order.totalWithTax) } };
    }

    /** `pending` redeem rows for a placed order become `final`. Returns how many. */
    async finaliseRedemption(orderId: number): Promise<number> {
        const res = await this.db.query(
            `UPDATE ${T.loyaltyTx} SET status = 'final' WHERE orderId = ? AND kind = 'redeem' AND status = 'pending'`,
            [Number(orderId)], { needAffected: true },
        );
        return num(res?.affectedRows ?? res?.rowCount, 0);
    }

    /** Write the `release` row for a redeem, restore the balance, mark the redeem `released`. Returns the points given back. */
    private async releaseRedemption(redeem: LoyaltyTxRow, note: string): Promise<number> {
        const points = Math.abs(redeem.points);
        const res = await this.db.query(
            `UPDATE ${T.loyaltyTx} SET status = 'released' WHERE id = ? AND status IN ('pending','final')`, [redeem.id], { needAffected: true },
        );
        if (num(res?.affectedRows ?? res?.rowCount, 1) === 0) return 0; // someone else released it first
        await this.insertTx({
            loyaltyAccountId: redeem.loyaltyAccountId, channelId: redeem.channelId, customerId: redeem.customerId, kind: 'release', points,
            orderId: redeem.orderId, orderCode: redeem.orderCode, surchargeId: redeem.surchargeId, valueMinor: redeem.valueMinor,
            note, actorName: 'system',
        });
        await this.applyDelta(redeem.loyaltyAccountId, points, 0);
        return points;
    }

    /** Remove a surcharge, tolerating one that is already gone; returns the recalculated order or null. */
    private async removeSurchargeSafe(ctx: RequestContext, orderId: ID, surchargeId: ID): Promise<Order | null> {
        try {
            return await this.orderService.removeSurchargeFromOrder(ctx, orderId, surchargeId);
        } catch (e: any) {
            Logger.warn(`Could not remove loyalty surcharge ${surchargeId} from order ${orderId}: ${e?.message || e}`, loggerCtx);
            return null;
        }
    }

    // ── Cron work ───────────────────────────────────────────────────
    /**
     * Daily: pending redemptions older than `PENDING_REDEEM_MAX_DAYS` whose
     * order was never placed are given back (surcharge removed while the
     * order still exists and is editable). Rows whose order turns out to be
     * placed are finalised; cancelled/missing orders are released.
     */
    async sweepPendingRedemptions(now: Date = new Date(), olderThanDays = PENDING_REDEEM_MAX_DAYS): Promise<LoyaltySweepReport> {
        const report: LoyaltySweepReport = { scanned: 0, released: 0, surchargesRemoved: 0, finalised: 0, errors: 0 };
        const cutoff = toSqlDateTime(new Date(now.getTime() - olderThanDays * 86_400_000));
        const rows: any[] = await this.db.query(
            `SELECT * FROM ${T.loyaltyTx} WHERE kind = 'redeem' AND status = 'pending' AND createdAt <= ? ORDER BY id ASC LIMIT 1000`, [cutoff],
        );
        const ctxCache = new Map<number, RequestContext>();
        for (const r of rows || []) {
            const tx = mapLoyaltyTxRow(r);
            report.scanned++;
            try {
                let ctx = ctxCache.get(tx.channelId);
                if (!ctx) { ctx = await this.ctxForChannel(tx.channelId); ctxCache.set(tx.channelId, ctx); }
                const order = tx.orderId ? await this.orderService.findOne(ctx, tx.orderId, ['surcharges']) : undefined;
                if (order && order.state !== 'Cancelled' && (order.orderPlacedAt || !EDITABLE_ORDER_STATES.has(String(order.state)))) {
                    report.finalised += await this.finaliseRedemption(tx.orderId!);
                    continue;
                }
                if (order && tx.surchargeId && (order.surcharges || []).some(s => Number(s.id) === tx.surchargeId)) {
                    if (await this.removeSurchargeSafe(ctx, order.id, tx.surchargeId)) report.surchargesRemoved++;
                }
                if (await this.releaseRedemption(tx, order ? 'Stale redemption released' : 'Order no longer exists')) report.released++;
            } catch (e: any) {
                report.errors++;
                Logger.error(`loyalty sweep failed for redeem tx ${tx.id}: ${e?.message || e}`, loggerCtx);
            }
        }
        if (report.scanned) Logger.info(`Loyalty sweep: ${report.scanned} stale redemption(s), ${report.released} released, ${report.finalised} finalised, ${report.errors} error(s)`, loggerCtx);
        return report;
    }

    /**
     * Monthly: for every account with a balance, expire what is left of the
     * earnings whose `expiresAt` has passed (see `expirablePoints` for the
     * oldest-first rule) as one `expire` row. The sums come from one
     * aggregate query per batch of 500 accounts — only accounts with
     * something to expire are returned — instead of one query per account.
     */
    async expirePoints(now: Date = new Date()): Promise<LoyaltyExpiryReport> {
        const report: LoyaltyExpiryReport = { premium: hasPremium(), accounts: 0, expired: 0, pointsExpired: 0, errors: 0 };
        if (!report.premium) {
            noteLocked('loyalty');
            return report;
        }
        const [checked] = await this.db.query(`SELECT COUNT(*) AS n FROM ${T.loyaltyAccount} WHERE balancePoints > 0`);
        report.accounts = num(checked?.n);
        const asOf = toSqlDateTime(now);
        let lastId = 0;
        for (;;) {
            const rows: any[] = await this.expiryCandidates(asOf, lastId, 500);
            if (!rows.length) break;
            for (const r of rows) {
                const accountId = num(r.accountId);
                lastId = Math.max(lastId, accountId);
                try {
                    const points = expirablePoints({
                        balancePoints: num(r.balancePoints), expiredEarnPoints: num(r.expiredEarn),
                        consumedPoints: num(r.consumed), releasedRedeemPoints: num(r.releasedRedeem),
                    });
                    if (points <= 0) continue;
                    await this.insertTx({
                        loyaltyAccountId: accountId, channelId: num(r.channelId), customerId: num(r.customerId), kind: 'expire', points: -points,
                        note: `Points expired ${now.toISOString().slice(0, 10)}`, actorName: 'system',
                    });
                    await this.applyDelta(accountId, -points, 0);
                    report.expired++;
                    report.pointsExpired += points;
                } catch (e: any) {
                    report.errors++;
                    Logger.error(`loyalty expiry failed for account ${accountId}: ${e?.message || e}`, loggerCtx);
                }
            }
            if (rows.length < 500) break;
        }
        Logger.info(`Loyalty expiry: ${report.accounts} account(s) checked, ${report.pointsExpired} point(s) expired on ${report.expired}, ${report.errors} error(s)`, loggerCtx);
        return report;
    }

    /**
     * Accounts (id > `afterId`, ascending, at most `limit`) holding a balance
     * whose expired credits exceed their real consumption — i.e. the ones
     * `expirablePoints` will be positive for. `consumed` is every negative
     * row; `releasedRedeem` the redeem rows later released, which the caller
     * subtracts (a released redeem was given back by its `release` row).
     */
    private async expiryCandidates(asOf: string, afterId: number, limit: number): Promise<any[]> {
        const expiredEarn = `SUM(CASE WHEN t.points > 0 AND t.expiresAt IS NOT NULL AND t.expiresAt <= ? THEN t.points ELSE 0 END)`;
        const consumed = `SUM(CASE WHEN t.points < 0 THEN -t.points ELSE 0 END)`;
        const releasedRedeem = `SUM(CASE WHEN t.points < 0 AND t.kind = 'redeem' AND t.status = 'released' THEN -t.points ELSE 0 END)`;
        const rows: any[] = await this.db.query(
            `SELECT a.id AS accountId, a.channelId, a.customerId, a.balancePoints,
                    COALESCE(${expiredEarn}, 0) AS expiredEarn,
                    COALESCE(${consumed}, 0) AS consumed,
                    COALESCE(${releasedRedeem}, 0) AS releasedRedeem
             FROM ${T.loyaltyAccount} a
             JOIN ${T.loyaltyTx} t ON t.loyaltyAccountId = a.id
             WHERE a.balancePoints > 0 AND a.id > ?
             GROUP BY a.id, a.channelId, a.customerId, a.balancePoints
             HAVING ${expiredEarn} > ${consumed} - ${releasedRedeem}
             ORDER BY a.id ASC
             LIMIT ${Math.max(1, Math.trunc(limit))}`,
            [asOf, afterId, asOf],
        );
        return rows ?? [];
    }

    /** Sums behind the expiry formula for one account (the storefront's "expiring soon" hint): expired credits up to `asOf`, every deduction, and the redeems later released. */
    private async expirySums(accountId: number, asOf: Date): Promise<{ expiredEarn: number; consumed: number; releasedRedeem: number }> {
        const [s] = await this.db.query(
            `SELECT
                COALESCE(SUM(CASE WHEN points > 0 AND expiresAt IS NOT NULL AND expiresAt <= ? THEN points ELSE 0 END), 0) AS expiredEarn,
                COALESCE(SUM(CASE WHEN points < 0 THEN -points ELSE 0 END), 0) AS consumed,
                COALESCE(SUM(CASE WHEN points < 0 AND kind = 'redeem' AND status = 'released' THEN -points ELSE 0 END), 0) AS releasedRedeem
             FROM ${T.loyaltyTx} WHERE loyaltyAccountId = ?`, [toSqlDateTime(asOf), accountId],
        );
        return { expiredEarn: num(s?.expiredEarn), consumed: num(s?.consumed), releasedRedeem: num(s?.releasedRedeem) };
    }

    /** An admin-API RequestContext bound to the channel (the crons have no request). */
    private async ctxForChannel(channelId: number): Promise<RequestContext> {
        const [ch] = await this.db.query(`SELECT token FROM channel WHERE id = ?`, [channelId]);
        return this.requestContextService.create({ apiType: 'admin', channelOrToken: ch?.token ? String(ch.token) : undefined });
    }

    // ── Preview ─────────────────────────────────────────────────────
    /** Points an amount would earn (product pages); the customer's tier when known, else the base tier. */
    async preview(channelId: number, amountMinor: number, customerId?: number | null): Promise<{ enabled: boolean; points: number; programmeName: string; multiplier: number; tier: string | null }> {
        const { active, cfg } = await this.isActive(Number(channelId));
        if (!active) return { enabled: false, points: 0, programmeName: cfg.programmeName, multiplier: 1, tier: null };
        let lifetime = 0;
        if (customerId) {
            const account = await this.findAccount(Number(channelId), Number(customerId));
            if (account) lifetime = account.lifetimePoints;
        }
        const tier = resolveTier(lifetime, cfg.tiers);
        const multiplier = tier?.multiplier ?? 1;
        return { enabled: true, points: earnPoints(num(amountMinor), cfg.earnPointsPer100Minor, multiplier), programmeName: cfg.programmeName, multiplier, tier: tier?.name ?? null };
    }

    /** Most points the customer could redeem on the given subtotal (for storefront sliders). */
    async maxRedeemable(channelId: number, customerId: number, subTotalWithTax: number): Promise<number> {
        const { active, cfg } = await this.isActive(Number(channelId));
        if (!active) return 0;
        const account = await this.findAccount(Number(channelId), Number(customerId));
        return maxRedeemablePoints({
            balancePoints: account?.balancePoints || 0, minRedeemPoints: cfg.minRedeemPoints, maxRedeemPercent: cfg.maxRedeemPercent,
            valueMinorPerPoint: cfg.redeemValueMinorPerPoint, subTotalWithTax: num(subTotalWithTax),
        });
    }

    // ── Invoices (0.5.0, premium `loyalty`) ─────────────────────────
    /**
     * Points for an admin-raised invoice (no order) once it is paid in full.
     * Order invoices earn through the order events instead, so this never
     * double-counts. Once per invoice (the earn row carries `invoiceId`);
     * the basis is the invoice amount less any points redeemed against it,
     * so points never earn points.
     */
    async earnForInvoice(invoiceId: number): Promise<EarnResult> {
        if (!hasPremium()) return { earned: false, points: 0, reason: 'licence_required' };
        const [inv] = await this.db.query(
            `SELECT id, channelId, customerId, orderId, invoiceNumber, amountMinor, status FROM ${T.invoice} WHERE id = ?`, [Number(invoiceId)],
        );
        if (!inv) return { earned: false, points: 0, reason: 'invoice_not_found' };
        if (inv.orderId !== null && inv.orderId !== undefined) return { earned: false, points: 0, reason: 'order_invoice' };
        if (String(inv.status) !== 'paid') return { earned: false, points: 0, reason: 'not_paid' };
        const channelId = num(inv.channelId);
        const cfg = await this.getConfig(channelId);
        if (!cfg.enabled) return { earned: false, points: 0, reason: 'disabled' };
        const key = -Math.abs(num(inv.id)); // in-flight set shared with orders: negative ids for invoices
        if (this.inFlight.has(key)) return { earned: false, points: 0, reason: 'in_flight' };
        this.inFlight.add(key);
        try {
            const [already] = await this.db.query(`SELECT id FROM ${T.loyaltyTx} WHERE invoiceId = ? AND kind = 'earn' LIMIT 1`, [num(inv.id)]);
            if (already) return { earned: false, points: 0, reason: 'already_earned' };
            const [redeemed] = await this.db.query(
                `SELECT COALESCE(SUM(valueMinor), 0) AS v FROM ${T.loyaltyTx} WHERE invoiceId = ? AND kind = 'redeem' AND status = 'final'`, [num(inv.id)],
            );
            const basis = Math.max(0, num(inv.amountMinor) - num(redeemed?.v));
            const customerId = num(inv.customerId);
            const account = await this.getOrCreate(channelId, customerId, cfg);
            const multiplier = tierMultiplier(account.lifetimePoints, cfg.tiers);
            const points = earnPoints(basis, cfg.earnPointsPer100Minor, multiplier);
            if (points <= 0) return { earned: false, points: 0, reason: 'zero' };
            await this.insertTx({
                loyaltyAccountId: account.id, channelId, customerId, kind: 'earn', points, invoiceId: num(inv.id), valueMinor: basis, status: 'final',
                note: `Invoice ${inv.invoiceNumber}` + (multiplier !== 1 ? ` (${account.tier || 'tier'} ×${multiplier})` : ''),
                expiresAt: expiresAtFor(new Date(), cfg.expiryMonths), actorName: 'system',
            });
            await this.applyDelta(account.id, points, points);
            await this.recomputeTier(channelId, account.id, cfg);
            Logger.verbose(`Loyalty: ${points} points earned on invoice ${inv.invoiceNumber} (customer ${customerId})`, loggerCtx);
            return { earned: true, points };
        } finally {
            this.inFlight.delete(key);
        }
    }

    /** Open balance of an invoice IF it belongs to this account and channel (null otherwise). */
    async invoiceBalanceFor(invoiceId: number, accountId: number, channelId: number): Promise<number | null> {
        if (!Number.isInteger(invoiceId) || invoiceId <= 0) return null;
        const [r] = await this.db.query(
            `SELECT amountMinor, paidMinor, lateFeeMinor, status FROM ${T.invoice} WHERE id = ? AND accountId = ? AND channelId = ?`,
            [invoiceId, Number(accountId), Number(channelId)],
        );
        if (!r) return null;
        if (!['open', 'part_paid', 'overdue'].includes(String(r.status))) return 0;
        return Math.max(0, num(r.amountMinor) + num(r.lateFeeMinor) - num(r.paidMinor));
    }

    /** Most points this customer may spend on an invoice balance right now (0 when the programme is off). */
    async maxRedeemableOnInvoice(channelId: number, customerId: number, balanceMinor: number): Promise<number> {
        return this.maxRedeemable(channelId, customerId, balanceMinor);
    }

    /**
     * Spend points against an open credit invoice (WordPress Pro parity).
     * The points are debited first (compare-and-set on the live balance),
     * then booked as a `credit_note` settlement allocated to that invoice;
     * if the settlement cannot be recorded the points are given back. The
     * caller has already checked that the customer may use the account the
     * invoice belongs to (owner or buyer). The `maxRedeemPercent` cap
     * applies to the invoice balance.
     */
    async redeemOnInvoice(channelId: number, customerId: number, invoiceId: number, points: number, opts: { accountId: number; actor?: string }): Promise<InvoiceRedeemResult> {
        this.requirePremium();
        const chId = Number(channelId);
        const cfg = await this.getConfig(chId);
        if (!cfg.enabled) throw new LoyaltyError(409, 'loyalty_disabled', 'The loyalty programme is not enabled', { enabled: false });
        const wanted = Number(points);
        if (!Number.isInteger(wanted) || wanted <= 0) throw new LoyaltyError(400, 'invalid_points', 'points must be a positive whole number');
        let detail;
        try {
            detail = await this.settlements.getInvoice(Number(invoiceId));
        } catch {
            throw new LoyaltyError(404, 'invoice_not_found', 'Invoice not found');
        }
        const inv = detail.invoice;
        if (inv.accountId !== Number(opts.accountId) || inv.channelId !== chId) throw new LoyaltyError(404, 'invoice_not_found', 'Invoice not found');
        if (!['open', 'part_paid', 'overdue'].includes(inv.status) || inv.balanceMinor <= 0) {
            throw new LoyaltyError(409, 'invoice_not_open', `Invoice ${inv.invoiceNumber} has nothing to pay`);
        }
        const account = await this.getOrCreate(chId, Number(customerId), cfg);
        const check = validateRedeem({
            points: wanted, balancePoints: account.balancePoints, minRedeemPoints: cfg.minRedeemPoints, maxRedeemPercent: cfg.maxRedeemPercent,
            valueMinorPerPoint: cfg.redeemValueMinorPerPoint, subTotalWithTax: inv.balanceMinor,
        });
        if (!check.ok) throw new LoyaltyError(400, check.reason, check.message.replace(/of the order|on this order/g, m => (m === 'of the order' ? 'of the invoice balance' : 'on this invoice')), { maxPoints: check.maxPoints, balancePoints: account.balancePoints });
        const value = Math.min(check.valueMinor, inv.balanceMinor);
        if (!(await this.debitIfAvailable(account.id, wanted))) {
            const [live] = await this.db.query(`SELECT balancePoints FROM ${T.loyaltyAccount} WHERE id = ?`, [account.id]);
            throw new LoyaltyError(409, 'insufficient_points', 'Your points balance has changed — please try again', { balancePoints: num(live?.balancePoints) });
        }
        const actor = opts.actor || `customer:${customerId}`;
        let settlementId = 0;
        try {
            const r = await this.settlements.recordSettlement(inv.accountId, {
                method: 'credit_note', amountMinor: value, reference: cfg.programmeName.slice(0, 190),
                allocations: [{ invoiceId: inv.id, amountMinor: value }],
                note: `${wanted} ${cfg.programmeName} redeemed`,
            }, actor);
            settlementId = r.settlement.id;
        } catch (e: any) {
            await this.applyDelta(account.id, wanted, 0).catch(() => undefined);
            const code = e?.code ? String(e.code) : 'redeem_failed';
            throw new LoyaltyError(Number(e?.status) >= 400 && Number(e?.status) < 500 ? Number(e.status) : 409, code, e?.message || 'The points could not be applied to the invoice');
        }
        await this.insertTx({
            loyaltyAccountId: account.id, channelId: chId, customerId: account.customerId, kind: 'redeem', points: -wanted, invoiceId: inv.id,
            valueMinor: value, status: 'final', note: `Invoice ${inv.invoiceNumber}`, actorName: actor,
        });
        await this.audit(chId, 'loyalty.redeemed_on_invoice', { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, points: wanted, valueMinor: value, settlementId, customerId: account.customerId }, actor);
        Logger.verbose(`Loyalty: ${wanted} points (${value} minor) redeemed against invoice ${inv.invoiceNumber}`, loggerCtx);
        const after = await this.settlements.getInvoice(inv.id).catch(() => null);
        const [live] = await this.db.query(`SELECT balancePoints FROM ${T.loyaltyAccount} WHERE id = ?`, [account.id]);
        return {
            ok: true, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, pointsRedeemed: wanted, valueMinor: value, settlementId,
            balanceMinor: after?.invoice.balanceMinor ?? Math.max(0, inv.balanceMinor - value), balancePoints: num(live?.balancePoints),
        };
    }

    // ── Internals ───────────────────────────────────────────────────
    private async hasTx(orderId: number, kind: LoyaltyTxKind): Promise<boolean> {
        const [r] = await this.db.query(`SELECT id FROM ${T.loyaltyTx} WHERE orderId = ? AND kind = ? LIMIT 1`, [orderId, kind]);
        return !!r;
    }

    private async insertTx(t: TxInsert): Promise<number> {
        const res = await this.db.query(
            `INSERT INTO ${T.loyaltyTx} (loyaltyAccountId, channelId, customerId, kind, points, orderId, orderCode, invoiceId, surchargeId, valueMinor, status, note, expiresAt, actorName, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
            [
                t.loyaltyAccountId, t.channelId, t.customerId, t.kind, Math.trunc(t.points),
                t.orderId ?? null, t.orderCode ? String(t.orderCode).slice(0, 64) : null, t.invoiceId ?? null, t.surchargeId ?? null, t.valueMinor ?? null,
                t.status || 'final', t.note ? String(t.note).slice(0, 500) : null, t.expiresAt ? toSqlDateTime(t.expiresAt) : null,
                t.actorName ? String(t.actorName).slice(0, 191) : null,
            ],
            { needInsertId: true },
        );
        return num(res?.insertId);
    }

    /** Audit row in `business_credit_event` (loyalty rows carry no credit accountId). Never throws. */
    private async audit(channelId: number, type: string, payload: Record<string, unknown> | null, actor: string | null): Promise<void> {
        try {
            await writeEventRow(this.db, channelId, null, type, payload, actor);
        } catch (e: any) {
            Logger.error(`Could not write loyalty event ${type}: ${e?.message || e}`, loggerCtx);
        }
    }
}
