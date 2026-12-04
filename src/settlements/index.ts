// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Module B — settlements: money in, allocation, ledger, write-offs, fees,
 * refunds, Stripe pay links + webhook, statements, CSV exports, payment plans.
 */
export { SettlementsService, OPEN_INVOICE_STATUSES, mapPlanRow } from './settlements.service';
export { StatementsService, monthlyPeriod, previousMonthPeriod, parsePeriodDate, clampStatementPeriod, MAX_STATEMENT_DAYS } from './statements.service';
export { SettlementsController } from './settlements.controller';
export { ShopSettlementsController } from './shop-settlements.controller';
export { allocateOldestFirst, allocateExplicit, reverseProportionally, AllocationError } from './allocation';
export type { AllocatableInvoice, AllocationResult } from './allocation';
export { agingBuckets, statementLines, daysOverdue, describeLedgerRow } from './aging';
export {
    PlanError, buildInstalments, splitEqually, buildExplicit, parseInstalments, nextUnpaidInstalment, planProgress, applyPaymentToInstalments,
    reversePaymentFromInstalments, markOverdueInstalments, instalmentDaysOverdue, describeSchedule, MIN_INSTALMENTS, MAX_INSTALMENTS, DEFAULT_INTERVAL_DAYS,
} from './plans';
export type { PlanProgress } from './plans';
export {
    buildCheckoutSessionParams, createCheckoutSession, parseBusinessCreditMetadata, resolveWebhookSecret, webhookSecretEnvName,
    toStripeAmount, fromStripeAmount, StripeRequestError,
} from './stripe-checkout';
export type { CheckoutInvoiceLine, StripeCheckoutSessionLike, FetchLike } from './stripe-checkout';
export * from './types';
