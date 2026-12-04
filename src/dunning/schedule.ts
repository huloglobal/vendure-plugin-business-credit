// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Pure date/money logic of the daily dunning run. No DB, no Nest — unit
 * tested in `schedule.test.ts`. Everything works on whole calendar days
 * (UTC) so a run at 07:00 or 23:00 makes the same decisions.
 */

import { daysBetween } from '../money';

const DAY_MS = 86_400_000;

export function startOfUtcDay(d: Date): Date {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Whole days between the due date and `now` (negative before the due day). */
export function daysSinceDue(dueAt: Date, now: Date): number {
    return daysBetween(startOfUtcDay(dueAt), startOfUtcDay(now));
}

/** Tolerant reader for DATETIME columns (Date from mysql2, string from Postgres / JSON). */
export function toDate(value: unknown): Date | null {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value as any);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Reminder schedule: days relative to the due date (negative = before, 0 =
 * due day, positive = after). Accepts an array, a JSON string or a comma
 * list; returns unique integers, ascending.
 */
export function parseSchedule(value: unknown): number[] {
    let raw: unknown = value;
    if (typeof raw === 'string') {
        const s = raw.trim();
        if (!s) return [];
        try {
            raw = JSON.parse(s);
        } catch {
            raw = s.split(/[,\s]+/);
        }
    }
    if (!Array.isArray(raw)) return [];
    const days = raw
        .map(v => Number(v))
        .filter(n => Number.isFinite(n))
        .map(n => Math.trunc(n));
    return [...new Set(days)].sort((a, b) => a - b);
}

/** `remindersSent` column: JSON array of schedule days already sent. */
export function parseSentDays(value: unknown): number[] {
    return parseSchedule(value);
}

/**
 * Schedule days whose trigger date (dueAt + day) has arrived and that have
 * not been sent yet, ascending. A "before" reminder whose trigger date falls
 * before the invoice was even issued is never due (short terms).
 */
export function reminderDaysDue(
    schedule: number[],
    dueAt: Date,
    sentDays: number[],
    now: Date,
    issuedAt?: Date | null,
): number[] {
    const since = daysSinceDue(dueAt, now);
    const sent = new Set(sentDays);
    const dueDay = startOfUtcDay(dueAt).getTime();
    const issuedDay = issuedAt ? startOfUtcDay(issuedAt).getTime() : null;
    return [...new Set(schedule)]
        .sort((a, b) => a - b)
        .filter(day => !sent.has(day))
        .filter(day => since >= day)
        .filter(day => day >= 0 || issuedDay === null || dueDay + day * DAY_MS >= issuedDay);
}

/**
 * Of the due days, only the latest is actually sent (one email per run per
 * invoice — never a burst of stale reminders after downtime); the earlier
 * ones are recorded as sent so they never fire late.
 */
export function pickReminder(dueDays: number[]): { day: number | null; catchUp: number[] } {
    if (!dueDays.length) return { day: null, catchUp: [] };
    const sorted = [...dueDays].sort((a, b) => a - b);
    const day = sorted[sorted.length - 1];
    return { day, catchUp: sorted.slice(0, -1) };
}

export type ReminderKind = 'reminder_before' | 'reminder_due' | 'reminder_overdue';

export function reminderKindForDay(day: number): ReminderKind {
    if (day < 0) return 'reminder_before';
    if (day === 0) return 'reminder_due';
    return 'reminder_overdue';
}

/** Past due AND past the grace period (whole days). */
export function isOverdue(dueAt: Date, graceDays: number, now: Date): boolean {
    return daysSinceDue(dueAt, now) > Math.max(0, Math.trunc(graceDays || 0));
}

export interface LateFeeInput {
    /** Outstanding balance incl. previous fees (amount + lateFee − paid). */
    balanceMinor: number;
    percentMonthly: number | null | undefined;
    dueAt: Date;
    lastFeeAppliedAt: Date | null | undefined;
    /** `lateFeeGraceDays`: no fee is charged until this many days past due. */
    graceDays: number;
    now: Date;
    /** Minimum days between two fee applications (default 30 = one period). */
    periodDays?: number;
}

export interface LateFee {
    feeMinor: number;
    /** Days the fee covers (pro-rata of the monthly rate: days / 30). */
    days: number;
    from: Date;
    to: Date;
}

/**
 * Late fee for the period since the due date (or since the last fee).
 * Fees accrue from the due date but are charged in ≥30-day chunks and only
 * once the fee grace period has passed:
 *   fee = round(balance × pct / 100 × days / 30)
 * Returns null when nothing is due yet.
 */
export function lateFeeForPeriod(input: LateFeeInput): LateFee | null {
    const pct = Number(input.percentMonthly);
    if (!Number.isFinite(pct) || pct <= 0) return null;
    const balance = Math.trunc(Number(input.balanceMinor) || 0);
    if (balance <= 0) return null;
    const periodDays = Math.max(1, Math.trunc(input.periodDays ?? 30));
    const today = startOfUtcDay(input.now);
    const due = startOfUtcDay(input.dueAt);
    if (daysBetween(due, today) <= Math.max(0, Math.trunc(input.graceDays || 0))) return null;
    const from = input.lastFeeAppliedAt ? startOfUtcDay(input.lastFeeAppliedAt) : due;
    const days = daysBetween(from, today);
    if (days < periodDays) return null;
    const feeMinor = Math.round((balance * pct / 100) * (days / 30));
    if (feeMinor <= 0) return null;
    return { feeMinor, days, from, to: today };
}

export interface StatementPeriod {
    year: number;
    month: number; // 1-12
    /** First instant of the month (UTC). */
    from: Date;
    /** Last instant of the month (UTC). */
    to: Date;
    /** `YYYY-MM` */
    label: string;
}

export function monthPeriod(year: number, month: number): StatementPeriod {
    const from = new Date(Date.UTC(year, month - 1, 1));
    const to = new Date(Date.UTC(year, month, 1) - 1);
    return { year, month, from, to, label: `${year}-${String(month).padStart(2, '0')}` };
}

/** The calendar month before `now` (statements are sent for the previous month). */
export function lastMonthPeriod(now: Date): StatementPeriod {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth(); // 0-based → previous month is m (1-based)
    return m === 0 ? monthPeriod(y - 1, 12) : monthPeriod(y, m);
}

/**
 * True on the configured day of the month. A statement day beyond the
 * month's length (29–31) fires on the month's last day.
 */
export function isStatementDay(statementDay: number, now: Date): boolean {
    const n = Number(statementDay);
    const day = Number.isFinite(n) ? Math.trunc(n) : 1;
    if (day < 1) return false;
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    return now.getUTCDate() === Math.min(day, daysInMonth);
}

/** `HH:MM` → 5-field cron expression, or null when malformed. */
export function cronExpressionForDailyAt(value: string | undefined | null): string | null {
    if (!value) return null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return `${mm} ${hh} * * *`;
}

/** Milliseconds from `now` until the next local `HH:MM`. */
export function msUntilNextDailyAt(value: string, now: Date): number | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
}
