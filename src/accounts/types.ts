import { AccountStatus, ApplicationStatus, InvoiceStatus } from '../schema';

/**
 * Shared shapes of Module A. Every row type mirrors the column names in
 * `src/schema.ts`; dates are ISO strings on the way out, money is integer
 * minor units. Anything that is not a column is documented inline.
 */

/** Thrown by the services for expected failures; controllers map it to HTTP. */
export class BusinessCreditError extends Error {
    constructor(public status: number, public code: string, message?: string, public extra?: Record<string, unknown>) {
        super(message || code);
        this.name = 'BusinessCreditError';
    }
    toJSON(): Record<string, unknown> {
        return { error: this.code, message: this.message, ...(this.extra || {}) };
    }
}

export interface ChannelConfig {
    id: number;
    channelId: number;
    currencyCode: string;
    defaultTermsDays: number;
    defaultLimitMinor: number;
    graceDays: number;
    invoicePrefix: string;
    invoiceSequence: number;
    statementDay: number;
    statementEmails: boolean;
    /** Days relative to `dueAt`: negative = before, 0 = due day, positive = after. */
    reminderSchedule: number[];
    autoSuspendAfterDays: number | null;
    lateFeePercentMonthly: number | null;
    lateFeeGraceDays: number;
    requirePurchaseOrder: boolean;
    allowStorefrontApplications: boolean;
    cardSettlements: boolean;
    remittanceText: string | null;
    businessName: string | null;
    notifyEmail: string | null;
    replyTo: string | null;
    storefrontBaseUrl: string | null;
    emailFooter: string | null;
    createdAt: string;
    updatedAt: string;
}

/** Fields an admin may change through `updateConfig`. */
export type ChannelConfigPatch = Partial<Omit<ChannelConfig, 'id' | 'channelId' | 'invoiceSequence' | 'createdAt' | 'updatedAt'>>
    & { reminderSchedule?: number[] | string };

export interface AccountRow {
    id: number;
    channelId: number;
    customerId: number;
    status: AccountStatus;
    currencyCode: string;
    creditLimitMinor: number;
    tempLimitMinor: number | null;
    tempLimitExpiresAt: string | null;
    termsDays: number;
    graceDays: number;
    requirePurchaseOrder: boolean;
    companyName: string | null;
    companyNumber: string | null;
    vatNumber: string | null;
    billingEmail: string | null;
    accountRef: string | null;
    notes: string | null;
    holdReason: string | null;
    suspendedAt: string | null;
    approvedAt: string | null;
    approvedBy: string | null;
    closedAt: string | null;
    createdAt: string;
    updatedAt: string;
    // ── joined from `customer` ──
    customerFirstName: string | null;
    customerLastName: string | null;
    customerName: string;
    customerEmail: string | null;
    // ── enrichment (see AccountsService.enrich) ──
    /** Open + part-paid + overdue invoice balances incl. late fees. */
    exposureMinor: number;
    /** Unallocated money from completed settlements (customer credit). */
    creditBalanceMinor: number;
    effectiveLimitMinor: number;
    availableMinor: number;
    overdueMinor: number;
    oldestOverdueDays: number;
    openInvoiceCount: number;
}

export interface Availability {
    accountId: number;
    status: AccountStatus;
    currencyCode: string;
    creditLimitMinor: number;
    /** Temporary limit while unexpired, else the permanent limit. */
    effectiveLimitMinor: number;
    tempLimitMinor: number | null;
    tempLimitExpiresAt: string | null;
    exposureMinor: number;
    creditBalanceMinor: number;
    availableMinor: number;
    overdueMinor: number;
    oldestOverdueDays: number;
    /** True when any invoice is past due + grace (credit is on hold). */
    overdueHold: boolean;
    termsDays: number;
    graceDays: number;
    requirePurchaseOrder: boolean;
}

export type CreditDecisionReason =
    | 'no_account' | 'not_active' | 'suspended' | 'over_limit' | 'overdue_hold' | 'po_required' | 'currency_mismatch';

export interface CreditDecision {
    ok: boolean;
    reason?: CreditDecisionReason;
    /** Customer-facing explanation (safe to show in the storefront). */
    message?: string;
}

export interface LimitChangeRow {
    id: number;
    accountId: number;
    oldLimitMinor: number;
    newLimitMinor: number;
    kind: 'permanent' | 'temporary' | 'expired';
    expiresAt: string | null;
    reason: string | null;
    actorId: number | null;
    actorName: string | null;
    createdAt: string;
}

export interface ApplicationRow {
    id: number;
    channelId: number;
    customerId: number | null;
    email: string;
    companyName: string;
    companyNumber: string | null;
    vatNumber: string | null;
    contactName: string | null;
    phone: string | null;
    website: string | null;
    requestedLimitMinor: number;
    requestedTermsDays: number;
    currencyCode: string;
    tradingSince: string | null;
    tradeReferences: string | null;
    message: string | null;
    status: ApplicationStatus;
    decisionNote: string | null;
    decidedBy: string | null;
    decidedAt: string | null;
    accountId: number | null;
    ip: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface InvoiceRow {
    id: number;
    accountId: number;
    channelId: number;
    customerId: number;
    orderId: number | null;
    orderCode: string | null;
    invoiceNumber: string;
    currencyCode: string;
    amountMinor: number;
    paidMinor: number;
    lateFeeMinor: number;
    /** amount + lateFee − paid (never below 0). */
    balanceMinor: number;
    status: InvoiceStatus;
    issuedAt: string;
    dueAt: string;
    paidAt: string | null;
    purchaseOrder: string | null;
    remindersSent: number[];
    lastReminderAt: string | null;
    lastFeeAppliedAt: string | null;
    payLinkRef: string | null;
    notes: string | null;
    /** Whole days past `dueAt` (0 when not yet due). */
    daysOverdue: number;
    createdAt: string;
    updatedAt: string;
}

export interface EventRow {
    id: number;
    channelId: number;
    accountId: number | null;
    type: string;
    payload: Record<string, unknown> | null;
    actorName: string | null;
    createdAt: string;
}

export interface Paged<T> {
    items: T[];
    total: number;
    page: number;
    pageSize: number;
}

export interface ListAccountsParams {
    channelId?: number;
    status?: AccountStatus | 'all';
    search?: string;
    overdueOnly?: boolean;
    page?: number;
    pageSize?: number;
}

export interface CreateAccountInput {
    channelId: number;
    customerId: number;
    creditLimitMinor?: number;
    termsDays?: number;
    graceDays?: number;
    requirePurchaseOrder?: boolean;
    currencyCode?: string;
    companyName?: string | null;
    companyNumber?: string | null;
    vatNumber?: string | null;
    billingEmail?: string | null;
    notes?: string | null;
    /** Defaults to 'active' (manual admin creation). */
    status?: AccountStatus;
}

export interface UpdateAccountPatch {
    termsDays?: number;
    graceDays?: number;
    requirePurchaseOrder?: boolean;
    currencyCode?: string;
    companyName?: string | null;
    companyNumber?: string | null;
    vatNumber?: string | null;
    billingEmail?: string | null;
    notes?: string | null;
}

export interface AdjustLimitInput {
    newLimitMinor: number;
    kind: 'permanent' | 'temporary';
    /** Required for `temporary`; ISO string or Date. */
    expiresAt?: string | Date | null;
    reason?: string | null;
}

export interface SubmitApplicationInput {
    email?: string;
    companyName: string;
    companyNumber?: string | null;
    vatNumber?: string | null;
    contactName?: string | null;
    phone?: string | null;
    website?: string | null;
    requestedLimitMinor?: number;
    requestedTermsDays?: number;
    currencyCode?: string;
    tradingSince?: string | null;
    tradeReferences?: string | null;
    message?: string | null;
}

export interface ApproveApplicationInput {
    creditLimitMinor: number;
    termsDays?: number;
    note?: string | null;
}

export interface AgingBuckets {
    current: number;
    d1_30: number;
    d31_60: number;
    d61_90: number;
    d90plus: number;
}

export interface Dashboard {
    channelId: number | null;
    accountsByStatus: Record<AccountStatus, number>;
    totalAccounts: number;
    totalExposureMinor: number;
    totalOverdueMinor: number;
    creditBalanceHeldMinor: number;
    dueIn7Days: { count: number; amountMinor: number };
    openInvoiceCount: number;
    overdueInvoiceCount: number;
    pendingApplications: number;
    aging: AgingBuckets;
    topExposures: Array<{
        accountId: number; accountRef: string | null; companyName: string | null; customerName: string;
        customerEmail: string | null; exposureMinor: number; overdueMinor: number; creditLimitMinor: number; status: AccountStatus;
    }>;
    currencyCode: string;
}

export interface CustomerSearchRow {
    id: number;
    firstName: string;
    lastName: string;
    name: string;
    emailAddress: string;
    hasAccount: boolean;
    accountId: number | null;
    accountStatus: AccountStatus | null;
}
