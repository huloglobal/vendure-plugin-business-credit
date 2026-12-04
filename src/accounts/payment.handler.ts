// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import {
    CreatePaymentResult, CreateRefundResult, EntityHydrator, Injector, LanguageCode, Logger, PaymentMethodHandler, SettlePaymentResult,
} from '@vendure/core';

import { AccountsService } from './accounts.service';
import { ConfigService } from './config.service';
import { decideCredit } from './credit-math';
import { BusinessCreditError } from './types';

const loggerCtx = 'BusinessCredit';

export const BUSINESS_CREDIT_HANDLER_CODE = 'business-credit';

let accountsService: AccountsService | undefined;
let configService: ConfigService | undefined;
let hydrator: EntityHydrator | undefined;

/** Purchase order from the storefront's `addPaymentToOrder` metadata or an order custom field. */
function purchaseOrderFrom(metadata: any, order: any): string | null {
    const candidates = [metadata?.purchaseOrder, metadata?.public?.purchaseOrder, order?.customFields?.purchaseOrder, order?.customFields?.poNumber];
    for (const c of candidates) {
        const s = c == null ? '' : String(c).trim();
        if (s) return s.slice(0, 128);
    }
    return null;
}

/**
 * Pay on Account — the customer's credit account is the payment.
 *
 * Lifecycle:
 *   1. The storefront transitions the order to ArrangingPayment and calls
 *      `addPaymentToOrder({ method: '<code of the method using this handler>', metadata: { purchaseOrder?: '…' } })`.
 *   2. `createPayment` resolves the customer's account in the order's
 *      channel (`resolveAccountForCustomer`: their own, or one they are a
 *      member of — `viewer` members are declined `member_viewer`), runs
 *      `decideCredit` (role, state, currency, PO, overdue hold, limit) and
 *      on success raises the invoice with `dueAt = now + terms`.
 *      The payment is returned `Settled` so the order lands in
 *      `PaymentSettled` and the host fulfils as for any paid order. The
 *      invoice details travel in `metadata.public` — the only slice Vendure
 *      exposes to the Shop API — so the confirmation page can show them.
 *   3. A decline returns `Declined` with a customer-facing `errorMessage`
 *      and `metadata.public.reason`; the order stays in ArrangingPayment
 *      and the storefront offers another method.
 *   4. A refund in the admin is a credit note against the invoice
 *      (`createRefund`) — money is only returned if the invoice had already
 *      been paid, and then as account credit via a `credit_note` settlement.
 */
export const businessCreditPaymentHandler = new PaymentMethodHandler({
    code: BUSINESS_CREDIT_HANDLER_CODE,
    description: [{ languageCode: LanguageCode.en, value: 'Pay on Account (business credit)' }],
    args: {},

    init(injector: Injector) {
        accountsService = injector.get(AccountsService);
        configService = injector.get(ConfigService);
        hydrator = injector.get(EntityHydrator);
    },
    destroy() {
        accountsService = undefined;
        configService = undefined;
        hydrator = undefined;
    },

    createPayment: async (ctx, order, amount, _args, metadata): Promise<CreatePaymentResult> => {
        const declined = (reason: string, message: string, extra: Record<string, unknown> = {}): CreatePaymentResult => ({
            amount,
            state: 'Declined' as const,
            errorMessage: message,
            metadata: { reason, public: { reason, message, ...extra } },
        });
        if (!accountsService || !hydrator) return declined('not_ready', 'Pay on account is temporarily unavailable.');
        try {
            if (!order.customer) await hydrator.hydrate(ctx, order, { relations: ['customer'] });
            const customerId = order.customer?.id;
            if (!customerId) return declined('no_account', 'Pay on account is available to signed-in business customers only.');
            const channelId = Number(ctx.channelId);
            // Own account or a membership (buyer may order; viewer is declined by decideCredit).
            const resolved = await accountsService.resolveAccountForCustomer(channelId, Number(customerId));
            const account = resolved?.account ?? null;
            const purchaseOrder = purchaseOrderFrom(metadata, order);
            const decide = (availability: ReturnType<AccountsService['availabilityFor']> | null) => decideCredit(availability, amount, {
                requirePo: !!account?.requirePurchaseOrder,
                poProvided: !!purchaseOrder,
                orderCurrencyCode: order.currencyCode,
                role: resolved?.role ?? null,
            });
            if (!account) {
                const decision = decide(null);
                Logger.info(`Pay on account declined for order ${order.code}: ${decision.reason}`, loggerCtx);
                return declined(decision.reason || 'declined', decision.message || 'Pay on account is not available for this order.', {
                    availableMinor: 0, creditLimitMinor: 0, currencyCode: order.currencyCode,
                });
            }
            // The limit check and the invoice insert run under a per-account
            // lock with availability re-read inside it, so two orders placed
            // together cannot both squeeze through the last of the limit.
            const svc = accountsService;
            const outcome = await svc.withAccountLock(account.id, async () => {
                const fresh = await svc.availability(account.id);
                const decision = decide(fresh);
                if (!decision.ok) return { declined: decision, availability: fresh, invoice: null };
                const invoice = await svc.issueInvoiceForOrder(ctx, order, {
                    accountId: account.id, purchaseOrder, amountMinor: amount, actor: resolved?.isOwner ? 'customer' : `member:${customerId}`,
                });
                return { declined: null, availability: fresh, invoice };
            });
            if (outcome.declined || !outcome.invoice) {
                const decision = outcome.declined || { reason: 'declined', message: undefined };
                const availability = outcome.availability;
                Logger.info(`Pay on account declined for order ${order.code}: ${decision.reason}`, loggerCtx);
                return declined(decision.reason || 'declined', decision.message || 'Pay on account is not available for this order.', {
                    availableMinor: availability?.availableMinor ?? 0,
                    creditLimitMinor: availability?.effectiveLimitMinor ?? 0,
                    currencyCode: availability?.currencyCode ?? order.currencyCode,
                });
            }
            const invoice = outcome.invoice;
            let remittanceText: string | null = null;
            try { remittanceText = (await configService?.getConfig(channelId))?.remittanceText ?? null; } catch { /* optional */ }
            return {
                amount,
                state: 'Settled' as const,
                transactionId: invoice.invoiceNumber,
                metadata: {
                    invoiceId: invoice.id,
                    invoiceNumber: invoice.invoiceNumber,
                    accountId: account.id,
                    dueAt: invoice.dueAt,
                    termsDays: account.termsDays,
                    purchaseOrder,
                    placedByCustomerId: Number(customerId),
                    placedByRole: resolved?.role ?? 'owner',
                    public: {
                        invoiceNumber: invoice.invoiceNumber,
                        dueAt: invoice.dueAt,
                        termsDays: account.termsDays,
                        amountMinor: invoice.amountMinor,
                        currencyCode: invoice.currencyCode,
                        accountRef: account.accountRef,
                        purchaseOrder,
                        remittanceText,
                    },
                },
            };
        } catch (e: any) {
            Logger.error(`Pay on account failed for order ${order.code}: ${e.message}`, loggerCtx);
            if (e instanceof BusinessCreditError) return declined(e.code, e.message);
            return declined('error', 'Pay on account could not be completed. Please choose another payment method.');
        }
    },

    settlePayment: async (): Promise<SettlePaymentResult> => ({ success: true }),

    createRefund: async (ctx, input, amount, order, payment): Promise<CreateRefundResult> => {
        if (!accountsService) return { state: 'Failed' as const, metadata: { errorMessage: 'business-credit not initialised' } };
        try {
            const result = await accountsService.creditNoteForOrder(Number(order.id), amount, {
                reference: payment.transactionId || undefined,
                note: (input as any)?.reason ? String((input as any).reason).slice(0, 500) : `Refund of order ${order.code}`,
                actor: 'admin',
            });
            return {
                state: 'Settled' as const,
                transactionId: `CN-${result.ledgerId}`,
                metadata: {
                    invoiceId: result.invoice.id, invoiceNumber: result.invoice.invoiceNumber, creditedMinor: result.creditedMinor,
                    excessToCreditMinor: result.excessToCreditMinor, settlementId: result.settlementId, invoiceStatus: result.invoice.status,
                },
            };
        } catch (e: any) {
            Logger.error(`Credit note for order ${order.code} failed: ${e.message}`, loggerCtx);
            return { state: 'Failed' as const, metadata: { errorMessage: e.message } };
        }
    },
});
