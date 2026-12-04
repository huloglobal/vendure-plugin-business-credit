// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { CustomerService, Injector, LanguageCode, Logger, Order, PaymentMethodEligibilityChecker, RequestContext } from '@vendure/core';

import { AccountsService } from './accounts.service';
import { decideCredit } from './credit-math';
import { formatMinor } from '../money';

const loggerCtx = 'BusinessCredit';

export const BUSINESS_CREDIT_ELIGIBILITY_CHECKER_CODE = 'business-credit-eligibility';

let accountsService: AccountsService | undefined;
let customerService: CustomerService | undefined;

/**
 * `business-credit-eligibility` — attach to the Pay-on-Account payment
 * method (Payment Methods → Eligibility checker). Offers the method only
 * when the signed-in customer has an ACTIVE account in this channel (their
 * own, or one they are a `buyer` member of — `viewer` members are not
 * eligible) with enough available credit for `order.totalWithTax` and no
 * overdue hold.
 * Otherwise returns the reason string Vendure exposes as
 * `eligiblePaymentMethods[].eligibilityMessage`.
 *
 * Purchase-order enforcement happens at payment time (the PO travels in
 * the `addPaymentToOrder` metadata), so it is not part of eligibility.
 */
export const businessCreditEligibilityChecker = new PaymentMethodEligibilityChecker({
    code: BUSINESS_CREDIT_ELIGIBILITY_CHECKER_CODE,
    description: [{ languageCode: LanguageCode.en, value: 'Business credit account eligibility' }],
    args: {
        minOrderMinor: {
            type: 'int',
            label: [{ languageCode: LanguageCode.en, value: 'Minimum order total (minor units)' }],
            description: [{ languageCode: LanguageCode.en, value: 'E.g. 5000 = 50.00. 0 = no minimum.' }],
            defaultValue: 0,
            ui: { component: 'number-form-input', min: 0, step: 1 },
        },
    },
    init(injector: Injector) {
        accountsService = injector.get(AccountsService);
        customerService = injector.get(CustomerService);
    },
    destroy() {
        accountsService = undefined;
        customerService = undefined;
    },
    check: async (ctx: RequestContext, order: Order, args): Promise<boolean | string> => {
        if (!accountsService) return 'Pay on account is temporarily unavailable.';
        if (!ctx.activeUserId) return 'Pay on account is available to signed-in business customers only.';
        const min = Number(args.minOrderMinor) || 0;
        if (min > 0 && order.totalWithTax < min) {
            return `Pay on account is available on orders of ${formatMinor(min, order.currencyCode)} or more.`;
        }
        try {
            let customerId = order.customer?.id;
            if (!customerId && customerService) customerId = (await customerService.findOneByUserId(ctx, ctx.activeUserId))?.id;
            if (!customerId) return 'Pay on account is available to signed-in business customers only.';
            const resolved = await accountsService.resolveAccountForCustomer(Number(ctx.channelId), Number(customerId));
            const availability = resolved ? accountsService.availabilityFor(resolved.account) : null;
            const decision = decideCredit(availability, order.totalWithTax, {
                requirePo: false, poProvided: true, orderCurrencyCode: order.currencyCode, role: resolved?.role ?? null,
            });
            return decision.ok ? true : (decision.message || 'Pay on account is not available for this order.');
        } catch (e: any) {
            Logger.error(`Business-credit eligibility check failed for order ${order.code}: ${e.message}`, loggerCtx);
            return 'Pay on account is temporarily unavailable.';
        }
    },
});
