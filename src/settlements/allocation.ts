// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { AllocationInput } from './types';

/**
 * Pure allocation maths. No DB, no dates beyond ordering.
 *
 * Invoices are described by their open balance (`amount + lateFee − paid`)
 * and due date; the caller passes only invoices that can still take money
 * (`open`, `part_paid`, `overdue`).
 */

export interface AllocatableInvoice {
    id: number;
    balanceMinor: number;
    dueAt: Date | string;
}

export interface AllocationResult {
    allocations: AllocationInput[];
    unallocatedMinor: number;
}

export class AllocationError extends Error {
    constructor(
        public readonly code:
            | 'invalid_amount' | 'unknown_invoice' | 'duplicate_invoice' | 'invalid_allocation_amount'
            | 'over_balance' | 'over_amount',
        message: string,
        public readonly invoiceId?: number,
    ) {
        super(message);
        this.name = 'AllocationError';
    }
}

function asTime(d: Date | string): number {
    const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
}

function assertMoney(amountMinor: number): number {
    if (!Number.isFinite(amountMinor) || !Number.isInteger(amountMinor) || amountMinor < 0) {
        throw new AllocationError('invalid_amount', 'Amount must be a non-negative integer in minor units');
    }
    return amountMinor;
}

/** Oldest due date first (ties by id), each invoice up to its balance; the remainder is unallocated credit. */
export function sortOldestFirst<T extends AllocatableInvoice>(invoices: T[]): T[] {
    return [...invoices].sort((a, b) => asTime(a.dueAt) - asTime(b.dueAt) || Number(a.id) - Number(b.id));
}

export function allocateOldestFirst(amountMinor: number, invoices: AllocatableInvoice[]): AllocationResult {
    let remaining = assertMoney(amountMinor);
    const allocations: AllocationInput[] = [];
    for (const inv of sortOldestFirst(invoices)) {
        if (remaining <= 0) break;
        const balance = Math.max(0, Math.floor(Number(inv.balanceMinor) || 0));
        if (balance <= 0) continue;
        const take = Math.min(remaining, balance);
        allocations.push({ invoiceId: Number(inv.id), amountMinor: take });
        remaining -= take;
    }
    return { allocations, unallocatedMinor: remaining };
}

/**
 * Validate an explicit allocation request against the invoices it may
 * touch. Every requested invoice must exist in `invoices`, appear once,
 * take a positive integer no larger than its balance, and the total must
 * not exceed `amountMinor`. Whatever is left over becomes unallocated credit.
 */
export function allocateExplicit(amountMinor: number, requested: AllocationInput[], invoices: AllocatableInvoice[]): AllocationResult {
    const amount = assertMoney(amountMinor);
    const byId = new Map<number, AllocatableInvoice>();
    for (const inv of invoices) byId.set(Number(inv.id), inv);
    const seen = new Set<number>();
    const allocations: AllocationInput[] = [];
    let sum = 0;
    for (const req of requested || []) {
        const invoiceId = Number(req?.invoiceId);
        const amt = Number(req?.amountMinor);
        if (!Number.isFinite(invoiceId) || !byId.has(invoiceId)) {
            throw new AllocationError('unknown_invoice', `Invoice ${req?.invoiceId} is not open on this account`, invoiceId);
        }
        if (seen.has(invoiceId)) {
            throw new AllocationError('duplicate_invoice', `Invoice ${invoiceId} listed twice`, invoiceId);
        }
        seen.add(invoiceId);
        if (!Number.isInteger(amt) || amt <= 0) {
            throw new AllocationError('invalid_allocation_amount', `Allocation for invoice ${invoiceId} must be a positive integer`, invoiceId);
        }
        const balance = Math.max(0, Math.floor(Number(byId.get(invoiceId)!.balanceMinor) || 0));
        if (amt > balance) {
            throw new AllocationError('over_balance', `Allocation ${amt} exceeds the balance ${balance} of invoice ${invoiceId}`, invoiceId);
        }
        sum += amt;
        if (sum > amount) {
            throw new AllocationError('over_amount', `Allocations total ${sum} exceeds the settlement amount ${amount}`);
        }
        allocations.push({ invoiceId, amountMinor: amt });
    }
    return { allocations, unallocatedMinor: amount - sum };
}

/**
 * Spread a reversal across existing allocations proportionally (largest
 * remainder rounding so the parts add up exactly). Returns the amount taken
 * from each entry, never more than that entry's own (unrefunded) amount.
 */
export function reverseProportionally(amountMinor: number, parts: Array<{ key: number; amountMinor: number }>): Array<{ key: number; amountMinor: number }> {
    const amount = assertMoney(amountMinor);
    const live = parts.filter(p => p.amountMinor > 0);
    const total = live.reduce((s, p) => s + p.amountMinor, 0);
    if (amount === 0 || total === 0) return [];
    if (amount >= total) return live.map(p => ({ key: p.key, amountMinor: p.amountMinor }));
    const raw = live.map(p => ({ key: p.key, exact: (amount * p.amountMinor) / total, cap: p.amountMinor }));
    const out = raw.map(r => ({ key: r.key, amountMinor: Math.min(r.cap, Math.floor(r.exact)), frac: r.exact - Math.floor(r.exact), cap: r.cap }));
    let assigned = out.reduce((s, r) => s + r.amountMinor, 0);
    for (const r of [...out].sort((a, b) => b.frac - a.frac)) {
        if (assigned >= amount) break;
        if (r.amountMinor < r.cap) { r.amountMinor += 1; assigned += 1; }
    }
    return out.filter(r => r.amountMinor > 0).map(r => ({ key: r.key, amountMinor: r.amountMinor }));
}
