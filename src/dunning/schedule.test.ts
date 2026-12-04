// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    cronExpressionForDailyAt,
    daysSinceDue,
    isOverdue,
    isStatementDay,
    lastMonthPeriod,
    lateFeeForPeriod,
    msUntilNextDailyAt,
    parseSchedule,
    pickReminder,
    reminderDaysDue,
    reminderKindForDay,
} from './schedule';

const d = (s: string) => new Date(s);

describe('parseSchedule', () => {
    it('accepts JSON, arrays and comma lists; dedupes and sorts', () => {
        expect(parseSchedule('[-3,0,7,14,30]')).toEqual([-3, 0, 7, 14, 30]);
        expect(parseSchedule([7, -3, 7, '0'])).toEqual([-3, 0, 7]);
        expect(parseSchedule('7, 14,30')).toEqual([7, 14, 30]);
        expect(parseSchedule('')).toEqual([]);
        expect(parseSchedule(null)).toEqual([]);
        expect(parseSchedule('[1,"x",2.9]')).toEqual([1, 2]);
    });
});

describe('reminder day selection', () => {
    const schedule = [-3, 0, 7, 14, 30];
    const dueAt = d('2026-09-10T00:00:00Z');

    it('counts whole UTC days relative to the due date', () => {
        expect(daysSinceDue(dueAt, d('2026-09-07T23:59:00Z'))).toBe(-3);
        expect(daysSinceDue(dueAt, d('2026-09-10T15:00:00Z'))).toBe(0);
        expect(daysSinceDue(dueAt, d('2026-09-17T01:00:00Z'))).toBe(7);
    });

    it('nothing is due before the first schedule day', () => {
        expect(reminderDaysDue(schedule, dueAt, [], d('2026-09-06T12:00:00Z'))).toEqual([]);
    });

    it('the before-due reminder fires on its day', () => {
        expect(reminderDaysDue(schedule, dueAt, [], d('2026-09-07T12:00:00Z'))).toEqual([-3]);
        expect(reminderKindForDay(-3)).toBe('reminder_before');
    });

    it('already-sent days are not repeated', () => {
        expect(reminderDaysDue(schedule, dueAt, [-3], d('2026-09-08T12:00:00Z'))).toEqual([]);
        expect(reminderDaysDue(schedule, dueAt, [-3], d('2026-09-10T12:00:00Z'))).toEqual([0]);
        expect(reminderKindForDay(0)).toBe('reminder_due');
    });

    it('after downtime only the latest reminder is sent, earlier ones are caught up silently', () => {
        const due = reminderDaysDue(schedule, dueAt, [-3], d('2026-09-25T12:00:00Z'));
        expect(due).toEqual([0, 7, 14]);
        expect(pickReminder(due)).toEqual({ day: 14, catchUp: [0, 7] });
        expect(reminderKindForDay(14)).toBe('reminder_overdue');
    });

    it('a before-due reminder that would predate the invoice never fires', () => {
        // Issued on the 9th with 1-day terms: the -3 reminder day is the 7th, before issue.
        const issuedAt = d('2026-09-09T10:00:00Z');
        expect(reminderDaysDue(schedule, dueAt, [], d('2026-09-09T12:00:00Z'), issuedAt)).toEqual([]);
        expect(reminderDaysDue(schedule, dueAt, [], d('2026-09-10T12:00:00Z'), issuedAt)).toEqual([0]);
    });

    it('pickReminder on nothing', () => {
        expect(pickReminder([])).toEqual({ day: null, catchUp: [] });
    });
});

describe('isOverdue', () => {
    const dueAt = d('2026-09-10T09:00:00Z');
    it('is overdue the day after the due date with no grace', () => {
        expect(isOverdue(dueAt, 0, d('2026-09-10T23:00:00Z'))).toBe(false);
        expect(isOverdue(dueAt, 0, d('2026-09-11T00:30:00Z'))).toBe(true);
    });
    it('grace days push the overdue mark out', () => {
        expect(isOverdue(dueAt, 5, d('2026-09-15T12:00:00Z'))).toBe(false);
        expect(isOverdue(dueAt, 5, d('2026-09-16T12:00:00Z'))).toBe(true);
    });
});

describe('lateFeeForPeriod (pro-rata monthly)', () => {
    const dueAt = d('2026-08-01T00:00:00Z');
    const base = { balanceMinor: 100_000, percentMonthly: 2, dueAt, lastFeeAppliedAt: null, graceDays: 0 };

    it('nothing before a full 30-day period has passed since due', () => {
        expect(lateFeeForPeriod({ ...base, now: d('2026-08-20T00:00:00Z') })).toBeNull();
        expect(lateFeeForPeriod({ ...base, now: d('2026-08-30T00:00:00Z') })).toBeNull();
    });

    it('a fee applied today, or 29 days ago, blocks another one (same-day re-run is a no-op)', () => {
        const now = d('2026-09-30T00:00:00Z');
        expect(lateFeeForPeriod({ ...base, lastFeeAppliedAt: now, now })).toBeNull();
        expect(lateFeeForPeriod({ ...base, lastFeeAppliedAt: d('2026-09-01T00:00:00Z'), now })).toBeNull();
    });

    it('a full monthly fee on day 30: 2% of £1,000 = £20', () => {
        const fee = lateFeeForPeriod({ ...base, now: d('2026-08-31T00:00:00Z') });
        expect(fee).toMatchObject({ feeMinor: 2000, days: 30 });
        expect(fee!.from.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    });

    it('pro-rata when the run is late: 45 days → 1.5 months', () => {
        const fee = lateFeeForPeriod({ ...base, now: d('2026-09-15T00:00:00Z') });
        expect(fee).toMatchObject({ feeMinor: 3000, days: 45 });
    });

    it('subsequent fees count from the last application, not the due date', () => {
        const last = d('2026-08-31T00:00:00Z');
        expect(lateFeeForPeriod({ ...base, lastFeeAppliedAt: last, now: d('2026-09-20T00:00:00Z') })).toBeNull();
        const fee = lateFeeForPeriod({ ...base, lastFeeAppliedAt: last, now: d('2026-09-30T00:00:00Z') });
        expect(fee).toMatchObject({ feeMinor: 2000, days: 30 });
    });

    it('fee grace delays charging but the fee still accrues from the due date', () => {
        expect(lateFeeForPeriod({ ...base, graceDays: 45, now: d('2026-09-15T00:00:00Z') })).toBeNull();
        const fee = lateFeeForPeriod({ ...base, graceDays: 45, now: d('2026-09-16T00:00:00Z') });
        expect(fee).toMatchObject({ feeMinor: 3067, days: 46 }); // 100000 × 0.02 × 46/30 = 3066.67
    });

    it('rounds to whole minor units and skips zero / unset percentages', () => {
        expect(lateFeeForPeriod({ ...base, balanceMinor: 1, now: d('2026-08-31T00:00:00Z') })).toBeNull(); // 0.0002 → 0
        expect(lateFeeForPeriod({ ...base, balanceMinor: 1234, percentMonthly: 1.5, now: d('2026-08-31T00:00:00Z') })!.feeMinor).toBe(19); // 18.51
        expect(lateFeeForPeriod({ ...base, percentMonthly: null, now: d('2026-08-31T00:00:00Z') })).toBeNull();
        expect(lateFeeForPeriod({ ...base, percentMonthly: 0, now: d('2026-08-31T00:00:00Z') })).toBeNull();
        expect(lateFeeForPeriod({ ...base, balanceMinor: 0, now: d('2026-08-31T00:00:00Z') })).toBeNull();
    });
});

describe('statement period', () => {
    it('lastMonthPeriod covers the previous calendar month', () => {
        const p = lastMonthPeriod(d('2026-09-01T07:00:00Z'));
        expect(p.label).toBe('2026-08');
        expect(p.from.toISOString()).toBe('2026-08-01T00:00:00.000Z');
        expect(p.to.toISOString()).toBe('2026-08-31T23:59:59.999Z');
        expect(lastMonthPeriod(d('2026-01-15T00:00:00Z')).label).toBe('2025-12');
    });

    it('isStatementDay clamps to the month length', () => {
        expect(isStatementDay(1, d('2026-09-01T07:00:00Z'))).toBe(true);
        expect(isStatementDay(1, d('2026-09-02T07:00:00Z'))).toBe(false);
        expect(isStatementDay(31, d('2026-09-30T07:00:00Z'))).toBe(true);
        expect(isStatementDay(31, d('2026-02-28T07:00:00Z'))).toBe(true);
        expect(isStatementDay(0, d('2026-09-01T07:00:00Z'))).toBe(false);
    });
});

describe('dailyAt', () => {
    it('builds a cron expression from HH:MM', () => {
        expect(cronExpressionForDailyAt('07:00')).toBe('0 7 * * *');
        expect(cronExpressionForDailyAt('23:45')).toBe('45 23 * * *');
        expect(cronExpressionForDailyAt('7:5')).toBeNull();
        expect(cronExpressionForDailyAt('24:00')).toBeNull();
        expect(cronExpressionForDailyAt(undefined)).toBeNull();
    });

    it('msUntilNextDailyAt rolls to tomorrow when the time has passed', () => {
        const now = new Date(2026, 8, 16, 8, 0, 0, 0);
        expect(msUntilNextDailyAt('09:30', now)).toBe(90 * 60_000);
        expect(msUntilNextDailyAt('07:00', now)).toBe(23 * 3_600_000);
        expect(msUntilNextDailyAt('nope', now)).toBeNull();
    });
});
