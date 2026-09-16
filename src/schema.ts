import { DbAdapter } from '@huloglobal/vendure-licence-sdk';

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
} as const;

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

let ensured = false;

export async function ensureBusinessCreditSchema(db: DbAdapter): Promise<void> {
    if (ensured) return;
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
    ensured = true;
}

/** For tests that recreate the database between runs. */
export function resetSchemaFlag(): void {
    ensured = false;
}
