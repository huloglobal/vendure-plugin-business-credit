// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import type { InvoiceLine } from './credit-math';
import { AccountStatus, ApplicationStatus, InvitationStatus, InvoiceStatus, MemberRole } from '../schema';
import { BUY_URL } from '../runtime';

export type { MemberRole, InvitationStatus };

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
        const body: Record<string, unknown> = { error: this.code, message: this.message, ...(this.extra || {}) };
        // A locked feature always says where the licence is bought.
        if (this.status === 402 || this.code === 'licence_required') body.buyUrl = BUY_URL;
        return body;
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
    // ── 0.3.0 ──
    /** Auto-approve storefront applications that pass the rule below (premium `auto_approval`). */
    autoApproveEnabled: boolean;
    /** Cap on an auto-approved limit; 0 = the rule never approves. */
    autoApproveMaxLimitMinor: number;
    autoApproveMinOrders: number;
    autoApproveMinSpendMinor: number;
    autoApproveRequireCompanyNumber: boolean;
    /** Credit-review cycle; 0 = no reviews. */
    reviewEveryMonths: number;
    /** Invitation links expire after this many days. */
    invitationDays: number;
    /** Customers may request a payment plan on an invoice (module P). */
    allowCustomerPlanRequests: boolean;
    /** Account owners may add/remove members from the storefront (premium `members`). */
    allowMemberManagement: boolean;
    // ── 0.9.0 ──
    /** What a £0.00 credit limit means in this channel. Off (default): prepaid funds only. On: no fixed
     *  limit — the account pays on account on its agreed terms with no cap; overdue invoices, suspension
     *  and the PO rule still hold orders back. */
    zeroLimitNoLimit: boolean;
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
    /** Next credit review (set on approval, moved on by `markReviewed`); null = reviews off. */
    reviewAt: string | null;
    reviewNote: string | null;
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
    /** Effective limit is 0 in a channel where that means no fixed limit (config `zeroLimitNoLimit`). */
    noLimit: boolean;
    overdueMinor: number;
    oldestOverdueDays: number;
    openInvoiceCount: number;
    /** `reviewAt` has passed (never for closed accounts). */
    reviewDue: boolean;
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
    /** Limit − exposure + funds, never negative. Not a cap when `noLimit` is true. */
    availableMinor: number;
    /** No fixed limit: the effective limit is 0 in a channel where a £0.00 limit means no limit
     *  (config `zeroLimitNoLimit`). Orders on account are not capped; everything else still applies. */
    noLimit: boolean;
    overdueMinor: number;
    oldestOverdueDays: number;
    /** True when any invoice is past due + grace (credit is on hold). */
    overdueHold: boolean;
    termsDays: number;
    graceDays: number;
    requirePurchaseOrder: boolean;
}

export type CreditDecisionReason =
    | 'no_account' | 'not_active' | 'suspended' | 'over_limit' | 'overdue_hold' | 'po_required' | 'currency_mismatch'
    /** The customer reaches the account as a `viewer` member — they may look but not buy. */
    | 'member_viewer';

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
    /** `order` (raised by Pay on Account) or `manual` (raised by an admin, no order). */
    source: 'order' | 'manual';
    /** Lines of an admin-raised invoice (null for order invoices). */
    lines: InvoiceLine[] | null;
    /** Whole days past `dueAt` (0 when not yet due). */
    daysOverdue: number;
    createdAt: string;
    updatedAt: string;
}

/** `POST /business-credit/accounts/:id/invoices` — an invoice raised by hand, with lines and no order. */
export interface RaiseInvoiceInput {
    lines: Array<{ description?: string; quantity?: number | string; unitPriceMinor?: number | string }>;
    purchaseOrder?: string | null;
    /** Payment terms for this invoice (default: the account's terms). */
    termsDays?: number | null;
    /** Internal note (not shown to the customer). */
    notes?: string | null;
    /** Raise it even when the account is over its limit, has overdue invoices or needs a PO (never when suspended or closed). */
    overrideLimit?: boolean;
    /** E-mail the invoice to the customer (default true). */
    sendEmail?: boolean;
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
    /** Only accounts whose credit review is due. */
    reviewDueOnly?: boolean;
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
    /** Accounts whose `reviewAt` has passed (not closed). */
    reviewsDue: number;
    /** Invitations still open (pending, unexpired). */
    pendingInvitations: number;
    /** Payment plans in `active` status. */
    activePlans: number;
    aging: AgingBuckets;
    topExposures: Array<{
        accountId: number; accountRef: string | null; companyName: string | null; customerName: string;
        customerEmail: string | null; exposureMinor: number; overdueMinor: number; creditLimitMinor: number;
        /** 0.9.0: £0.00 effective limit in a channel where that means no fixed limit. */
        noLimit: boolean;
        status: AccountStatus;
    }>;
    currencyCode: string;
    /** Loyalty programme figures for the channel (added by the controller; `null` when they could not be read). */
    loyalty?: Record<string, unknown> | null;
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

// ── 0.3.0: members ──────────────────────────────────────────────────────
export type MemberStatus = 'active' | 'pending';

/** A row of `business_credit_member` joined with the customer it names. The owner is `account.customerId`, not a row. */
export interface MemberRow {
    id: number;
    accountId: number;
    customerId: number;
    role: MemberRole;
    /** `pending` — invited by the account holder, not yet accepted (no access); `active` — in force. */
    status: MemberStatus;
    addedBy: string | null;
    createdAt: string;
    customerFirstName: string | null;
    customerLastName: string | null;
    customerName: string;
    customerEmail: string | null;
}

/** What `resolveAccountForCustomer` answers: the customer's own account (`owner`) or the one they are a member of. */
export interface ResolvedAccount {
    account: AccountRow;
    role: MemberRole;
    isOwner: boolean;
    /** The membership row id when `role !== 'owner'`. */
    memberId: number | null;
}

export interface AddMemberInput {
    customerId?: number | null;
    email?: string | null;
    /** `buyer` (may order on account) or `viewer` (read-only). Defaults to `buyer`. */
    role?: MemberRole | string | null;
}

/** A pending company-account invitation as the invited customer sees it. */
export interface MemberInvitation {
    id: number;
    accountId: number;
    accountRef: string | null;
    companyName: string | null;
    role: MemberRole;
    invitedBy: string | null;
    createdAt: string;
}

// ── 0.3.0: invitations ──────────────────────────────────────────────────
export interface InvitationRow {
    id: number;
    channelId: number;
    email: string;
    customerId: number | null;
    /** Only admins see the token (the customer receives it by e-mail as the accept link). */
    token: string;
    creditLimitMinor: number;
    termsDays: number;
    currencyCode: string;
    companyName: string | null;
    message: string | null;
    /** Stored status; a pending row past `expiresAt` is reported as `expired`. */
    status: InvitationStatus;
    expiresAt: string;
    acceptedAt: string | null;
    accountId: number | null;
    sentCount: number;
    lastSentAt: string | null;
    createdBy: string | null;
    createdAt: string;
    updatedAt: string;
    acceptUrl: string;
}

/** The unauthenticated shape behind `GET /business-credit/invitations/:token`. */
export interface PublicInvitation {
    status: InvitationStatus;
    /** Masked, e.g. `wa***@example.com`. */
    email: string;
    companyName: string | null;
    creditLimitMinor: number;
    /** 0.9.0: a £0.00 limit in a channel where that means no fixed limit. */
    noLimit: boolean;
    termsDays: number;
    currencyCode: string;
    message: string | null;
    expiresAt: string;
    businessName: string | null;
    channelId: number;
}

export interface CreateInvitationInput {
    email: string;
    creditLimitMinor: number;
    termsDays?: number | null;
    companyName?: string | null;
    message?: string | null;
    currencyCode?: string | null;
}

export interface AcceptInvitationInput {
    customerId: number;
    /** The signed-in customer's e-mail; must match the invitation (case-insensitive). */
    email: string;
}

export interface ListInvitationsParams {
    channelId?: number;
    status?: InvitationStatus | 'all';
    email?: string;
    page?: number;
    pageSize?: number;
}
