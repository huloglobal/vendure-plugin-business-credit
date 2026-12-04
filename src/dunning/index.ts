// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Module C — reminders (instalment-aware for payment plans), late fees,
 * auto-suspend, statement emails, invitation expiry, review reminders and
 * the transactional customer emails. Registered by `src/plugin.ts`.
 */
export { DunningService, STOREFRONT_PATHS, REVIEW_DUE_REPEAT_DAYS, toDunningConfig } from './dunning.service';
export { DunningCron, DUNNING_DEFAULT_CRON } from './dunning.cron';
export type { DunningLastRun } from './dunning.cron';
export { MailerService } from './mailer.service';
export type { MailSender } from './mailer.service';
export { DunningController } from './dunning.controller';
export { DEFAULT_TEMPLATES, HEADINGS, MERCHANT_KINDS, renderHeading, renderHtml, renderKind, renderTemplate, sampleVars } from './templates';
export { DEFAULT_ACCENT, emailBranding, renderLayout, safeAccent, safeHttpUrl } from './email-layout';
export type { BusinessCreditEmailOptions, EmailBranding } from './email-layout';
export {
    cronExpressionForDailyAt, daysSinceDue, isOverdue, isStatementDay, lastMonthPeriod, lateFeeForPeriod, monthPeriod,
    parseSchedule, pickReminder, reminderDaysDue, reminderKindForDay,
} from './schedule';
export type { LateFee, LateFeeInput, ReminderKind, StatementPeriod } from './schedule';
export { EMAIL_KINDS, isEmailKind } from './types';
export type {
    DunningConfig, DunningReport, DunningSkipped, EmailKind, EmailTemplate, EmailVars, RenderedEmail, SendMailInput, SendMailResult,
} from './types';
