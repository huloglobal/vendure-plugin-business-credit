// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { randomBytes } from 'crypto';

import { InvitationStatus } from '../schema';

/**
 * Pure rules of the 0.3.0 "credit customer platform" features — no DB, no
 * Nest — so they can be unit-tested: auto-approval of storefront
 * applications, invitation tokens / expiry / acceptance checks, review
 * dates and the e-mail masking used by the public invitation lookup.
 */

// ── Auto-approval ───────────────────────────────────────────────────────
export interface AutoApprovalRule {
    autoApproveEnabled: boolean;
    /** Cap on the limit granted by the rule. 0 = the rule cannot grant anything. */
    autoApproveMaxLimitMinor: number;
    autoApproveMinOrders: number;
    autoApproveMinSpendMinor: number;
    autoApproveRequireCompanyNumber: boolean;
    /** Used when the applicant did not request a specific limit. */
    defaultLimitMinor: number;
}

export interface AutoApprovalFacts {
    /** `hasPremium()` — auto-approval is a premium feature. */
    premium: boolean;
    companyNumber: string | null | undefined;
    /** Settled orders (PaymentSettled / Shipped / PartiallyShipped / Delivered) by this customer in this channel. */
    orderCount: number;
    /** Σ totalWithTax of those orders, minor units. */
    spendMinor: number;
    requestedLimitMinor: number;
}

export type AutoApprovalReason = 'disabled' | 'licence' | 'company_number' | 'min_orders' | 'min_spend' | 'no_limit';

export interface AutoApprovalDecision {
    eligible: boolean;
    reason?: AutoApprovalReason;
    /** `min(requested || defaultLimit, maxLimit)` — the limit the rule grants (0 when not eligible). */
    creditLimitMinor: number;
}

/** The limit an auto-approval would grant: the requested limit (or the channel default) capped at the rule's maximum. */
export function autoApprovalLimit(rule: Pick<AutoApprovalRule, 'autoApproveMaxLimitMinor' | 'defaultLimitMinor'>, requestedLimitMinor: number): number {
    const requested = Math.max(0, Math.round(Number(requestedLimitMinor) || 0));
    const wanted = requested > 0 ? requested : Math.max(0, Math.round(Number(rule.defaultLimitMinor) || 0));
    const cap = Math.max(0, Math.round(Number(rule.autoApproveMaxLimitMinor) || 0));
    return Math.min(wanted, cap);
}

/**
 * Evaluate the channel's auto-approval rule against what we know about
 * the applicant. Checks are ordered cheapest-first and the first failing
 * one is the reason. A rule whose cap (or the resulting limit) is 0 never
 * approves — an account with no credit would only confuse the customer.
 */
export function evaluateAutoApproval(rule: AutoApprovalRule, facts: AutoApprovalFacts): AutoApprovalDecision {
    const no = (reason: AutoApprovalReason): AutoApprovalDecision => ({ eligible: false, reason, creditLimitMinor: 0 });
    if (!rule.autoApproveEnabled) return no('disabled');
    if (!facts.premium) return no('licence');
    if (rule.autoApproveRequireCompanyNumber && !String(facts.companyNumber ?? '').trim()) return no('company_number');
    if (Number(facts.orderCount) < Math.max(0, Number(rule.autoApproveMinOrders) || 0)) return no('min_orders');
    if (Number(facts.spendMinor) < Math.max(0, Number(rule.autoApproveMinSpendMinor) || 0)) return no('min_spend');
    const creditLimitMinor = autoApprovalLimit(rule, facts.requestedLimitMinor);
    if (creditLimitMinor <= 0) return no('no_limit');
    return { eligible: true, creditLimitMinor };
}

// ── Invitations ─────────────────────────────────────────────────────────
/** 32 random bytes as 64 hex chars — fits the VARCHAR(64) token column exactly. */
export function generateInvitationToken(): string {
    return randomBytes(32).toString('hex');
}

/** Tokens are hex only; anything else is rejected before it reaches SQL. */
export function isInvitationTokenShape(token: unknown): token is string {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
}

/** `now + invitationDays` (at least 1 day, at most a year). */
export function invitationExpiry(now: Date, invitationDays: number): Date {
    const days = Math.min(365, Math.max(1, Math.floor(Number(invitationDays) || 14)));
    return new Date(now.getTime() + days * 86_400_000);
}

export interface InvitationStateLike {
    status: InvitationStatus | string;
    expiresAt: Date | string;
}

/** The status a caller should see: a `pending` row past `expiresAt` reads as `expired` even before the daily sweep runs. */
export function effectiveInvitationStatus(inv: InvitationStateLike, now: Date = new Date()): InvitationStatus {
    const status = String(inv.status) as InvitationStatus;
    if (status !== 'pending') return status;
    const exp = inv.expiresAt instanceof Date ? inv.expiresAt : new Date(String(inv.expiresAt));
    if (!Number.isNaN(exp.getTime()) && exp.getTime() <= now.getTime()) return 'expired';
    return 'pending';
}

export type InvitationAcceptReason = 'not_pending' | 'expired' | 'email_mismatch';

export interface InvitationAcceptCheck {
    ok: boolean;
    reason?: InvitationAcceptReason;
    /** The effective status that produced a `not_pending` / `expired` answer. */
    status: InvitationStatus;
}

/** Pending, not expired and addressed to this e-mail (case-insensitive, trimmed). */
export function canAcceptInvitation(inv: InvitationStateLike & { email: string }, acceptingEmail: string, now: Date = new Date()): InvitationAcceptCheck {
    const status = effectiveInvitationStatus(inv, now);
    if (status === 'expired') return { ok: false, reason: 'expired', status };
    if (status !== 'pending') return { ok: false, reason: 'not_pending', status };
    if (!emailsMatch(inv.email, acceptingEmail)) return { ok: false, reason: 'email_mismatch', status };
    return { ok: true, status };
}

export function emailsMatch(a: unknown, b: unknown): boolean {
    const x = String(a ?? '').trim().toLowerCase();
    const y = String(b ?? '').trim().toLowerCase();
    return !!x && x === y;
}

/**
 * `wayne@garrison.me.uk` → `wa***@garrison.me.uk`: enough for the invitee
 * to recognise the address on the public accept page, not enough for a
 * stranger holding the link to learn it.
 */
export function maskEmail(email: unknown): string {
    const s = String(email ?? '').trim();
    const at = s.lastIndexOf('@');
    if (at <= 0) return s ? '***' : '';
    const local = s.slice(0, at);
    const domain = s.slice(at);
    const keep = local.length <= 2 ? 1 : 2;
    return `${local.slice(0, keep)}***${domain}`;
}

/** `<storefrontBaseUrl>/account/credit/accept?token=…` (no double slashes). */
export function buildAcceptUrl(storefrontBaseUrl: string, token: string): string {
    return `${String(storefrontBaseUrl || '').replace(/\/+$/, '')}/account/credit/accept?token=${encodeURIComponent(token)}`;
}

// ── Reviews ─────────────────────────────────────────────────────────────
/** Calendar-month arithmetic that clamps to the last day of the target month (31 Jan + 1 → 28/29 Feb). */
export function addMonths(d: Date, months: number): Date {
    const m = Math.trunc(Number(months) || 0);
    const out = new Date(d.getTime());
    const day = out.getUTCDate();
    out.setUTCDate(1);
    out.setUTCMonth(out.getUTCMonth() + m);
    const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
    out.setUTCDate(Math.min(day, lastDay));
    return out;
}

/** First review date for a freshly approved account; `null` when reviews are switched off (0 months). */
export function initialReviewAt(now: Date, reviewEveryMonths: number): Date | null {
    const months = Math.max(0, Math.trunc(Number(reviewEveryMonths) || 0));
    return months > 0 ? addMonths(now, months) : null;
}

/**
 * After a review: `reviewAt += reviewEveryMonths`. When that would still
 * be in the past (the review was long overdue) the cycle restarts from
 * now, so a single review never leaves the account immediately due again.
 */
export function nextReviewAt(currentReviewAt: Date | string | null, now: Date, reviewEveryMonths: number): Date | null {
    const months = Math.max(0, Math.trunc(Number(reviewEveryMonths) || 0));
    if (months <= 0) return null;
    const cur = currentReviewAt ? new Date(currentReviewAt as any) : null;
    const base = cur && !Number.isNaN(cur.getTime()) ? cur : now;
    const next = addMonths(base, months);
    return next.getTime() > now.getTime() ? next : addMonths(now, months);
}

/** Due when a review date is set and has passed (closed accounts are never due). */
export function isReviewDue(reviewAt: Date | string | null, status: string, now: Date = new Date()): boolean {
    if (!reviewAt || status === 'closed') return false;
    const d = reviewAt instanceof Date ? reviewAt : new Date(String(reviewAt));
    return !Number.isNaN(d.getTime()) && d.getTime() <= now.getTime();
}

// ── Customers created by an approval ────────────────────────────────────
const NAME_TITLES = /^(mr|mrs|ms|miss|mx|dr|prof|sir|dame|lord|lady)\.?$/i;

/**
 * First and last name for a customer created from a credit application: the
 * contact name split at the first space ("Dave Jesse" → Dave / Jesse), a
 * leading title moved out ("Mr Dave Jesse" → title Mr, Dave / Jesse), else the
 * company name as the first name. One line, no control characters, at most
 * 255 characters each (Vendure's columns).
 */
export function customerNameParts(contactName: unknown, companyName: unknown): { title: string | null; firstName: string; lastName: string } {
    const clean = (v: unknown) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    let words = clean(contactName).split(' ').filter(Boolean);
    let title: string | null = null;
    if (words.length >= 3 && NAME_TITLES.test(words[0])) {
        title = words[0].slice(0, 255);
        words = words.slice(1);
    }
    if (!words.length) return { title: null, firstName: clean(companyName).slice(0, 255), lastName: '' };
    return { title, firstName: words[0].slice(0, 255), lastName: words.slice(1).join(' ').slice(0, 255) };
}

/** A plain `local@domain.tld` address — what a customer login can be opened for. */
export function isPlainEmailAddress(value: unknown): boolean {
    const s = String(value ?? '').trim();
    return s.length <= 191 && /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/.test(s);
}

/**
 * The storefront link where a customer created by an approval chooses their
 * password: the host's password-reset page with Vendure's one-time reset
 * token (`/password-reset?token=…` by default, as Vendure's storefronts and
 * its e-mail plugin use). Null without a storefront base or token.
 */
export function buildSetPasswordUrl(storefrontBaseUrl: string, token: string | null | undefined, path = '/password-reset'): string | null {
    const base = String(storefrontBaseUrl || '').replace(/\/+$/, '');
    if (!base || !/^https?:\/\//i.test(base) || !token) return null;
    const p = String(path || '/password-reset').trim();
    const rel = p.startsWith('/') ? p : `/${p}`;
    return `${base}${rel}${rel.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}
