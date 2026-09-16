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
    /** Run the daily dunning / statements crons on this process. Default: worker only. */
    crons?: { enabled?: boolean; dailyAt?: string };
}

export interface BusinessCreditRuntime {
    getOptions: () => BusinessCreditPluginOptions;
    /** Licensed installs AND installs inside the 14-day evaluation get premium. */
    hasPremiumAccess: () => boolean;
}

let runtime: BusinessCreditRuntime = {
    getOptions: () => ({ publicBaseUrl: 'http://localhost:3000' }),
    hasPremiumAccess: () => false,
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

const lockedNoted = new Set<string>();
/** One-time notice per feature when a premium path is hit without a licence. */
export function noteLocked(feature: string): void {
    if (lockedNoted.has(feature)) return;
    lockedNoted.add(feature);
    // eslint-disable-next-line no-console
    console.warn(`[@huloglobal/vendure-plugin-business-credit] ${feature} needs a licence — https://elite.charity/licence/buy/vendure-plugin-business-credit`);
}

/** Free features: accounts, limits + audit trail, Pay-on-Account handler +
 *  eligibility, invoices, manual settlements + allocation, ledger, statements
 *  (view). Premium: card pay links (Stripe), reminders + dunning emails,
 *  late fees, auto-suspend, statement emails, CSV exports, credit applications
 *  from the storefront, invitations, auto-approval rules, multi-user accounts
 *  (members), payment plans, the loyalty points programme. */
export const PREMIUM_FEATURES = [
    'card_pay_links', 'dunning', 'late_fees', 'auto_suspend', 'statement_emails', 'exports', 'storefront_applications',
    'invitations', 'auto_approval', 'members', 'payment_plans', 'loyalty',
] as const;
export type PremiumFeature = (typeof PREMIUM_FEATURES)[number];
