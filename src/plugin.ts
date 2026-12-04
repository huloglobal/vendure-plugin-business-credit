// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { PluginCommonModule, RuntimeVendureConfig, Type, VendurePlugin, TransactionalConnection } from '@vendure/core';
import {
    fingerprintPublicKey, Heartbeat, LicenceStatus, RevocationChecker, UpdateChecker, verifyLicence,
    warnIfIncompatibleVendure, EvaluationClient, EvaluationState, LicenceStore, adapterFor,
} from '@huloglobal/vendure-licence-sdk';

import { BusinessCreditService, PLUGIN_ID } from './business-credit.service';
import { BusinessCreditLicenceController } from './licence.controller';
import { BusinessCreditPluginOptions, configureBusinessCredit } from './runtime';
import { businessCreditRawBodyMiddlewareRegistration } from './raw-body.middleware';
import {
    AccountsService, ConfigService, AccountsController, ShopAccountsController,
    businessCreditPaymentHandler, businessCreditEligibilityChecker,
} from './accounts';
import { SettlementsService, StatementsService, SettlementsController, ShopSettlementsController } from './settlements';
import { DunningService, DunningCron, MailerService, DunningController } from './dunning';
import { LoyaltyService, LoyaltyController, ShopLoyaltyController, LoyaltyCron } from './loyalty';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const PKG_VERSION: string = require('../package.json').version;
const PKG_NAME = '@huloglobal/vendure-plugin-business-credit';

export type { BusinessCreditPluginOptions } from './runtime';

const HULO_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoLmNM5UljRqe71drM6lR
Ba5vXrLOcV3GAHkYvnVFQSqdE0avrge/jsD7WdA6x8qQFNRugxQcxDJa2l0+C+BH
SbU9TimGwhA1yusHHfuz9LAXks5IQ48+2e6Pulh7iThXPJUnIKqKZUN5HhL79aaK
vrZKIgSfVhwE5PMPXWZ+Ij5IRf74PLIUn1Er75qhBXlDJ4vF8y8/3owURNC1XiUB
DGElwV/LYNoqAQei4oixe4EAxPGvFi11pgHiGuRxuWckA88y6ZHLt6urfAY9sCkj
kF+2dc2yS3j7lD+SYAaV5LQYYjePP1CYvxCZ7HHRKqthHopxY1hsK2tBtni3f7/c
UwIDAQAB
-----END PUBLIC KEY-----`;

const REVOCATION_URL = process.env.HULO_LICENCE_REVOCATION_URL
    || 'https://elite.charity/licence/revoked.json';

let cachedOptions: BusinessCreditPluginOptions = { publicBaseUrl: 'http://localhost:3000' };
export function getOptions(): BusinessCreditPluginOptions { return cachedOptions; }

/**
 * `@huloglobal/vendure-plugin-business-credit`
 *
 * Trade credit for Vendure B2B:
 *   • credit applications from the storefront, approved into accounts with a
 *     limit, net terms and an audit trail of every limit change
 *   • invoices raised by hand (lines, no order) that count against the limit
 *   • a `business-credit` Pay-on-Account payment handler + eligibility checker
 *     that raises an invoice with a due date the moment the order is placed
 *   • settlements by bank transfer, card (Stripe pay links + webhook), direct
 *     debit, cheque, cash, credit note or write-off, allocated oldest-first
 *   • statements with aging, reminders and dunning, late fees, auto-suspend
 *   • prepaid funds, multi-user company accounts, invitations, auto-approval,
 *     review dates, payment plans and a reward-points programme
 *   • an admin dashboard and a storefront REST API for "my account"
 *
 * @docsCategory Plugin
 * @category Plugin
 */
@VendurePlugin({
    imports: [PluginCommonModule],
    controllers: [
        BusinessCreditLicenceController,
        AccountsController, ShopAccountsController,
        SettlementsController, ShopSettlementsController,
        DunningController,
        LoyaltyController, ShopLoyaltyController,
    ],
    providers: [
        BusinessCreditService,
        ConfigService, AccountsService,
        SettlementsService, StatementsService,
        MailerService, DunningService, DunningCron,
        LoyaltyService, LoyaltyCron,
    ],
    compatibility: '>=3.5.0 <4.0.0',
    configuration: (config: RuntimeVendureConfig) => {
        const handlers = config.paymentOptions.paymentMethodHandlers;
        if (!handlers.some(h => h.code === businessCreditPaymentHandler.code)) handlers.push(businessCreditPaymentHandler);
        const checkers = config.paymentOptions.paymentMethodEligibilityCheckers || [];
        if (!checkers.some(c => c.code === businessCreditEligibilityChecker.code)) checkers.push(businessCreditEligibilityChecker);
        config.paymentOptions.paymentMethodEligibilityCheckers = checkers;
        config.apiOptions.middleware = [...(config.apiOptions.middleware || []), businessCreditRawBodyMiddlewareRegistration];
        return config;
    },
})
export class BusinessCreditPlugin {
    private static evalClientInternal: EvaluationClient | null = null;
    static getEvalState(): EvaluationState | null { return BusinessCreditPlugin.evalClientInternal?.getState() ?? null; }
    static getEvalInstanceId(): string | null { return BusinessCreditPlugin.evalClientInternal?.getInstanceId() ?? null; }

    static hasPremiumAccess(): boolean {
        if (BusinessCreditPlugin.licenceStatus?.valid) return true;
        return !!BusinessCreditPlugin.evalClientInternal?.getState()?.active;
    }
    static isLicensed(): boolean { return !!BusinessCreditPlugin.licenceStatus?.valid; }

    static startEvaluation(): void {
        if (!BusinessCreditPlugin.evalClientInternal) {
            BusinessCreditPlugin.evalClientInternal = new EvaluationClient({ packageName: PKG_NAME, packageVersion: PKG_VERSION, site: () => BusinessCreditPlugin.licenceHost || null });
            if (BusinessCreditPlugin.statsProvider) BusinessCreditPlugin.evalClientInternal.setStatsProvider(BusinessCreditPlugin.statsProvider);
            BusinessCreditPlugin.evalClientInternal.start();
        }
    }

    /** Anonymous 30-day usage aggregates (numbers only) carried by the evaluation
     *  ping and — so licensed installs keep reporting after purchase — the heartbeat. */
    private static statsProvider: (() => Promise<Record<string, number>>) | null = null;
    static setStatsProvider(fn: () => Promise<Record<string, number>>): void {
        BusinessCreditPlugin.statsProvider = fn;
        BusinessCreditPlugin.evalClientInternal?.setStatsProvider(fn);
        BusinessCreditPlugin.heartbeat?.setStatsProvider(fn);
    }

    private static licenceHost = '';
    /** The key now in force (env/init key, admin activation or purchase-claim
     *  install) — what the heartbeat reports the jti of; null = unlicensed. */
    private static activeLicenceKey: string | null = null;

    static activateRuntimeLicence(key: string): LicenceStatus {
        const status = verifyLicence({
            licenceKey: key, pluginId: PLUGIN_ID, host: BusinessCreditPlugin.licenceHost,
            publicKey: HULO_PUBLIC_KEY, revokedIds: BusinessCreditPlugin.revocation?.getRevokedIds(),
        });
        if (status.valid) {
            BusinessCreditPlugin.licenceStatus = status;
            BusinessCreditPlugin.activeLicenceKey = key;
            BusinessCreditPlugin.evalClientInternal?.stop();
        }
        return status;
    }

    static deactivateRuntimeLicence(): void {
        BusinessCreditPlugin.licenceStatus = {
            valid: false,
            message: 'No licence key configured. The plugin will run in the free tier.',
        } as LicenceStatus;
        BusinessCreditPlugin.activeLicenceKey = null;
        BusinessCreditPlugin.startEvaluation();
        BusinessCreditPlugin.evalClientInternal?.start();
    }

    constructor(private connection: TransactionalConnection, private service: BusinessCreditService) {}

    async onApplicationBootstrap() {
        BusinessCreditPlugin.setStatsProvider(() => this.service.evalStats());
        if (BusinessCreditPlugin.licenceStatus?.valid) return;
        try {
            const store = new LicenceStore((sql, params, opts) => adapterFor(this.connection.rawConnection).query(sql, params, opts));
            await store.ensureTable();
            const stored = await store.load(PLUGIN_ID);
            if (stored) {
                const st = BusinessCreditPlugin.activateRuntimeLicence(stored);
                // eslint-disable-next-line no-console
                if (st.valid) console.log(`[${PKG_NAME}] licence restored from admin activation — ${st.message}`);
            }
        } catch { /* store failures never affect boot */ }
    }

    private static revocation: RevocationChecker | null = null;
    private static updateChecker: UpdateChecker | null = null;
    private static heartbeat: Heartbeat | null = null;
    private static licenceStatus: LicenceStatus | null = null;

    static getUpdateChecker(): UpdateChecker | null { return BusinessCreditPlugin.updateChecker; }
    static getPackageVersion(): string { return PKG_VERSION; }
    static getPackageName(): string { return PKG_NAME; }
    static getLicenceStatus(): LicenceStatus | null { return BusinessCreditPlugin.licenceStatus; }

    static init(options: BusinessCreditPluginOptions): Type<BusinessCreditPlugin> {
        cachedOptions = { ...options };
        configureBusinessCredit({
            getOptions: () => cachedOptions,
            hasPremiumAccess: () => BusinessCreditPlugin.hasPremiumAccess(),
            getLicenceStatus: () => BusinessCreditPlugin.licenceStatus,
            getEvalState: () => BusinessCreditPlugin.getEvalState(),
        });
        warnIfIncompatibleVendure({
            pluginPackageName: PKG_NAME,
            pluginPackageVersion: PKG_VERSION,
            supportedRange: { min: '3.5.0', max: '4.0.0' },
        });
        if (!BusinessCreditPlugin.revocation) {
            BusinessCreditPlugin.revocation = new RevocationChecker(REVOCATION_URL);
            BusinessCreditPlugin.revocation.start();
        }
        if (!BusinessCreditPlugin.updateChecker) {
            BusinessCreditPlugin.updateChecker = new UpdateChecker(PKG_NAME, PKG_VERSION);
            BusinessCreditPlugin.updateChecker.start();
        }
        const host = (options.publicBaseUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        BusinessCreditPlugin.licenceHost = host;
        const status = verifyLicence({
            licenceKey: options.licenceKey,
            pluginId: PLUGIN_ID,
            host,
            publicKey: HULO_PUBLIC_KEY,
            revokedIds: BusinessCreditPlugin.revocation.getRevokedIds(),
        });
        BusinessCreditPlugin.licenceStatus = status;
        BusinessCreditPlugin.activeLicenceKey = status.valid ? options.licenceKey || null : null;
        if (!status.valid) {
            BusinessCreditPlugin.startEvaluation();
            // eslint-disable-next-line no-console
            console.warn(
                `[${PKG_NAME}] ${status.message}` +
                ` — Running in FREE tier after the 14-day evaluation: accounts, limits with audit trail, Pay-on-Account, invoices (incl. invoices raised by hand), manual settlements, ledger, statements,` +
                ` storefront applications, one-invoice card payment and one-click reminders stay on;` +
                ` automatic reminders and dunning, late fees, auto-suspend, statement emails, multi-invoice pay links and top-ups, exports, payment plans, loyalty, the weekly report and the setup checklist need a licence. Buy at https://elite.charity/licence/buy/${PLUGIN_ID}`,
            );
        }
        if (!BusinessCreditPlugin.heartbeat) {
            BusinessCreditPlugin.heartbeat = new Heartbeat({
                packageName: PKG_NAME,
                packageVersion: PKG_VERSION,
                licenceKey: options.licenceKey,
                // Follows admin activation / purchase-claim installs / deactivation,
                // so licensed installs keep reporting their jti (and usage stats).
                licenceKeyProvider: () => BusinessCreditPlugin.activeLicenceKey,
                publicKeyFingerprint: fingerprintPublicKey(HULO_PUBLIC_KEY),
            });
            BusinessCreditPlugin.heartbeat.start();
        }
        return BusinessCreditPlugin;
    }

    static uiExtensions = {
        extensionPath: __dirname + '/../ui',
        ngModules: [
            {
                type: 'lazy' as const,
                route: 'business-credit',
                ngModuleFileName: 'business-credit.module.ts',
                ngModuleName: 'BusinessCreditModule',
            },
            {
                type: 'shared' as const,
                ngModuleFileName: 'business-credit-shared.module.ts',
                ngModuleName: 'BusinessCreditSharedModule',
            },
        ],
    };
}
