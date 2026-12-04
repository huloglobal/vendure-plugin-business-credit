// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    PlanError, applyPaymentToInstalments, buildExplicit, buildInstalments, describeSchedule, instalmentDaysOverdue, markOverdueInstalments,
    nextUnpaidInstalment, parseInstalments, planProgress, reversePaymentFromInstalments, splitEqually,
} from './plans';

const now = new Date('2026-09-16T12:00:00.000Z');
const codeOf = (fn: () => unknown) => {
    try { fn(); } catch (e) { return (e as PlanError).code; }
    return 'no_error';
};

describe('splitEqually', () => {
    it('splits the balance into equal parts, the last one taking the rounding', () => {
        const parts = splitEqually(10000, 3, { now, intervalDays: 30 });
        expect(parts.map(p => p.amountMinor)).toEqual([3333, 3333, 3334]);
        expect(parts.reduce((s, p) => s + p.amountMinor, 0)).toBe(10000);
        expect(parts.map(p => p.n)).toEqual([1, 2, 3]);
        expect(parts.every(p => p.paidMinor === 0 && p.status === 'due')).toBe(true);
    });

    it('starts intervalDays after now by default and steps by intervalDays', () => {
        const parts = splitEqually(9000, 3, { now, intervalDays: 30 });
        expect(parts.map(p => p.dueAt)).toEqual(['2026-10-16T12:00:00.000Z', '2026-11-15T12:00:00.000Z', '2026-12-15T12:00:00.000Z']);
        const weekly = splitEqually(9000, 2, { now, intervalDays: 7, startAt: '2026-10-01T00:00:00.000Z' });
        expect(weekly.map(p => p.dueAt)).toEqual(['2026-10-01T00:00:00.000Z', '2026-10-08T00:00:00.000Z']);
    });

    it('defaults the interval to 30 days', () => {
        const parts = splitEqually(200, 2, { now });
        expect(parts[1].dueAt).toBe('2026-11-15T12:00:00.000Z');
    });

    it('rejects bad input', () => {
        expect(codeOf(() => splitEqually(0, 2))).toBe('invalid_balance');
        expect(codeOf(() => splitEqually(100.5, 2))).toBe('invalid_balance');
        expect(codeOf(() => splitEqually(1000, 1))).toBe('invalid_instalments');
        expect(codeOf(() => splitEqually(1000, 61))).toBe('too_many_instalments');
        expect(codeOf(() => splitEqually(3, 4))).toBe('invalid_instalments');
        expect(codeOf(() => splitEqually(1000, 2, { intervalDays: 0 }))).toBe('invalid_interval');
        expect(codeOf(() => splitEqually(1000, 2, { startAt: 'not a date' }))).toBe('invalid_start');
    });
});

describe('buildExplicit', () => {
    it('accepts a schedule that adds up to the balance, in date order', () => {
        const parts = buildExplicit(5000, [
            { dueAt: '2026-10-01T00:00:00.000Z', amountMinor: 2000 },
            { dueAt: new Date('2026-11-01T00:00:00.000Z'), amountMinor: 3000 },
        ]);
        expect(parts).toEqual([
            { n: 1, dueAt: '2026-10-01T00:00:00.000Z', amountMinor: 2000, paidMinor: 0, status: 'due' },
            { n: 2, dueAt: '2026-11-01T00:00:00.000Z', amountMinor: 3000, paidMinor: 0, status: 'due' },
        ]);
    });

    it('rejects mismatched totals, bad amounts, bad or unordered dates', () => {
        const ok = [{ dueAt: '2026-10-01', amountMinor: 2000 }, { dueAt: '2026-11-01', amountMinor: 3000 }];
        expect(codeOf(() => buildExplicit(5001, ok))).toBe('instalments_mismatch');
        expect(codeOf(() => buildExplicit(5000, [ok[0]]))).toBe('invalid_instalments');
        expect(codeOf(() => buildExplicit(5000, [{ dueAt: '2026-10-01', amountMinor: 0 }, ok[1]]))).toBe('invalid_instalment_amount');
        expect(codeOf(() => buildExplicit(5000, [{ dueAt: 'x', amountMinor: 2000 }, ok[1]]))).toBe('invalid_instalment_date');
        expect(codeOf(() => buildExplicit(5000, [ok[1], ok[0]]))).toBe('invalid_instalment_date');
    });

    it('buildInstalments dispatches on the spec type', () => {
        expect(buildInstalments(1000, 2, { now })).toHaveLength(2);
        expect(buildInstalments(1000, [{ dueAt: '2026-10-01', amountMinor: 400 }, { dueAt: '2026-10-02', amountMinor: 600 }])).toHaveLength(2);
    });
});

describe('applyPaymentToInstalments', () => {
    const plan = splitEqually(10000, 4, { now, intervalDays: 30 }); // 2500 × 4

    it('fills instalments in order and marks them paid', () => {
        const r = applyPaymentToInstalments(plan, 2500);
        expect(r.instalments[0]).toMatchObject({ paidMinor: 2500, status: 'paid' });
        expect(r.instalments[1]).toMatchObject({ paidMinor: 0, status: 'due' });
        expect(r).toMatchObject({ appliedMinor: 2500, remainderMinor: 0, paidNow: [1] });
        expect(plan[0].paidMinor).toBe(0); // input untouched
    });

    it('a partial payment leaves the instalment due; the next one crosses over', () => {
        const first = applyPaymentToInstalments(plan, 1000).instalments;
        expect(first[0]).toMatchObject({ paidMinor: 1000, status: 'due' });
        const second = applyPaymentToInstalments(first, 3000);
        expect(second.instalments[0]).toMatchObject({ paidMinor: 2500, status: 'paid' });
        expect(second.instalments[1]).toMatchObject({ paidMinor: 1500, status: 'due' });
        expect(second.paidNow).toEqual([1]);
    });

    it('an overdue instalment becomes paid once covered', () => {
        const late = markOverdueInstalments(plan.map(p => ({ ...p, dueAt: '2026-08-01T00:00:00.000Z' })), 0, now).instalments;
        expect(late[0].status).toBe('overdue');
        const r = applyPaymentToInstalments(late, 2500);
        expect(r.instalments[0].status).toBe('paid');
    });

    it('returns the remainder beyond the plan total', () => {
        const r = applyPaymentToInstalments(plan, 12000);
        expect(r.instalments.every(i => i.status === 'paid')).toBe(true);
        expect(r).toMatchObject({ appliedMinor: 10000, remainderMinor: 2000 });
        expect(nextUnpaidInstalment(r.instalments)).toBeNull();
        expect(planProgress(r.instalments).complete).toBe(true);
    });

    it('ignores zero and negative amounts', () => {
        expect(applyPaymentToInstalments(plan, 0).instalments).toEqual(plan);
        expect(applyPaymentToInstalments(plan, -5).appliedMinor).toBe(0);
    });
});

describe('reversePaymentFromInstalments', () => {
    it('winds back from the last paid instalment and reopens it', () => {
        const paid = applyPaymentToInstalments(splitEqually(6000, 3, { now }), 4500).instalments; // 2000 paid, 2000 paid, 500 on #3
        const r = reversePaymentFromInstalments(paid, 1000);
        expect(r.reversedMinor).toBe(1000);
        expect(r.instalments.map(i => [i.paidMinor, i.status])).toEqual([[2000, 'paid'], [1500, 'due'], [0, 'due']]);
    });

    it('caps at what was paid', () => {
        const paid = applyPaymentToInstalments(splitEqually(6000, 3, { now }), 1000).instalments;
        expect(reversePaymentFromInstalments(paid, 5000).reversedMinor).toBe(1000);
    });
});

describe('planProgress / nextUnpaidInstalment', () => {
    it('sums totals and finds the next instalment', () => {
        const parts = applyPaymentToInstalments(splitEqually(9000, 3, { now, intervalDays: 30 }), 3000).instalments;
        const p = planProgress(parts);
        expect(p).toMatchObject({ totalMinor: 9000, paidMinor: 3000, remainingMinor: 6000, nextInstalment: 2, paidCount: 1, overdueCount: 0, complete: false });
        expect(p.nextDueAt).toBe('2026-11-15T12:00:00.000Z');
        expect(nextUnpaidInstalment(parts)?.n).toBe(2);
        expect(planProgress([]).complete).toBe(false);
    });
});

describe('markOverdueInstalments', () => {
    const parts = buildExplicit(3000, [
        { dueAt: '2026-09-01T00:00:00.000Z', amountMinor: 1000 },
        { dueAt: '2026-09-15T00:00:00.000Z', amountMinor: 1000 },
        { dueAt: '2026-10-15T00:00:00.000Z', amountMinor: 1000 },
    ]);

    it('marks every past-due unpaid instalment, reports the first as the overdue one', () => {
        const r = markOverdueInstalments(parts, 0, now);
        expect(r.instalments.map(i => i.status)).toEqual(['overdue', 'overdue', 'due']);
        expect(r.newlyOverdue).toEqual([1, 2]);
        expect(r.overdue?.n).toBe(1);
        expect(instalmentDaysOverdue(r.overdue!, now)).toBe(15);
    });

    it('honours grace days and does not repeat already-marked instalments', () => {
        const r = markOverdueInstalments(parts, 3, now);
        expect(r.instalments.map(i => i.status)).toEqual(['overdue', 'due', 'due']);
        const again = markOverdueInstalments(r.instalments, 3, now);
        expect(again.newlyOverdue).toEqual([]);
        expect(again.overdue?.n).toBe(1);
    });

    it('skips paid instalments and un-marks ones that are no longer late', () => {
        const paidFirst = applyPaymentToInstalments(parts, 1000).instalments;
        const r = markOverdueInstalments(paidFirst, 0, now);
        expect(r.instalments.map(i => i.status)).toEqual(['paid', 'overdue', 'due']);
        expect(r.overdue?.n).toBe(2);
        const moved = r.instalments.map(i => (i.n === 2 ? { ...i, dueAt: '2026-12-01T00:00:00.000Z' } : i));
        expect(markOverdueInstalments(moved, 0, now).instalments[1].status).toBe('due');
        expect(instalmentDaysOverdue({ dueAt: '2026-12-01T00:00:00.000Z' }, now)).toBe(0);
    });
});

describe('parseInstalments / describeSchedule', () => {
    it('reads the JSON column tolerantly', () => {
        expect(parseInstalments(null)).toEqual([]);
        expect(parseInstalments('nope')).toEqual([]);
        const parsed = parseInstalments('[{"n":1,"dueAt":"2026-10-01T00:00:00.000Z","amountMinor":"500","paidMinor":null,"status":"weird","remindersSent":[-3,"0"]},{"dueAt":"bad"}]');
        expect(parsed).toEqual([{ n: 1, dueAt: '2026-10-01T00:00:00.000Z', amountMinor: 500, paidMinor: 0, status: 'due', remindersSent: [-3, 0] }]);
        expect(parseInstalments([{ dueAt: '2026-10-01T00:00:00.000Z', amountMinor: 5 }])[0].n).toBe(1);
    });

    it('describes the schedule for emails', () => {
        const parts = applyPaymentToInstalments(buildExplicit(3000, [
            { dueAt: '2026-10-01T00:00:00.000Z', amountMinor: 1000 },
            { dueAt: '2026-11-01T00:00:00.000Z', amountMinor: 2000 },
        ]), 1500).instalments;
        expect(describeSchedule(parts, n => `£${(n / 100).toFixed(2)}`)).toBe('1. 1 October 2026: £10.00 — paid\n2. 1 November 2026: £20.00 — £5.00 paid');
    });
});
