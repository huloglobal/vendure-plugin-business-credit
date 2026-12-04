// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Pure payment-plan maths (no DB, no Nest) — unit tested in `plans.test.ts`.
 *
 * A plan splits an invoice's open balance into dated instalments stored as
 * JSON on `business_credit_plan.instalments`:
 *   `[{ n, dueAt (ISO), amountMinor, paidMinor, status: 'due'|'paid'|'overdue', remindersSent? }]`
 * Money allocated to the invoice is applied to the instalments in order;
 * the dunning run marks the next unpaid instalment overdue and reminds on
 * its `dueAt` instead of the invoice's.
 */

import { addDays, daysBetween } from '../money';
import type { Instalment, InstalmentSpec } from './types';

const DAY_MS = 86_400_000;
export const MIN_INSTALMENTS = 2;
export const MAX_INSTALMENTS = 60;
export const DEFAULT_INTERVAL_DAYS = 30;

export class PlanError extends Error {
    constructor(
        public readonly code:
            | 'invalid_balance' | 'invalid_instalments' | 'too_many_instalments' | 'invalid_instalment_amount'
            | 'invalid_instalment_date' | 'instalments_mismatch' | 'invalid_interval' | 'invalid_start',
        message: string,
    ) {
        super(message);
        this.name = 'PlanError';
    }
}

function toDate(v: Date | string | number | null | undefined): Date | null {
    if (v === null || v === undefined || v === '') return null;
    const d = v instanceof Date ? v : new Date(v as any);
    return Number.isNaN(d.getTime()) ? null : d;
}

function startOfUtcDay(d: Date): Date {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function assertBalance(balanceMinor: number): number {
    const b = Number(balanceMinor);
    if (!Number.isInteger(b) || b <= 0) throw new PlanError('invalid_balance', 'The invoice balance must be a positive integer in minor units');
    return b;
}

/**
 * Equal split of `balanceMinor` into `count` instalments, the last one
 * taking the rounding so the parts add up exactly. Due dates start at
 * `startAt` (default: `now + intervalDays`) and step by `intervalDays`.
 */
export function splitEqually(
    balanceMinor: number, count: number,
    opts: { startAt?: Date | string | null; intervalDays?: number | null; now?: Date } = {},
): Instalment[] {
    const balance = assertBalance(balanceMinor);
    const n = Math.trunc(Number(count));
    if (!Number.isInteger(n) || n < MIN_INSTALMENTS) throw new PlanError('invalid_instalments', `A plan needs at least ${MIN_INSTALMENTS} instalments`);
    if (n > MAX_INSTALMENTS) throw new PlanError('too_many_instalments', `A plan can have at most ${MAX_INSTALMENTS} instalments`);
    if (n > balance) throw new PlanError('invalid_instalments', `Cannot split ${balance} into ${n} instalments`);
    const interval = opts.intervalDays === undefined || opts.intervalDays === null ? DEFAULT_INTERVAL_DAYS : Math.trunc(Number(opts.intervalDays));
    if (!Number.isInteger(interval) || interval < 1 || interval > 366) throw new PlanError('invalid_interval', 'intervalDays must be between 1 and 366');
    const now = opts.now ?? new Date();
    let start: Date;
    if (opts.startAt !== undefined && opts.startAt !== null && opts.startAt !== '') {
        const s = toDate(opts.startAt);
        if (!s) throw new PlanError('invalid_start', 'startAt is not a date');
        start = s;
    } else {
        start = addDays(now, interval);
    }
    const each = Math.floor(balance / n);
    const out: Instalment[] = [];
    for (let i = 0; i < n; i++) {
        const amount = i === n - 1 ? balance - each * (n - 1) : each;
        out.push({ n: i + 1, dueAt: addDays(start, interval * i).toISOString(), amountMinor: amount, paidMinor: 0, status: 'due' });
    }
    return out;
}

/**
 * Explicit instalments: every entry needs a date and a positive integer
 * amount, dates must be ascending (same-day allowed) and the amounts must
 * add up to the balance exactly.
 */
export function buildExplicit(balanceMinor: number, spec: InstalmentSpec[]): Instalment[] {
    const balance = assertBalance(balanceMinor);
    if (!Array.isArray(spec) || spec.length < MIN_INSTALMENTS) throw new PlanError('invalid_instalments', `A plan needs at least ${MIN_INSTALMENTS} instalments`);
    if (spec.length > MAX_INSTALMENTS) throw new PlanError('too_many_instalments', `A plan can have at most ${MAX_INSTALMENTS} instalments`);
    const out: Instalment[] = [];
    let sum = 0;
    let prev = -Infinity;
    spec.forEach((s, i) => {
        const amount = Number(s?.amountMinor);
        if (!Number.isInteger(amount) || amount <= 0) throw new PlanError('invalid_instalment_amount', `Instalment ${i + 1} must be a positive integer in minor units`);
        const due = toDate(s?.dueAt);
        if (!due) throw new PlanError('invalid_instalment_date', `Instalment ${i + 1} has no valid dueAt`);
        if (due.getTime() < prev) throw new PlanError('invalid_instalment_date', `Instalment ${i + 1} is due before instalment ${i}`);
        prev = due.getTime();
        sum += amount;
        out.push({ n: i + 1, dueAt: due.toISOString(), amountMinor: amount, paidMinor: 0, status: 'due' });
    });
    if (sum !== balance) throw new PlanError('instalments_mismatch', `Instalments total ${sum} but the invoice balance is ${balance}`);
    return out;
}

/** `number` → equal split, array → explicit schedule. */
export function buildInstalments(
    balanceMinor: number, spec: number | InstalmentSpec[],
    opts: { startAt?: Date | string | null; intervalDays?: number | null; now?: Date } = {},
): Instalment[] {
    if (Array.isArray(spec)) return buildExplicit(balanceMinor, spec);
    return splitEqually(balanceMinor, Number(spec), opts);
}

/** Tolerant reader for the JSON column. */
export function parseInstalments(raw: unknown): Instalment[] {
    let v: unknown = raw;
    if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { return []; }
    }
    if (!Array.isArray(v)) return [];
    return v
        .map((x: any, i) => ({
            n: Number.isInteger(Number(x?.n)) ? Number(x.n) : i + 1,
            dueAt: toDate(x?.dueAt)?.toISOString() ?? '',
            amountMinor: Math.max(0, Math.trunc(Number(x?.amountMinor) || 0)),
            paidMinor: Math.max(0, Math.trunc(Number(x?.paidMinor) || 0)),
            status: (x?.status === 'paid' || x?.status === 'overdue' ? x.status : 'due') as Instalment['status'],
            ...(Array.isArray(x?.remindersSent) ? { remindersSent: x.remindersSent.map(Number).filter(Number.isFinite) } : {}),
        }))
        .filter(x => x.dueAt);
}

/** First instalment that is not fully paid, or null when the plan is settled. */
export function nextUnpaidInstalment(instalments: Instalment[]): Instalment | null {
    for (const i of instalments) if (i.status !== 'paid' && i.paidMinor < i.amountMinor) return i;
    return null;
}

export interface PlanProgress {
    totalMinor: number;
    paidMinor: number;
    remainingMinor: number;
    /** `dueAt` of the next unpaid instalment (null when complete). */
    nextDueAt: string | null;
    nextInstalment: number | null;
    paidCount: number;
    overdueCount: number;
    complete: boolean;
}

export function planProgress(instalments: Instalment[]): PlanProgress {
    const totalMinor = instalments.reduce((s, i) => s + i.amountMinor, 0);
    const paidMinor = instalments.reduce((s, i) => s + Math.min(i.paidMinor, i.amountMinor), 0);
    const next = nextUnpaidInstalment(instalments);
    return {
        totalMinor, paidMinor, remainingMinor: Math.max(0, totalMinor - paidMinor),
        nextDueAt: next?.dueAt ?? null, nextInstalment: next?.n ?? null,
        paidCount: instalments.filter(i => i.status === 'paid').length,
        overdueCount: instalments.filter(i => i.status === 'overdue').length,
        complete: instalments.length > 0 && next === null,
    };
}

/**
 * Apply money received against the invoice to the instalments in order.
 * An instalment becomes `paid` once covered; anything beyond the plan total
 * is returned as `remainderMinor` (it is the invoice that caps payments,
 * not the plan). Returns new objects — the input is not mutated.
 */
export function applyPaymentToInstalments(instalments: Instalment[], amountMinor: number): { instalments: Instalment[]; appliedMinor: number; remainderMinor: number; paidNow: number[] } {
    let remaining = Math.max(0, Math.trunc(Number(amountMinor) || 0));
    const paidNow: number[] = [];
    const out = instalments.map(i => ({ ...i }));
    for (const i of out) {
        if (remaining <= 0) break;
        const gap = i.amountMinor - i.paidMinor;
        if (gap <= 0) { if (i.status !== 'paid') i.status = 'paid'; continue; }
        const take = Math.min(gap, remaining);
        i.paidMinor += take;
        remaining -= take;
        if (i.paidMinor >= i.amountMinor) { i.status = 'paid'; paidNow.push(i.n); }
    }
    return { instalments: out, appliedMinor: Math.max(0, Math.trunc(Number(amountMinor) || 0)) - remaining, remainderMinor: remaining, paidNow };
}

/**
 * Wind a refund back through the instalments, last paid first. Reopened
 * instalments become `due` (the dunning run re-marks overdue ones).
 */
export function reversePaymentFromInstalments(instalments: Instalment[], amountMinor: number): { instalments: Instalment[]; reversedMinor: number } {
    let remaining = Math.max(0, Math.trunc(Number(amountMinor) || 0));
    const out = instalments.map(i => ({ ...i }));
    for (let idx = out.length - 1; idx >= 0 && remaining > 0; idx--) {
        const i = out[idx];
        if (i.paidMinor <= 0) continue;
        const take = Math.min(i.paidMinor, remaining);
        i.paidMinor -= take;
        remaining -= take;
        if (i.paidMinor < i.amountMinor && i.status === 'paid') i.status = 'due';
    }
    return { instalments: out, reversedMinor: Math.max(0, Math.trunc(Number(amountMinor) || 0)) - remaining };
}

/**
 * Overdue marking for a plan: the next unpaid instalment is `overdue` once
 * its due day + grace days has passed (whole UTC days, like invoices).
 * Later unpaid instalments are never marked ahead of time; an instalment
 * that is no longer past due (date edited) goes back to `due`.
 */
export function markOverdueInstalments(instalments: Instalment[], graceDays: number, now: Date): { instalments: Instalment[]; newlyOverdue: number[]; overdue: Instalment | null } {
    const grace = Math.max(0, Math.trunc(Number(graceDays) || 0));
    const today = startOfUtcDay(now);
    const out = instalments.map(i => ({ ...i }));
    const newlyOverdue: number[] = [];
    let overdue: Instalment | null = null;
    for (const i of out) {
        if (i.status === 'paid' || i.paidMinor >= i.amountMinor) continue;
        const due = toDate(i.dueAt);
        const late = !!due && daysBetween(startOfUtcDay(due), today) > grace;
        if (late) {
            if (i.status !== 'overdue') { i.status = 'overdue'; newlyOverdue.push(i.n); }
            if (!overdue) overdue = i;
        } else if (i.status === 'overdue') {
            i.status = 'due';
        }
    }
    return { instalments: out, newlyOverdue, overdue };
}

/** Whole days an instalment is past its due day (0 when not yet due). */
export function instalmentDaysOverdue(instalment: Pick<Instalment, 'dueAt'>, now: Date): number {
    const due = toDate(instalment.dueAt);
    if (!due) return 0;
    return Math.max(0, Math.floor((startOfUtcDay(now).getTime() - startOfUtcDay(due).getTime()) / DAY_MS));
}

/** Plain-text schedule for emails: one line per instalment. */
export function describeSchedule(instalments: Instalment[], format: (minor: number) => string): string {
    return instalments
        .map(i => {
            const due = toDate(i.dueAt);
            const date = due ? due.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : i.dueAt;
            const state = i.status === 'paid' ? ' — paid' : i.paidMinor > 0 ? ` — ${format(i.paidMinor)} paid` : i.status === 'overdue' ? ' — overdue' : '';
            return `${i.n}. ${date}: ${format(i.amountMinor)}${state}`;
        })
        .join('\n');
}
