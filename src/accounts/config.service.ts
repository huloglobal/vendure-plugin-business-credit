// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { adapterFor } from '@huloglobal/vendure-licence-sdk';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { Logger, TransactionalConnection } from '@vendure/core';

import { ensureBusinessCreditSchema, T } from '../schema';
import { getPluginOptions } from '../runtime';
import { formatInvoiceNumber, parseReminderSchedule } from './credit-math';
import { writeEventRow } from './events';
import { BusinessCreditError, ChannelConfig, ChannelConfigPatch } from './types';

const loggerCtx = 'BusinessCredit';

function toIso(value: unknown): string {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function numOrNull(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function strOrNull(v: unknown, max: number): string | null {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
}

function intIn(v: unknown, min: number, max: number, fallback: number): number {
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/**
 * Per-channel settings (one `business_credit_config` row per channel,
 * created with defaults on first read) and the invoice-number sequence.
 *
 * @docsCategory Services
 * @category Services
 */
const CONFIG_CACHE_MS = 15_000;

@Injectable()
export class ConfigService implements OnModuleInit {
    constructor(private connection: TransactionalConnection) {}

    /** Short read cache: every order, reminder and shop page reads the channel config. */
    private readonly cache = new Map<number, { value: ChannelConfig; until: number }>();

    private get db() {
        return adapterFor(this.connection.rawConnection);
    }

    /** Drop the cached config (after a write, or in tests that edit the table directly). */
    invalidate(channelId?: number): void {
        if (channelId === undefined) this.cache.clear();
        else this.cache.delete(Number(channelId));
    }

    async onModuleInit() {
        try {
            await ensureBusinessCreditSchema(this.db);
        } catch (e: any) {
            Logger.error(`business-credit schema init failed: ${e.message}`, loggerCtx);
        }
    }

    // ── Read ────────────────────────────────────────────────────────────
    rowToConfig(row: any): ChannelConfig {
        return {
            id: Number(row.id),
            channelId: Number(row.channelId),
            currencyCode: String(row.currencyCode || 'GBP'),
            defaultTermsDays: Number(row.defaultTermsDays ?? 30),
            defaultLimitMinor: Number(row.defaultLimitMinor || 0),
            graceDays: Number(row.graceDays || 0),
            invoicePrefix: String(row.invoicePrefix ?? 'INV-'),
            invoiceSequence: Number(row.invoiceSequence ?? 1),
            statementDay: Number(row.statementDay ?? 1),
            statementEmails: !!Number(row.statementEmails || 0),
            reminderSchedule: parseReminderSchedule(row.reminderSchedule),
            autoSuspendAfterDays: numOrNull(row.autoSuspendAfterDays),
            lateFeePercentMonthly: numOrNull(row.lateFeePercentMonthly),
            lateFeeGraceDays: Number(row.lateFeeGraceDays || 0),
            requirePurchaseOrder: !!Number(row.requirePurchaseOrder || 0),
            allowStorefrontApplications: row.allowStorefrontApplications == null ? true : !!Number(row.allowStorefrontApplications),
            cardSettlements: row.cardSettlements == null ? true : !!Number(row.cardSettlements),
            remittanceText: row.remittanceText ?? null,
            businessName: row.businessName ?? null,
            notifyEmail: row.notifyEmail ?? null,
            replyTo: row.replyTo ?? null,
            storefrontBaseUrl: row.storefrontBaseUrl ?? null,
            emailFooter: row.emailFooter ?? null,
            autoApproveEnabled: !!Number(row.autoApproveEnabled || 0),
            autoApproveMaxLimitMinor: Math.max(0, Number(row.autoApproveMaxLimitMinor || 0)),
            autoApproveMinOrders: Number(row.autoApproveMinOrders ?? 1),
            autoApproveMinSpendMinor: Math.max(0, Number(row.autoApproveMinSpendMinor || 0)),
            autoApproveRequireCompanyNumber: row.autoApproveRequireCompanyNumber == null ? true : !!Number(row.autoApproveRequireCompanyNumber),
            reviewEveryMonths: Number(row.reviewEveryMonths ?? 12),
            invitationDays: Number(row.invitationDays ?? 14),
            allowCustomerPlanRequests: row.allowCustomerPlanRequests == null ? true : !!Number(row.allowCustomerPlanRequests),
            allowMemberManagement: row.allowMemberManagement == null ? true : !!Number(row.allowMemberManagement),
            zeroLimitNoLimit: !!Number(row.zeroLimitNoLimit || 0),
            createdAt: toIso(row.createdAt),
            updatedAt: toIso(row.updatedAt),
        };
    }

    /** The channel's config, creating the row with defaults on first read. */
    async getConfig(channelId: number): Promise<ChannelConfig> {
        const id = Number(channelId);
        if (!Number.isFinite(id) || id <= 0) throw new BusinessCreditError(400, 'bad_channel', 'channelId is required');
        const hit = this.cache.get(id);
        if (hit && hit.until > Date.now()) return hit.value;
        const rows = await this.db.query(`SELECT * FROM ${T.config} WHERE channelId = ?`, [id]);
        if (rows?.length) {
            const value = this.rowToConfig(rows[0]);
            this.cache.set(id, { value, until: Date.now() + CONFIG_CACHE_MS });
            return value;
        }
        const currency = await this.channelCurrency(id);
        try {
            await this.db.query(
                `INSERT INTO ${T.config} (channelId, currencyCode, createdAt, updatedAt) VALUES (?, ?, NOW(3), NOW(3))`,
                [id, currency],
            );
        } catch (e: any) {
            // Concurrent first read — the unique index wins; re-select below.
            Logger.debug(`config row for channel ${id} already created: ${e.message}`, loggerCtx);
        }
        const again = await this.db.query(`SELECT * FROM ${T.config} WHERE channelId = ?`, [id]);
        if (!again?.length) throw new BusinessCreditError(500, 'config_unavailable', `Could not create config for channel ${id}`);
        return this.rowToConfig(again[0]);
    }

    /** Every channel's config (creating missing rows), for the settings UI. */
    async listConfigs(): Promise<Array<ChannelConfig & { channelCode: string }>> {
        const channels: Array<{ id: number; code: string }> = await this.db.query(`SELECT id, code FROM channel ORDER BY id`).catch(() => []);
        const out: Array<ChannelConfig & { channelCode: string }> = [];
        for (const ch of channels ?? []) {
            const cfg = await this.getConfig(Number(ch.id));
            out.push({ ...cfg, channelCode: String(ch.code) });
        }
        return out;
    }

    private async channelCurrency(channelId: number): Promise<string> {
        try {
            const rows = await this.db.query(`SELECT \`defaultCurrencyCode\` FROM channel WHERE id = ?`, [channelId]);
            const c = rows?.[0]?.defaultCurrencyCode;
            return c ? String(c).toUpperCase().slice(0, 8) : 'GBP';
        } catch {
            return 'GBP';
        }
    }

    // ── Write ───────────────────────────────────────────────────────────
    /**
     * Apply a partial update. Unknown keys are ignored; each known key is
     * sanitised to its column's domain. Logs `config.updated` with the
     * changed keys.
     */
    async updateConfig(channelId: number, patch: ChannelConfigPatch, actor: string | null): Promise<ChannelConfig> {
        const before = await this.getConfig(channelId);
        const p: any = patch || {};
        const sets: string[] = [];
        const params: any[] = [];
        const changed: string[] = [];
        const set = (col: string, value: any) => { sets.push(`${col} = ?`); params.push(value); changed.push(col); };

        if (p.currencyCode !== undefined) set('currencyCode', String(p.currencyCode || before.currencyCode).toUpperCase().slice(0, 8));
        if (p.defaultTermsDays !== undefined) set('defaultTermsDays', intIn(p.defaultTermsDays, 0, 365, before.defaultTermsDays));
        if (p.defaultLimitMinor !== undefined) set('defaultLimitMinor', Math.max(0, Math.round(Number(p.defaultLimitMinor) || 0)));
        if (p.graceDays !== undefined) set('graceDays', intIn(p.graceDays, 0, 365, before.graceDays));
        if (p.invoicePrefix !== undefined) set('invoicePrefix', String(p.invoicePrefix ?? '').slice(0, 16));
        if (p.statementDay !== undefined) set('statementDay', intIn(p.statementDay, 1, 28, before.statementDay));
        if (p.statementEmails !== undefined) set('statementEmails', p.statementEmails ? 1 : 0);
        if (p.reminderSchedule !== undefined) set('reminderSchedule', JSON.stringify(parseReminderSchedule(p.reminderSchedule)).slice(0, 191));
        if (p.autoSuspendAfterDays !== undefined) {
            const n = numOrNull(p.autoSuspendAfterDays);
            set('autoSuspendAfterDays', n == null || n <= 0 ? null : intIn(n, 1, 3650, 30));
        }
        if (p.lateFeePercentMonthly !== undefined) {
            const n = numOrNull(p.lateFeePercentMonthly);
            set('lateFeePercentMonthly', n == null || n <= 0 ? null : Math.min(100, Math.round(n * 1000) / 1000));
        }
        if (p.lateFeeGraceDays !== undefined) set('lateFeeGraceDays', intIn(p.lateFeeGraceDays, 0, 365, before.lateFeeGraceDays));
        if (p.requirePurchaseOrder !== undefined) set('requirePurchaseOrder', p.requirePurchaseOrder ? 1 : 0);
        if (p.allowStorefrontApplications !== undefined) set('allowStorefrontApplications', p.allowStorefrontApplications ? 1 : 0);
        if (p.cardSettlements !== undefined) set('cardSettlements', p.cardSettlements ? 1 : 0);
        if (p.remittanceText !== undefined) set('remittanceText', strOrNull(p.remittanceText, 4000));
        if (p.businessName !== undefined) set('businessName', strOrNull(p.businessName, 191));
        if (p.notifyEmail !== undefined) set('notifyEmail', strOrNull(p.notifyEmail, 191));
        if (p.replyTo !== undefined) set('replyTo', strOrNull(p.replyTo, 191));
        if (p.storefrontBaseUrl !== undefined) set('storefrontBaseUrl', strOrNull(p.storefrontBaseUrl, 255)?.replace(/\/+$/, '') ?? null);
        if (p.emailFooter !== undefined) set('emailFooter', strOrNull(p.emailFooter, 4000));
        // 0.3.0
        if (p.autoApproveEnabled !== undefined) set('autoApproveEnabled', p.autoApproveEnabled ? 1 : 0);
        if (p.autoApproveMaxLimitMinor !== undefined) set('autoApproveMaxLimitMinor', Math.max(0, Math.round(Number(p.autoApproveMaxLimitMinor) || 0)));
        if (p.autoApproveMinOrders !== undefined) set('autoApproveMinOrders', intIn(p.autoApproveMinOrders, 0, 100000, before.autoApproveMinOrders));
        if (p.autoApproveMinSpendMinor !== undefined) set('autoApproveMinSpendMinor', Math.max(0, Math.round(Number(p.autoApproveMinSpendMinor) || 0)));
        if (p.autoApproveRequireCompanyNumber !== undefined) set('autoApproveRequireCompanyNumber', p.autoApproveRequireCompanyNumber ? 1 : 0);
        if (p.reviewEveryMonths !== undefined) set('reviewEveryMonths', intIn(p.reviewEveryMonths, 0, 120, before.reviewEveryMonths));
        if (p.invitationDays !== undefined) set('invitationDays', intIn(p.invitationDays, 1, 365, before.invitationDays));
        if (p.allowCustomerPlanRequests !== undefined) set('allowCustomerPlanRequests', p.allowCustomerPlanRequests ? 1 : 0);
        if (p.allowMemberManagement !== undefined) set('allowMemberManagement', p.allowMemberManagement ? 1 : 0);
        // 0.9.0
        if (p.zeroLimitNoLimit !== undefined) set('zeroLimitNoLimit', p.zeroLimitNoLimit ? 1 : 0);

        if (!sets.length) return before;
        sets.push('updatedAt = NOW(3)');
        params.push(Number(channelId));
        await this.db.query(`UPDATE ${T.config} SET ${sets.join(', ')} WHERE channelId = ?`, params);
        this.invalidate(channelId);
        await writeEventRow(this.db, Number(channelId), null, 'config.updated', { changed }, actor);
        Logger.info(`Business-credit config updated for channel ${channelId}: ${changed.join(', ')}`, loggerCtx);
        return this.getConfig(channelId);
    }

    // ── Invoice numbering ───────────────────────────────────────────────
    /**
     * Claim the next invoice number for a channel. Optimistic compare-and-
     * set on `invoiceSequence` (portable across MySQL and Postgres, no
     * LAST_INSERT_ID tricks): read → UPDATE … WHERE invoiceSequence = read
     * → retry when another writer won.
     */
    async nextInvoiceNumber(channelId: number): Promise<string> {
        const id = Number(channelId);
        await this.getConfig(id);
        for (let attempt = 0; attempt < 20; attempt++) {
            const [row] = await this.db.query(`SELECT invoicePrefix, invoiceSequence FROM ${T.config} WHERE channelId = ?`, [id]);
            const seq = Number(row?.invoiceSequence ?? 1);
            const res = await this.db.query(
                `UPDATE ${T.config} SET invoiceSequence = ? WHERE channelId = ? AND invoiceSequence = ?`,
                [seq + 1, id, seq],
                { needAffected: true },
            );
            const affected = Number(res?.affectedRows ?? res?.rowCount ?? 1);
            if (affected > 0) return formatInvoiceNumber(String(row?.invoicePrefix ?? 'INV-'), seq);
        }
        throw new BusinessCreditError(500, 'sequence_contention', 'Could not allocate an invoice number');
    }

    // ── URLs ────────────────────────────────────────────────────────────
    /** Storefront base URL: channel config → plugin option → publicBaseUrl. No trailing slash. */
    async resolveStorefrontBaseUrl(channelId: number): Promise<string> {
        let fromConfig: string | null = null;
        try {
            fromConfig = (await this.getConfig(channelId)).storefrontBaseUrl;
        } catch { /* fall through to options */ }
        const opts = getPluginOptions();
        const url = fromConfig || opts.storefrontBaseUrl || opts.publicBaseUrl || '';
        return String(url).replace(/\/+$/, '');
    }
}
