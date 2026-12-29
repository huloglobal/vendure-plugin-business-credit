// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { DbAdapter } from '@huloglobal/vendure-licence-sdk';
import { Logger } from '@vendure/core';

/**
 * All tables of the plugin. One place, one owner, so every module shares the
 * same column names. DDL is written in the MySQL dialect the SDK adapter
 * translates for Postgres (ENUM → CHECK, AUTO_INCREMENT → SERIAL, inline
 * INDEX → CREATE INDEX). Additive changes only: new columns are added with
 * `addColumnIfMissing` so upgrades never need a migration.
 */

export const T = {
    config: 'business_credit_config',
    account: 'business_credit_account',
    application: 'business_credit_application',
    limitChange: 'business_credit_limit_change',
    invoice: 'business_credit_invoice',
    ledger: 'business_credit_ledger',
    settlement: 'business_credit_settlement',
    event: 'business_credit_event',
    invitation: 'business_credit_invitation',
    member: 'business_credit_member',
    plan: 'business_credit_plan',
    loyaltyConfig: 'business_credit_loyalty_config',
    loyaltyAccount: 'business_credit_loyalty_account',
    loyaltyTx: 'business_credit_loyalty_tx',
    /** One row per daily-run pass (0.4.0) — what the weekly report and the "Reminders sent (30d)" tile count. */
    dunningRun: 'bc_dunning_run',
} as const;

export const INVITATION_STATUSES = ['pending', 'accepted', 'expired', 'revoked'] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
export const MEMBER_ROLES = ['owner', 'buyer', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const PLAN_STATUSES = ['active', 'completed', 'cancelled', 'defaulted'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const LOYALTY_TX_KINDS = ['earn', 'redeem', 'release', 'adjust', 'expire', 'bonus', 'reversal'] as const;
export type LoyaltyTxKind = (typeof LOYALTY_TX_KINDS)[number];

export const ACCOUNT_STATUSES = ['pending', 'active', 'suspended', 'closed'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const APPLICATION_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

export const INVOICE_STATUSES = ['open', 'part_paid', 'paid', 'overdue', 'written_off', 'void'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const LEDGER_KINDS = ['charge', 'payment', 'credit_note', 'write_off', 'fee', 'adjustment', 'refund'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export const SETTLEMENT_METHODS = ['bank_transfer', 'card', 'direct_debit', 'cheque', 'cash', 'credit_note', 'write_off', 'other'] as const;
export type SettlementMethod = (typeof SETTLEMENT_METHODS)[number];

export const SETTLEMENT_STATUSES = ['pending', 'completed', 'failed', 'refunded'] as const;
export type SettlementStatus = (typeof SETTLEMENT_STATUSES)[number];

/** Connections (their cached adapters) whose schema has been checked: once per database, not once per process. */
let ensured = new WeakSet<DbAdapter>();

export async function ensureBusinessCreditSchema(db: DbAdapter): Promise<void> {
    if (ensured.has(db)) return;
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.config} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            defaultTermsDays INT NOT NULL DEFAULT 30,
            defaultLimitMinor BIGINT NOT NULL DEFAULT 0,
            graceDays INT NOT NULL DEFAULT 0,
            invoicePrefix VARCHAR(16) NOT NULL DEFAULT 'INV-',
            invoiceSequence INT NOT NULL DEFAULT 1,
            statementDay INT NOT NULL DEFAULT 1,
            statementEmails TINYINT NOT NULL DEFAULT 0,
            reminderSchedule VARCHAR(191) NOT NULL DEFAULT '[-3,0,7,14,30]',
            autoSuspendAfterDays INT NULL,
            lateFeePercentMonthly DECIMAL(6,3) NULL,
            lateFeeGraceDays INT NOT NULL DEFAULT 0,
            requirePurchaseOrder TINYINT NOT NULL DEFAULT 0,
            allowStorefrontApplications TINYINT NOT NULL DEFAULT 1,
            cardSettlements TINYINT NOT NULL DEFAULT 1,
            remittanceText TEXT NULL,
            businessName VARCHAR(191) NULL,
            notifyEmail VARCHAR(191) NULL,
            replyTo VARCHAR(191) NULL,
            storefrontBaseUrl VARCHAR(255) NULL,
            emailFooter TEXT NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bcc_channel (channelId)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.account} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            customerId INT NOT NULL,
            status ENUM('pending','active','suspended','closed') NOT NULL DEFAULT 'pending',
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            creditLimitMinor BIGINT NOT NULL DEFAULT 0,
            tempLimitMinor BIGINT NULL,
            tempLimitExpiresAt DATETIME(3) NULL,
            termsDays INT NOT NULL DEFAULT 30,
            graceDays INT NOT NULL DEFAULT 0,
            requirePurchaseOrder TINYINT NOT NULL DEFAULT 0,
            companyName VARCHAR(191) NULL,
            companyNumber VARCHAR(64) NULL,
            vatNumber VARCHAR(64) NULL,
            billingEmail VARCHAR(191) NULL,
            accountRef VARCHAR(32) NULL,
            notes TEXT NULL,
            holdReason VARCHAR(255) NULL,
            suspendedAt DATETIME(3) NULL,
            approvedAt DATETIME(3) NULL,
            approvedBy VARCHAR(191) NULL,
            closedAt DATETIME(3) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bca_channel_customer (channelId, customerId),
            INDEX idx_bca_status (status),
            INDEX idx_bca_ref (accountRef)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.application} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            customerId INT NULL,
            email VARCHAR(191) NOT NULL,
            companyName VARCHAR(191) NOT NULL,
            companyNumber VARCHAR(64) NULL,
            vatNumber VARCHAR(64) NULL,
            contactName VARCHAR(191) NULL,
            phone VARCHAR(64) NULL,
            website VARCHAR(191) NULL,
            requestedLimitMinor BIGINT NOT NULL DEFAULT 0,
            requestedTermsDays INT NOT NULL DEFAULT 30,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            tradingSince VARCHAR(32) NULL,
            tradeReferences TEXT NULL,
            message TEXT NULL,
            status ENUM('pending','approved','rejected','withdrawn') NOT NULL DEFAULT 'pending',
            decisionNote TEXT NULL,
            decidedBy VARCHAR(191) NULL,
            decidedAt DATETIME(3) NULL,
            accountId INT NULL,
            ip VARCHAR(64) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            INDEX idx_bcap_status (status),
            INDEX idx_bcap_customer (customerId),
            INDEX idx_bcap_email (email)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.limitChange} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            accountId INT NOT NULL,
            oldLimitMinor BIGINT NOT NULL,
            newLimitMinor BIGINT NOT NULL,
            kind ENUM('permanent','temporary','expired') NOT NULL DEFAULT 'permanent',
            expiresAt DATETIME(3) NULL,
            reason VARCHAR(500) NULL,
            actorId INT NULL,
            actorName VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            INDEX idx_bclc_account (accountId, createdAt)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.invoice} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            accountId INT NOT NULL,
            channelId INT NOT NULL,
            customerId INT NOT NULL,
            orderId INT NULL,
            orderCode VARCHAR(64) NULL,
            invoiceNumber VARCHAR(64) NOT NULL,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            amountMinor BIGINT NOT NULL,
            paidMinor BIGINT NOT NULL DEFAULT 0,
            lateFeeMinor BIGINT NOT NULL DEFAULT 0,
            status ENUM('open','part_paid','paid','overdue','written_off','void') NOT NULL DEFAULT 'open',
            issuedAt DATETIME(3) NOT NULL,
            dueAt DATETIME(3) NOT NULL,
            paidAt DATETIME(3) NULL,
            purchaseOrder VARCHAR(128) NULL,
            remindersSent VARCHAR(191) NOT NULL DEFAULT '[]',
            lastReminderAt DATETIME(3) NULL,
            lastFeeAppliedAt DATETIME(3) NULL,
            payLinkRef VARCHAR(191) NULL,
            notes TEXT NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bci_number (invoiceNumber),
            INDEX idx_bci_account_status (accountId, status),
            INDEX idx_bci_due (status, dueAt),
            INDEX idx_bci_order (orderId)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.ledger} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            accountId INT NOT NULL,
            channelId INT NOT NULL,
            kind ENUM('charge','payment','credit_note','write_off','fee','adjustment','refund') NOT NULL,
            amountMinor BIGINT NOT NULL,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            invoiceId INT NULL,
            settlementId INT NULL,
            orderId INT NULL,
            reference VARCHAR(191) NULL,
            note VARCHAR(500) NULL,
            actorId INT NULL,
            actorName VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            INDEX idx_bcl_account_created (accountId, createdAt),
            INDEX idx_bcl_invoice (invoiceId),
            INDEX idx_bcl_settlement (settlementId)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.settlement} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            accountId INT NOT NULL,
            channelId INT NOT NULL,
            method ENUM('bank_transfer','card','direct_debit','cheque','cash','credit_note','write_off','other') NOT NULL,
            status ENUM('pending','completed','failed','refunded') NOT NULL DEFAULT 'completed',
            amountMinor BIGINT NOT NULL,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            reference VARCHAR(191) NULL,
            providerRef VARCHAR(191) NULL,
            receivedAt DATETIME(3) NOT NULL,
            allocations TEXT NOT NULL,
            unallocatedMinor BIGINT NOT NULL DEFAULT 0,
            note VARCHAR(500) NULL,
            actorId INT NULL,
            actorName VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            INDEX idx_bcs_account_received (accountId, receivedAt),
            INDEX idx_bcs_provider (providerRef)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.event} (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            accountId INT NULL,
            type VARCHAR(64) NOT NULL,
            payload TEXT NULL,
            actorName VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            INDEX idx_bce_account_created (accountId, createdAt),
            INDEX idx_bce_type_created (type, createdAt)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.invitation} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            email VARCHAR(191) NOT NULL,
            customerId INT NULL,
            token VARCHAR(64) NOT NULL,
            creditLimitMinor BIGINT NOT NULL DEFAULT 0,
            termsDays INT NOT NULL DEFAULT 30,
            currencyCode VARCHAR(8) NOT NULL DEFAULT 'GBP',
            companyName VARCHAR(191) NULL,
            message TEXT NULL,
            status ENUM('pending','accepted','expired','revoked') NOT NULL DEFAULT 'pending',
            expiresAt DATETIME(3) NOT NULL,
            acceptedAt DATETIME(3) NULL,
            accountId INT NULL,
            sentCount INT NOT NULL DEFAULT 0,
            lastSentAt DATETIME(3) NULL,
            createdBy VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bcinv_token (token),
            INDEX idx_bcinv_email (email),
            INDEX idx_bcinv_status (status)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.member} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            accountId INT NOT NULL,
            customerId INT NOT NULL,
            role ENUM('owner','buyer','viewer') NOT NULL DEFAULT 'buyer',
            addedBy VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bcm_account_customer (accountId, customerId),
            INDEX idx_bcm_customer (customerId)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.plan} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            invoiceId INT NOT NULL,
            accountId INT NOT NULL,
            channelId INT NOT NULL,
            status ENUM('active','completed','cancelled','defaulted') NOT NULL DEFAULT 'active',
            instalments TEXT NOT NULL,
            note VARCHAR(500) NULL,
            createdBy VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            INDEX idx_bcp_invoice (invoiceId),
            INDEX idx_bcp_account_status (accountId, status)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.loyaltyConfig} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            enabled TINYINT NOT NULL DEFAULT 0,
            programmeName VARCHAR(64) NOT NULL DEFAULT 'Reward points',
            earnPointsPer100Minor DECIMAL(10,4) NOT NULL DEFAULT 1,
            redeemValueMinorPerPoint DECIMAL(10,4) NOT NULL DEFAULT 1,
            minRedeemPoints INT NOT NULL DEFAULT 100,
            maxRedeemPercent INT NOT NULL DEFAULT 50,
            expiryMonths INT NULL DEFAULT 12,
            signupBonusPoints INT NOT NULL DEFAULT 0,
            earnOnAccountOrders TINYINT NOT NULL DEFAULT 1,
            tiers TEXT NOT NULL DEFAULT ('[]'),
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bclc_channel (channelId)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.loyaltyAccount} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            channelId INT NOT NULL,
            customerId INT NOT NULL,
            balancePoints INT NOT NULL DEFAULT 0,
            lifetimePoints INT NOT NULL DEFAULT 0,
            tier VARCHAR(64) NULL,
            createdAt DATETIME(3) NOT NULL,
            updatedAt DATETIME(3) NOT NULL,
            UNIQUE INDEX uq_bcla_channel_customer (channelId, customerId),
            INDEX idx_bcla_lifetime (lifetimePoints)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.loyaltyTx} (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            loyaltyAccountId INT NOT NULL,
            channelId INT NOT NULL,
            customerId INT NOT NULL,
            kind ENUM('earn','redeem','release','adjust','expire','bonus','reversal') NOT NULL,
            points INT NOT NULL,
            orderId INT NULL,
            orderCode VARCHAR(64) NULL,
            surchargeId INT NULL,
            valueMinor BIGINT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'final',
            note VARCHAR(500) NULL,
            expiresAt DATETIME(3) NULL,
            actorName VARCHAR(191) NULL,
            createdAt DATETIME(3) NOT NULL,
            INDEX idx_bclt_account_created (loyaltyAccountId, createdAt),
            INDEX idx_bclt_order (orderId),
            INDEX idx_bclt_kind_status (kind, status)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS ${T.dunningRun} (
            id INT AUTO_INCREMENT PRIMARY KEY,
            day DATE NOT NULL,
            ranAt DATETIME(3) NOT NULL,
            remindersSent INT NOT NULL DEFAULT 0,
            feesApplied INT NOT NULL DEFAULT 0,
            suspended INT NOT NULL DEFAULT 0,
            statementsSent INT NOT NULL DEFAULT 0,
            markedOverdue INT NOT NULL DEFAULT 0,
            errors INT NOT NULL DEFAULT 0,
            INDEX idx_bcdr_ran (ranAt)
        )
    `);
    // Additive columns (0.3.0)
    await addColumnIfMissing(db, T.account, 'reviewAt', 'DATETIME(3) NULL');
    await addColumnIfMissing(db, T.account, 'reviewNote', 'VARCHAR(500) NULL');
    await addColumnIfMissing(db, T.config, 'autoApproveEnabled', 'TINYINT NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, T.config, 'autoApproveMaxLimitMinor', 'BIGINT NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, T.config, 'autoApproveMinOrders', 'INT NOT NULL DEFAULT 1');
    await addColumnIfMissing(db, T.config, 'autoApproveMinSpendMinor', 'BIGINT NOT NULL DEFAULT 0');
    await addColumnIfMissing(db, T.config, 'autoApproveRequireCompanyNumber', 'TINYINT NOT NULL DEFAULT 1');
    await addColumnIfMissing(db, T.config, 'reviewEveryMonths', 'INT NOT NULL DEFAULT 12');
    await addColumnIfMissing(db, T.config, 'invitationDays', 'INT NOT NULL DEFAULT 14');
    await addColumnIfMissing(db, T.config, 'allowCustomerPlanRequests', 'TINYINT NOT NULL DEFAULT 1');
    await addColumnIfMissing(db, T.config, 'allowMemberManagement', 'TINYINT NOT NULL DEFAULT 1');
    // 0.9.0: what a £0.00 credit limit means (0 = prepaid funds only, 1 = no fixed limit)
    await addColumnIfMissing(db, T.config, 'zeroLimitNoLimit', 'TINYINT NOT NULL DEFAULT 0');
    // 0.3.2
    await addColumnIfMissing(db, T.account, 'lastStatementPeriod', 'VARCHAR(7) NULL');
    await addIndexIfMissing(db, T.invoice, 'idx_bci_channel_issued', '(channelId, issuedAt)');
    await addIndexIfMissing(db, T.event, 'idx_bce_channel_created', '(channelId, createdAt)');
    await addIndexIfMissing(db, T.loyaltyTx, 'idx_bclt_channel_created', '(channelId, createdAt)');
    await addIndexIfMissing(db, T.settlement, 'uq_bcs_provider_ref', '(providerRef)', true);
    // 0.4.2 — a member added from the storefront is `pending` until they accept
    await addColumnIfMissing(db, T.member, 'status', "VARCHAR(16) NOT NULL DEFAULT 'active'");
    // 0.5.0 — admin-raised invoices carry their lines; loyalty rows can point at an invoice
    await addColumnIfMissing(db, T.invoice, 'lineItems', 'TEXT NULL');
    await addColumnIfMissing(db, T.loyaltyTx, 'invoiceId', 'INT NULL');
    await addIndexIfMissing(db, T.loyaltyTx, 'idx_bclt_invoice', '(invoiceId)');
    ensured.add(db);
}

/** Add an index when it does not exist yet. A unique index that cannot be
 *  built over existing duplicate rows is logged and skipped, never fatal. */
export async function addIndexIfMissing(db: DbAdapter, table: string, index: string, columns: string, unique = false): Promise<void> {
    const rows: any[] = db.dialect === 'postgres'
        ? await db.query(`SELECT COUNT(*) AS n FROM pg_indexes WHERE schemaname = current_schema() AND LOWER(tablename) = LOWER(?) AND LOWER(indexname) = LOWER(?)`, [table, index])
        : await db.query(`SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER(?) AND LOWER(index_name) = LOWER(?)`, [table, index]);
    if (Number(rows?.[0]?.n ?? rows?.[0]?.N ?? 0) > 0) return;
    try {
        await db.query(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${index} ON ${table} ${columns}`);
    } catch (e: any) {
        const msg = String(e?.message || '');
        if (/duplicate entry|could not create unique|already exists|duplicate key name/i.test(msg)) {
            if (!/already exists|duplicate key name/i.test(msg)) Logger.warn(`Could not create ${index} on ${table}: ${msg}`, 'BusinessCredit');
            return;
        }
        throw e;
    }
}

/** Add a column when it does not exist yet (MySQL/MariaDB + Postgres; unquoted
 *  identifiers are stored lower-case on Postgres, hence the LOWER()). */
export async function addColumnIfMissing(db: DbAdapter, table: string, column: string, ddl: string): Promise<void> {
    // Scope the lookup to THIS database: `information_schema.columns` spans every
    // database on the server, so a sibling database (staging next to production,
    // a second Vendure instance) that already has the column would otherwise hide
    // that this one does not — and the ALTER would be skipped for good.
    const scope = db.dialect === 'postgres'
        ? 'table_catalog = current_database() AND table_schema = current_schema()'
        : 'table_schema = DATABASE()';
    const rows: any[] = await db.query(
        `SELECT COUNT(*) AS n FROM information_schema.columns WHERE ${scope} AND LOWER(table_name) = LOWER(?) AND LOWER(column_name) = LOWER(?)`,
        [table, column],
    );
    const n = Number(rows?.[0]?.n ?? rows?.[0]?.N ?? 0);
    if (n > 0) return;
    try {
        await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    } catch (e: any) {
        if (!/duplicate|exists/i.test(String(e?.message || ''))) throw e;
    }
}

/** For tests that recreate the database between runs. */
export function resetSchemaFlag(): void {
    ensured = new WeakSet<DbAdapter>();
}
