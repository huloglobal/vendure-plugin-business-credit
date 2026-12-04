// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Module A — accounts, limits, applications, Pay-on-Account handler and
 * eligibility checker, admin + storefront REST, audit events.
 *
 * Names that Module B also exports (`agingBuckets`, `OPEN_INVOICE_STATUSES`,
 * `InvoiceRow`, `Paged`, `AgingBuckets`) are deliberately not re-exported
 * under those names here, so `export *` from both modules in the package
 * barrel stays unambiguous; import them from `./accounts/credit-math` /
 * `./accounts/types` directly, or use the aliased type names below.
 */
export { AccountsService } from './accounts.service';
export { ConfigService } from './config.service';
export { AccountsController } from './accounts.controller';
export { ShopAccountsController } from './shop-accounts.controller';
export { businessCreditPaymentHandler, BUSINESS_CREDIT_HANDLER_CODE } from './payment.handler';
export { businessCreditEligibilityChecker, BUSINESS_CREDIT_ELIGIBILITY_CHECKER_CODE } from './eligibility.checker';
export { BusinessCreditEvent, PUBLISHED_EVENT_TYPES, writeEventRow } from './events';
export {
    computeAvailability, decideCredit, summariseInvoices, effectiveLimit, invoiceBalance, isInvoiceOverdue, daysPastDue,
    invoiceDueDate, formatInvoiceNumber, parseReminderSchedule, normaliseInvoiceLines, parseInvoiceLines, InvoiceLineError, MAX_INVOICE_LINES,
    OVERRIDABLE_CREDIT_REASONS,
} from './credit-math';
export type { InvoiceLike, InvoiceSummary, AvailabilityInput, DecideCreditOptions, InvoiceLine } from './credit-math';
export {
    evaluateAutoApproval, autoApprovalLimit, generateInvitationToken, isInvitationTokenShape, invitationExpiry, effectiveInvitationStatus,
    canAcceptInvitation, emailsMatch, maskEmail, buildAcceptUrl, addMonths, initialReviewAt, nextReviewAt, isReviewDue,
} from './rules';
export type {
    AutoApprovalRule, AutoApprovalFacts, AutoApprovalDecision, AutoApprovalReason, InvitationStateLike, InvitationAcceptCheck, InvitationAcceptReason,
} from './rules';
export { BusinessCreditError } from './types';
export type {
    ChannelConfig, ChannelConfigPatch, AccountRow, Availability, CreditDecision, CreditDecisionReason, LimitChangeRow, ApplicationRow,
    EventRow, ListAccountsParams, CreateAccountInput, UpdateAccountPatch, AdjustLimitInput, SubmitApplicationInput, ApproveApplicationInput,
    Dashboard, CustomerSearchRow, RaiseInvoiceInput,
    MemberRow, ResolvedAccount, AddMemberInput, InvitationRow, PublicInvitation, CreateInvitationInput, AcceptInvitationInput, ListInvitationsParams,
    InvoiceRow as AccountInvoiceRow, Paged as AccountsPaged, AgingBuckets as CreditAgingBuckets,
} from './types';
