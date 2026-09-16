/**
 * Module B — settlements: money in, allocation, ledger, write-offs, fees,
 * refunds, Stripe pay links + webhook, statements, CSV exports.
 */
export { SettlementsService, OPEN_INVOICE_STATUSES } from './settlements.service';
export { StatementsService, monthlyPeriod, previousMonthPeriod, parsePeriodDate } from './statements.service';
export { SettlementsController } from './settlements.controller';
export { ShopSettlementsController } from './shop-settlements.controller';
export { allocateOldestFirst, allocateExplicit, reverseProportionally, AllocationError } from './allocation';
export type { AllocatableInvoice, AllocationResult } from './allocation';
export { agingBuckets, statementLines, daysOverdue, describeLedgerRow } from './aging';
export {
    buildCheckoutSessionParams, createCheckoutSession, parseBusinessCreditMetadata, resolveWebhookSecret, webhookSecretEnvName,
    toStripeAmount, fromStripeAmount, StripeRequestError,
} from './stripe-checkout';
export type { CheckoutInvoiceLine, StripeCheckoutSessionLike, FetchLike } from './stripe-checkout';
export * from './types';
