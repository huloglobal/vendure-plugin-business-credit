// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Logger, ProcessContext, TransactionalConnection } from '@vendure/core';

import { withDbLock } from '../db-lock';

import { getPluginOptions } from '../runtime';
import { LoyaltyService } from './loyalty.service';
import { LoyaltyExpiryReport, LoyaltySweepReport } from './types';

const loggerCtx = 'BusinessCredit:Loyalty';
export const LOYALTY_CRON = '30 3 * * *';

export interface LoyaltyCronReport {
    trigger: 'cron' | 'manual';
    ranAt: string;
    sweep: LoyaltySweepReport;
    /** Present when the monthly expiry pass ran (1st of the month, or forced). */
    expiry: LoyaltyExpiryReport | null;
}

/**
 * Loyalty housekeeping at 03:30 daily (server local time): the pending
 * redemption sweep every day and the expiry pass on the 1st of the month.
 *
 * Worker only, unless `crons.enabled === true` forces it on this process
 * (same rule as `DunningCron`; `crons.dailyAt` only moves the dunning run).
 * A single-flight flag stops a manual run overlapping the scheduled one.
 */
@Injectable()
export class LoyaltyCron {
    private running = false;

    constructor(
        private service: LoyaltyService,
        private processContext: ProcessContext,
        private connection: TransactionalConnection,
    ) {}

    /** Worker only, unless the host forces crons on this process. */
    shouldRun(): boolean {
        if (getPluginOptions().crons?.enabled === true) return true;
        return this.processContext.isWorker;
    }

    isRunning(): boolean {
        return this.running;
    }

    /** When the next scheduled run is due on this process (null when it never runs here). */
    nextRunAt(): string | null {
        if (!this.shouldRun()) return null;
        const now = new Date();
        const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 3, 30, 0, 0);
        if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
        return next.toISOString();
    }

    @Cron(LOYALTY_CRON)
    async daily(): Promise<void> {
        if (!this.shouldRun()) return;
        await this.runGuarded('cron', new Date(), {});
    }

    /** Manual trigger (admin button). Ignores the worker check; respects the single-flight guard. */
    async runNow(now: Date = new Date(), opts: { expire?: boolean } = {}): Promise<LoyaltyCronReport | null> {
        return this.runGuarded('manual', now, opts);
    }

    private async runGuarded(trigger: 'cron' | 'manual', now: Date, opts: { expire?: boolean }): Promise<LoyaltyCronReport | null> {
        if (this.running) {
            Logger.warn(`loyalty run (${trigger}) skipped — a run is already in progress`, loggerCtx);
            return null;
        }
        this.running = true;
        try {
            const locked = await withDbLock(this.connection.rawConnection, 'loyalty', async () => {
                const sweep = await this.service.sweepPendingRedemptions(now);
                const monthly = opts.expire === true || (trigger === 'cron' && now.getDate() === 1);
                const expiry = monthly ? await this.service.expirePoints(now) : null;
                return { trigger, ranAt: now.toISOString(), sweep, expiry } as LoyaltyCronReport;
            });
            if (!locked.acquired) {
                Logger.warn(`loyalty run (${trigger}) skipped — another process holds the loyalty lock`, loggerCtx);
                return null;
            }
            return locked.result;
        } catch (e: any) {
            Logger.error(`loyalty run (${trigger}) failed: ${e?.message || e}`, loggerCtx);
            throw e;
        } finally {
            this.running = false;
        }
    }
}
