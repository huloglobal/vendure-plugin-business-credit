// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { EvaluationState, LicenceStatus } from '@huloglobal/vendure-licence-sdk';

import type { BusinessCreditEmailOptions } from './dunning/email-layout';

/**
 * Runtime shared by every module of the plugin.
 *
 * The plugin class owns the options object and the licence state. Modules
 * never import the plugin class (that would create import cycles between
 * the payment handler, the crons and the plugin), so `BusinessCreditPlugin`
 * pushes what they need here from `init()` / `onApplicationBootstrap()`.
 * Tests call `configureBusinessCredit({ hasPremiumAccess: () => true })`.
 */

export interface SmtpOptions {
    host: string;
    port: number;
    user: string;
    pass: string;
    from: string;
}

export interface BusinessCreditPluginOptions {
    /** Public-facing host of the Vendure server (licence domain matching). */
    publicBaseUrl: string;
    /** Storefront base URL used in customer emails (pay links, statements).
     *  Per-channel overrides live in the channel config. */
    storefrontBaseUrl?: string;
    /** Storefront page that takes Vendure's password-reset token (`?token=…` is appended).
     *  The approval e-mail links to it when the approval created the customer's login, so a
     *  business that applied without registering can choose a password. Default `/password-reset`. */
    passwordResetPath?: string;
    /** JWT licence key from huloglobal.com. Without it the plugin runs in the
     *  FREE tier after the 14-day evaluation (see README → Tiers). */
    licenceKey?: string;
    /** SMTP for reminders, statements and decisions. Falls back to
     *  SMTP_SERVER / SMTP_PORT / SMTP_USER / SMTP_PASSWORD / SMTP_FROM env. */
    smtp?: SmtpOptions;
    /** Stripe webhook secret for `/business-credit/stripe-webhook` (card
     *  settlements). A per-channel `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>`
     *  env var overrides it. */
    stripeWebhookSecret?: string;
    /** How the customer e-mails look: accent colour (default `#155dfc`), logo URL and width,
     *  support address under the sign-off. The business name, reply-to and footer are per
     *  channel (Settings). */
    email?: BusinessCreditEmailOptions;
    /** Run the daily dunning / statements crons on this process. Default: worker only. */
    crons?: { enabled?: boolean; dailyAt?: string };
}

export interface BusinessCreditRuntime {
    getOptions: () => BusinessCreditPluginOptions;
    /** Licensed installs AND installs inside the 14-day evaluation get premium. */
    hasPremiumAccess: () => boolean;
    /** The verified licence (null before `init()` / when none is set). */
    getLicenceStatus: () => LicenceStatus | null;
    /** The server-anchored evaluation window, when the install runs one. */
    getEvalState: () => EvaluationState | null;
}

let runtime: BusinessCreditRuntime = {
    getOptions: () => ({ publicBaseUrl: 'http://localhost:3000' }),
    hasPremiumAccess: () => false,
    getLicenceStatus: () => null,
    getEvalState: () => null,
};

export function configureBusinessCredit(patch: Partial<BusinessCreditRuntime>): void {
    runtime = { ...runtime, ...patch };
}

export function getRuntime(): BusinessCreditRuntime {
    return runtime;
}

export function hasPremium(): boolean {
    return runtime.hasPremiumAccess();
}

export function getPluginOptions(): BusinessCreditPluginOptions {
    return runtime.getOptions();
}

/** Package short id (npm name without the scope) — pref namespace, buy URL, digest id. */
export const SHORT_ID = 'vendure-plugin-business-credit';
export const BUY_URL = `https://elite.charity/licence/buy/${SHORT_ID}`;

/** `paid` / `trial` / `free` exactly as `GET meta` reports it. */
export function effectiveTier(): 'paid' | 'trial' | 'free' {
    if (runtime.getLicenceStatus()?.valid) return 'paid';
    return runtime.getEvalState()?.active ? 'trial' : 'free';
}

const lockedNoted = new Set<string>();
/** One-time notice per feature when a premium path is hit without a licence. */
export function noteLocked(feature: string): void {
    if (lockedNoted.has(feature)) return;
    lockedNoted.add(feature);
    // eslint-disable-next-line no-console
    console.warn(`[@huloglobal/vendure-plugin-business-credit] ${feature} needs a licence — https://elite.charity/licence/buy/vendure-plugin-business-credit`);
}

/** Free features: accounts, limits + audit trail, Pay-on-Account handler +
 *  eligibility, invoices (order invoices and admin-raised invoices with
 *  lines), manual settlements + allocation, ledger, statements (view),
 *  storefront credit applications, a card pay link for ONE invoice (admin
 *  or storefront), the one-click manual reminder, admin-added company
 *  members. Premium: automatic reminders + dunning emails, late fees,
 *  auto-suspend, statement emails, CSV exports, card pay links covering
 *  several invoices and prepaid top-ups, invitations, auto-approval rules,
 *  storefront team management (account holders inviting colleagues),
 *  payment plans, the loyalty points programme (incl. redeeming points
 *  against an invoice and points on admin-raised invoices), the weekly
 *  e-mail report and the setup checklist. */
export const PREMIUM_FEATURES = [
    'dunning', 'late_fees', 'auto_suspend', 'statement_emails', 'payment_plans', 'card_pay_links', 'exports',
    'invitations', 'auto_approval', 'members', 'loyalty', 'weekly_report', 'setup_checklist',
] as const;
export type PremiumFeature = (typeof PREMIUM_FEATURES)[number];

const PREMIUM_FEATURE_LABELS: Record<PremiumFeature, string> = {
    dunning: 'Automatic reminders and dunning emails',
    late_fees: 'Automatic late fees',
    auto_suspend: 'Auto-suspend on overdue',
    statement_emails: 'Monthly statement emails',
    payment_plans: 'Payment plans',
    card_pay_links: 'Card pay links for several invoices at once and prepaid top-ups',
    exports: 'CSV exports',
    invitations: 'Credit invitations',
    auto_approval: 'Auto-approval rules',
    members: 'Storefront team management (account holders invite colleagues)',
    loyalty: 'Reward points programme (incl. points against invoices)',
    weekly_report: 'Weekly e-mail report',
    setup_checklist: 'Setup checklist',
};

/** Merchant-facing names of the first `n` premium features (banner, digest, widget). */
export function premiumFeatureLabels(n = 5): string[] {
    return PREMIUM_FEATURES.slice(0, n).map(f => PREMIUM_FEATURE_LABELS[f]);
}
