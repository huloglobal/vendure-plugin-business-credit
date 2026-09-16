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
    /** Extra per-kind variables (e.g. `reason`, `period`, `reference`). */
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
    /** Number of failures; the first 50 messages are in `errorDetails`. */
    errors: number;
    errorDetails: string[];
    skipped: DunningSkipped;
}
