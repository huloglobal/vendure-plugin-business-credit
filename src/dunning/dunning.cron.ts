// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Logger, ProcessContext, TransactionalConnection } from '@vendure/core';

import { withDbLock } from '../db-lock';

import { getPluginOptions } from '../runtime';
import { DunningService } from './dunning.service';
import { msUntilNextDailyAt } from './schedule';
import { DunningReport } from './types';

const loggerCtx = 'BusinessCredit';
export const DUNNING_DEFAULT_CRON = '0 7 * * *';

/**
 * Daily dunning pass at 07:00 (server local time, like every `@Cron`).
 *
 * Runs on the worker process only, unless `crons.enabled === true` forces
 * it on this process. `crons.dailyAt` (`HH:MM`) moves the time: `@Cron`
 * expressions are fixed at class-definition time, so a custom time is
 * honoured by a self-armed daily timer (computed at construction) and the
 * 07:00 tick is then ignored. A single-flight flag stops a manual run and
 * the scheduled run overlapping in the same process.
 */
@Injectable()
export class DunningCron implements OnModuleInit, OnModuleDestroy {
    private running = false;
    private timer: NodeJS.Timeout | null = null;
    private readonly dailyAt: string | null;
    private last: DunningLastRun | null = null;

    constructor(
        private service: DunningService,
        private processContext: ProcessContext,
        private connection: TransactionalConnection,
    ) {
        const at = getPluginOptions().crons?.dailyAt;
        this.dailyAt = at && msUntilNextDailyAt(at, new Date()) !== null ? at : null;
        if (at && !this.dailyAt) Logger.warn(`crons.dailyAt "${at}" is not HH:MM — using ${DUNNING_DEFAULT_CRON}`, loggerCtx);
    }

    onModuleInit() {
        if (this.dailyAt && this.shouldRun()) this.armTimer();
    }

    onModuleDestroy() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    /** Worker only, unless the host forces crons on this process. */
    shouldRun(): boolean {
        if (getPluginOptions().crons?.enabled === true) return true;
        return this.processContext.isWorker;
    }

    isRunning(): boolean {
        return this.running;
    }

    /** How the most recent run on this process ended (null before the first one). */
    lastRun(): DunningLastRun | null {
        return this.last;
    }

    /** When the next scheduled run is due on this process (null when it never runs here). */
    nextRunAt(): string | null {
        if (!this.shouldRun()) return null;
        const now = new Date();
        if (this.dailyAt) {
            const ms = msUntilNextDailyAt(this.dailyAt, now);
            return ms === null ? null : new Date(now.getTime() + ms).toISOString();
        }
        const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 7, 0, 0, 0);
        if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
        return next.toISOString();
    }

    @Cron(DUNNING_DEFAULT_CRON)
    async daily(): Promise<void> {
        if (this.dailyAt) return; // custom time → the timer below owns the schedule
        if (!this.shouldRun()) return;
        await this.runGuarded('cron');
    }

    /** Manual trigger (scripts, tests). Ignores the worker check; respects the single-flight guard. */
    async runNow(now: Date = new Date()): Promise<DunningReport | null> {
        return this.runGuarded('manual', now);
    }

    /**
     * Manual trigger for the admin button: starts the run in the background
     * and returns at once (a full pass on a big install outlives a proxy's
     * request timeout). `false` when a run is already in progress here; the
     * outcome is then readable through `isRunning()` / `lastRun()` and the
     * service's `getLastReport()`.
     */
    startNow(now: Date = new Date()): boolean {
        if (this.running) return false;
        this.runGuarded('manual', now).catch(() => undefined); // already logged inside
        return true;
    }

    private armTimer(): void {
        if (!this.dailyAt) return;
        const ms = msUntilNextDailyAt(this.dailyAt, new Date());
        if (ms === null) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(async () => {
            this.timer = null;
            try { await this.runGuarded('cron'); } finally { this.armTimer(); }
        }, ms);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    private async runGuarded(trigger: 'cron' | 'manual', now: Date = new Date()): Promise<DunningReport | null> {
        if (this.running) {
            Logger.warn(`dunning run (${trigger}) skipped — a run is already in progress`, loggerCtx);
            return null;
        }
        this.running = true;
        const startedAt = new Date().toISOString();
        const finish = (outcome: DunningLastRun['outcome'], error?: string) => {
            this.last = { trigger, startedAt, finishedAt: new Date().toISOString(), outcome, ...(error ? { error } : {}) };
        };
        try {
            // One run at a time across every process (two workers, or the
            // admin "Run now" on the server racing the worker's tick).
            const locked = await withDbLock(this.connection.rawConnection, 'dunning', () => this.service.runDaily(now));
            if (!locked.acquired) {
                Logger.warn(`dunning run (${trigger}) skipped — another process holds the dunning lock`, loggerCtx);
                finish('locked');
                return null;
            }
            const r = locked.result!;
            finish('completed');
            Logger.info(
                `Dunning (${trigger}): ${r.scanned} unpaid invoice(s) scanned, ${r.markedOverdue} marked overdue, ${r.remindersSent} reminder(s), ` +
                `${r.feesApplied} fee(s), ${r.suspended} suspended, ${r.tempLimitsExpired} temp limit(s) expired, ${r.statementsSent} statement(s), ` +
                `${r.creditApplied} credit application(s), ${r.invitationsExpired} invitation(s) expired, ${r.reviewsDue} review(s) due, ` +
                `${r.planInstalmentsOverdue} plan instalment(s) overdue, ${r.errors} error(s)` +
                (r.premium ? '' : ` — free tier: ${r.skipped.reminders + r.skipped.fees + r.skipped.suspensions + r.skipped.statements} premium action(s) skipped`),
                loggerCtx,
            );
            return r;
        } catch (e: any) {
            Logger.error(`dunning run (${trigger}) failed: ${e?.message || e}`, loggerCtx);
            finish('failed', String(e?.message || e));
            throw e;
        } finally {
            this.running = false;
        }
    }
}

/** Outcome of the most recent run on this process, for `GET dunning/status`. */
export interface DunningLastRun {
    trigger: 'cron' | 'manual';
    startedAt: string;
    finishedAt: string;
    /** `locked` = another process held the dunning lock, so nothing ran here. */
    outcome: 'completed' | 'locked' | 'failed';
    error?: string;
}
