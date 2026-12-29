// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Types of the dunning module (reminders, late fees, auto-suspend,
 * statement emails and the transactional customer emails).
 */

export const EMAIL_KINDS = [
    'reminder_before',
    'reminder_due',
    'reminder_overdue',
    'suspended',
    'statement',
    'application_received',
    'application_approved',
    'application_rejected',
    'invoice_issued',
    'settlement_received',
    // 0.3.0 — credit customer platform
    'invitation',
    'invitation_accepted',
    'member_added',
    'member_invited',
    'plan_created',
    'plan_requested',
    'review_due',
    'tier_changed',
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

export function isEmailKind(value: unknown): value is EmailKind {
    return typeof value === 'string' && (EMAIL_KINDS as readonly string[]).includes(value);
}

/** Every `{{var}}` a template may use. Unknown keys render as ''. */
export interface EmailVars {
    customerName: string;
    businessName: string;
    invoiceNumber: string;
    amount: string;
    dueDate: string;
    daysOverdue: string;
    payUrl: string;
    statementUrl: string;
    remittanceText: string;
    creditLimit: string;
    availableCredit: string;
    /** Extra per-kind variables (e.g. `reason`, `period`, `reference`, `instalmentLine`,
     *  `acceptUrl`, `expiresAt`, `message`, `companyName`, `role`, `accountUrl`, `scheduleLines`,
     *  `programmeName`, `tier`, `points`, `email`, `reviewDate`, `passwordSetup`, `limitSuffix`). */
    [key: string]: string;
}

export interface EmailTemplate {
    subject: string;
    body: string;
}

/**
 * The slice of the per-channel config this module reads. Module A's
 * `ChannelConfig` is a superset; values are normalised through
 * `toDunningConfig()` so string/number/null variants from the DB all work.
 */
export interface DunningConfig {
    channelId: number;
    currencyCode: string;
    graceDays: number;
    reminderSchedule: number[];
    lateFeePercentMonthly: number | null;
    lateFeeGraceDays: number;
    autoSuspendAfterDays: number | null;
    statementDay: number;
    statementEmails: boolean;
    businessName: string | null;
    notifyEmail: string | null;
    replyTo: string | null;
    emailFooter: string | null;
    remittanceText: string | null;
    storefrontBaseUrl: string | null;
    /** A £0.00 limit means no fixed limit in this channel (e-mails say so instead of £0.00). */
    zeroLimitNoLimit?: boolean;
}

export interface SendMailInput {
    to: string;
    subject: string;
    text: string;
    html?: string;
    replyTo?: string | null;
    /** Display name in the From header (the channel's business name). */
    fromName?: string | null;
    cc?: string | null;
    channelId?: number | null;
}

export interface SendMailResult {
    ok: boolean;
    reason?: string;
}

/** A rendered email, as returned by `previewEmail`. */
export interface RenderedEmail {
    kind: EmailKind;
    subject: string;
    text: string;
    html: string;
}

/** Premium steps that were skipped because the install has no licence. */
export interface DunningSkipped {
    reminders: number;
    fees: number;
    suspensions: number;
    statements: number;
}

export interface DunningReport {
    /** ISO timestamp the run was evaluated at (`now`). */
    ranAt: string;
    durationMs: number;
    premium: boolean;
    /** Channels with at least one credit account. */
    channels: number;
    /** Unpaid invoices (open / part_paid / overdue) looked at. */
    scanned: number;
    markedOverdue: number;
    remindersSent: number;
    feesApplied: number;
    suspended: number;
    tempLimitsExpired: number;
    statementsSent: number;
    creditApplied: number;
    /** Pending invitations past their expiry that were marked `expired`. */
    invitationsExpired: number;
    /** Accounts whose `reviewAt` has passed and were flagged (`account.review_due`) on this run. */
    reviewsDue: number;
    /** Payment-plan instalments newly marked `overdue` on this run. */
    planInstalmentsOverdue: number;
    /** Number of failures; the first 50 messages are in `errorDetails`. */
    errors: number;
    errorDetails: string[];
    skipped: DunningSkipped;
}
