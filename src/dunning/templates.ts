/**
 * Default email copy per kind and the `{{var}}` renderer. Copy is plain text
 * with blank-line paragraphs; `renderHtml` wraps the rendered text in a
 * mail-client-safe branded shell (business name header, footer).
 */

import { DunningConfig, EmailKind, EmailTemplate, EmailVars } from './types';

const SIGN_OFF = '\n\nKind regards,\n{{businessName}}';

export const DEFAULT_TEMPLATES: Record<EmailKind, EmailTemplate> = {
    reminder_before: {
        subject: 'Invoice {{invoiceNumber}} from {{businessName}} is due on {{dueDate}}',
        body:
            'Hi {{customerName}},\n\n' +
            'A friendly reminder that invoice {{invoiceNumber}} for {{amount}} is due for payment on {{dueDate}}.\n\n' +
            '{{instalmentLine}}\n\n' +
            'You can view and pay it here:\n{{payUrl}}\n\n' +
            '{{remittanceText}}\n\n' +
            'If you have already arranged payment, thank you — please ignore this email.' + SIGN_OFF,
    },
    reminder_due: {
        subject: 'Invoice {{invoiceNumber}} from {{businessName}} is due today',
        body:
            'Hi {{customerName}},\n\n' +
            'Invoice {{invoiceNumber}} for {{amount}} is due for payment today ({{dueDate}}).\n\n' +
            '{{instalmentLine}}\n\n' +
            'You can view and pay it here:\n{{payUrl}}\n\n' +
            '{{remittanceText}}\n\n' +
            'If payment is already on its way, thank you — please ignore this email.' + SIGN_OFF,
    },
    reminder_overdue: {
        subject: 'Overdue: invoice {{invoiceNumber}} from {{businessName}} ({{daysOverdue}} days)',
        body:
            'Hi {{customerName}},\n\n' +
            'Our records show that invoice {{invoiceNumber}} for {{amount}} was due on {{dueDate}} and is now {{daysOverdue}} days overdue.\n\n' +
            '{{instalmentLine}}\n\n' +
            'Please settle it as soon as possible to keep your credit account in good standing:\n{{payUrl}}\n\n' +
            '{{remittanceText}}\n\n' +
            'If you believe this is a mistake, or payment has already been made, please reply to this email so we can update our records.' + SIGN_OFF,
    },
    suspended: {
        subject: 'Your credit account with {{businessName}} has been suspended',
        body:
            'Hi {{customerName}},\n\n' +
            'Your credit account has been placed on hold because one or more invoices remain unpaid past their due date.\n\n' +
            'Reason: {{reason}}\n\n' +
            'Orders on account cannot be placed until the overdue balance is settled. You can see your open invoices and pay online here:\n{{statementUrl}}\n\n' +
            '{{remittanceText}}\n\n' +
            'Once payment has been received we will reactivate the account. Please reply to this email if you would like to discuss it.' + SIGN_OFF,
    },
    statement: {
        subject: 'Your statement of account from {{businessName}} — {{period}}',
        body:
            'Hi {{customerName}},\n\n' +
            'Please find below your statement of account for {{period}}.\n\n' +
            'Closing balance: {{amount}}\n' +
            'Credit limit: {{creditLimit}} · Available credit: {{availableCredit}}\n\n' +
            'You can view your invoices and pay online at any time here:\n{{statementUrl}}\n\n' +
            '{{remittanceText}}' + SIGN_OFF,
    },
    application_received: {
        subject: 'We have received your credit account application',
        body:
            'Hi {{customerName}},\n\n' +
            'Thank you for applying for a credit account with {{businessName}}. We have received your application and will review it shortly.\n\n' +
            'Requested credit limit: {{creditLimit}}\n\n' +
            'We will email you as soon as a decision has been made. Please reply to this email if you have any questions in the meantime.' + SIGN_OFF,
    },
    application_approved: {
        subject: 'Your credit account with {{businessName}} has been approved',
        body:
            'Hi {{customerName}},\n\n' +
            'Good news — your credit account application has been approved.\n\n' +
            'Credit limit: {{creditLimit}}\n' +
            'Payment terms: {{termsDays}} days\n\n' +
            'You can now choose "Pay on account" at checkout. Your invoices and statements are available here:\n{{statementUrl}}\n\n' +
            '{{note}}' + SIGN_OFF,
    },
    application_rejected: {
        subject: 'Your credit account application with {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            'Thank you for applying for a credit account with {{businessName}}. Unfortunately we are unable to offer a credit account at this time.\n\n' +
            '{{note}}\n\n' +
            'You are of course welcome to keep ordering with our other payment methods, and to apply again in the future. Please reply to this email if you would like to discuss this.' + SIGN_OFF,
    },
    invoice_issued: {
        subject: 'Invoice {{invoiceNumber}} from {{businessName}} — due {{dueDate}}',
        body:
            'Hi {{customerName}},\n\n' +
            '{{invoiceIntro}}\n\n' +
            '{{lineItems}}\n\n' +
            'Invoice number: {{invoiceNumber}}\n' +
            'Amount: {{amount}}\n' +
            'Due date: {{dueDate}}\n' +
            '{{purchaseOrderLine}}\n' +
            'Available credit now: {{availableCredit}} (limit {{creditLimit}})\n\n' +
            'View and pay online:\n{{payUrl}}\n\n' +
            '{{remittanceText}}' + SIGN_OFF,
    },
    settlement_received: {
        subject: 'Payment received — thank you, from {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            'We have received your payment of {{amount}}{{reference}} and applied it to your account.\n\n' +
            '{{allocationLines}}\n' +
            'Available credit: {{availableCredit}} (limit {{creditLimit}})\n\n' +
            'Your up-to-date statement is here:\n{{statementUrl}}' + SIGN_OFF,
    },
    // ── 0.3.0 ──────────────────────────────────────────────────────────
    invitation: {
        subject: '{{businessName}} has invited you to open a credit account',
        body:
            'Hi {{customerName}},\n\n' +
            '{{businessName}} would like to offer {{companyName}} a trade credit account so you can order now and pay later on invoice.\n\n' +
            'Credit limit: {{creditLimit}}\n' +
            'Payment terms: {{termsDays}} days\n\n' +
            '{{message}}\n\n' +
            'Accept the invitation here (sign in or create an account with this email address first):\n{{acceptUrl}}\n\n' +
            'The invitation expires on {{expiresAt}}. If you were not expecting it you can simply ignore this email.' + SIGN_OFF,
    },
    invitation_accepted: {
        subject: 'Credit account invitation accepted: {{companyName}}',
        body:
            'Hi,\n\n' +
            '{{customerName}} <{{email}}> has accepted the credit account invitation for {{companyName}}.\n\n' +
            'Credit limit: {{creditLimit}}\n' +
            'Payment terms: {{termsDays}} days\n\n' +
            'The account is now active. Review it under Sales → Business credit → Accounts.' + SIGN_OFF,
    },
    member_added: {
        subject: 'You have been added to the {{companyName}} credit account at {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            'You have been added to the {{companyName}} trade credit account with {{businessName}} as a {{role}}.\n\n' +
            '{{roleLine}}\n\n' +
            'You can see the account, its invoices and statements here:\n{{accountUrl}}' + SIGN_OFF,
    },
    member_invited: {
        subject: '{{ownerName}} invited you to the {{companyName}} credit account at {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            '{{ownerName}} has asked to add you to the {{companyName}} trade credit account with {{businessName}} as a {{role}}.\n\n' +
            '{{roleLine}}\n\n' +
            'Nothing changes until you accept. Sign in and accept or decline the invitation here:\n{{accountUrl}}\n\n' +
            'If you do not know this company, decline it or simply ignore this e-mail.' + SIGN_OFF,
    },
    plan_created: {
        subject: 'Payment plan for invoice {{invoiceNumber}} from {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            'We have set up a payment plan for invoice {{invoiceNumber}}. The outstanding {{amount}} is now due in the following instalments:\n\n' +
            '{{scheduleLines}}\n\n' +
            '{{note}}\n\n' +
            'Each instalment can be paid from the invoice page:\n{{payUrl}}\n\n' +
            '{{remittanceText}}\n\n' +
            'Please keep to the dates above — a missed instalment puts the whole invoice back into arrears.' + SIGN_OFF,
    },
    plan_requested: {
        subject: 'Payment plan requested: invoice {{invoiceNumber}} ({{companyName}})',
        body:
            'Hi,\n\n' +
            '{{customerName}} ({{companyName}}) has asked for a payment plan on invoice {{invoiceNumber}}.\n\n' +
            'Outstanding: {{amount}}\n' +
            'Due date: {{dueDate}}\n' +
            'Requested instalments: {{instalments}}\n\n' +
            '{{message}}\n\n' +
            'Set one up (or decline) under Sales → Business credit → Invoices.' + SIGN_OFF,
    },
    review_due: {
        subject: 'Credit account review due: {{companyName}}',
        body:
            'Hi,\n\n' +
            'The periodic review of the credit account for {{companyName}} ({{customerName}}) was due on {{reviewDate}}.\n\n' +
            'Credit limit: {{creditLimit}}\n' +
            'Available credit: {{availableCredit}}\n' +
            'Payment terms: {{termsDays}} days\n\n' +
            '{{note}}\n\n' +
            'Open the account under Sales → Business credit → Accounts and mark it reviewed (or adjust the limit).' + SIGN_OFF,
    },
    tier_changed: {
        subject: 'You are now {{tier}} in {{programmeName}} at {{businessName}}',
        body:
            'Hi {{customerName}},\n\n' +
            'Thank you for your loyalty — you have reached the {{tier}} tier of {{programmeName}}.\n\n' +
            'Points balance: {{points}}\n\n' +
            'You can see your points and rewards here:\n{{accountUrl}}' + SIGN_OFF,
    },
};

/** Sample values used by the admin "preview" button. */
export function sampleVars(config: Pick<DunningConfig, 'businessName' | 'remittanceText' | 'currencyCode'>, base: string): EmailVars {
    return {
        customerName: 'Alex Example',
        businessName: config.businessName || 'our team',
        invoiceNumber: 'INV-000123',
        amount: '£1,234.56',
        dueDate: '30 September 2026',
        daysOverdue: '14',
        payUrl: `${base}/account/credit/invoices/123`,
        statementUrl: `${base}/account/credit`,
        remittanceText: config.remittanceText || 'Please pay by bank transfer quoting the invoice number.',
        creditLimit: '£10,000.00',
        availableCredit: '£6,500.00',
        reason: 'Invoice INV-000123 is 45 days overdue',
        period: 'August 2026',
        termsDays: '30',
        note: '',
        orderRef: ' EE-1042',
        invoiceIntro: 'Thank you for your order EE-1042. It has been charged to your credit account.',
        lineItems: '',
        purchaseOrderLine: 'Purchase order: PO-77812',
        reference: ' (ref BACS-9921)',
        allocationLines: 'Allocated to INV-000123: £1,234.56',
        instalmentLine: 'This is instalment 2 of 4 of your payment plan.',
        acceptUrl: `${base}/account/credit/accept?token=sample-token`,
        expiresAt: '30 September 2026',
        message: 'We look forward to working with you.',
        companyName: 'Example Trading Ltd',
        email: 'alex@example.com',
        role: 'buyer',
        roleLine: 'As a buyer you can place orders on account.',
        accountUrl: `${base}/account/credit`,
        scheduleLines: '1. 30 September 2026: £411.52\n2. 30 October 2026: £411.52\n3. 29 November 2026: £411.52',
        instalments: '3',
        reviewDate: '1 September 2026',
        programmeName: 'Reward points',
        tier: 'Silver',
        points: '2,150',
    };
}

/** `{{var}}` substitution; unknown variables render empty. */
export function renderTemplate(text: string, vars: Partial<EmailVars>): string {
    return String(text ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
        const v = (vars as any)[key];
        return v === null || v === undefined ? '' : String(v);
    });
}

/** Collapse the blank lines left by empty optional variables. */
export function tidyText(text: string): string {
    return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function renderKind(kind: EmailKind, vars: Partial<EmailVars>, overrides?: Partial<EmailTemplate>): { subject: string; text: string } {
    const tpl = DEFAULT_TEMPLATES[kind];
    const subject = renderTemplate(overrides?.subject || tpl.subject, vars).replace(/\s+/g, ' ').trim();
    const text = tidyText(renderTemplate(overrides?.body || tpl.body, vars));
    return { subject, text };
}

export function escapeHtml(s: unknown): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Bare URLs in the text become links in the HTML version. */
function linkify(escaped: string): string {
    return escaped.replace(/(https?:\/\/[^\s<]+)/g, (m) => `<a href="${m}" style="color:#1d4ed8">${m}</a>`);
}

/**
 * Simple branded HTML shell around an already-rendered plain-text body:
 * business name header, paragraphs, optional call-to-action button and the
 * configured footer.
 */
export function renderHtml(
    bodyText: string,
    config: Pick<DunningConfig, 'businessName' | 'emailFooter'>,
    opts: { ctaUrl?: string | null; ctaLabel?: string | null; extraHtml?: string | null } = {},
): string {
    const accent = '#1d4ed8';
    const paragraphs = tidyText(bodyText)
        .split(/\n{2,}/)
        .map(p => `<p style="margin:0 0 14px;line-height:1.6">${linkify(escapeHtml(p)).replace(/\n/g, '<br>')}</p>`)
        .join('');
    const cta = opts.ctaUrl
        ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:18px 0"><tr><td style="border-radius:8px;background:${accent}">
      <a href="${escapeHtml(opts.ctaUrl)}" style="display:inline-block;padding:13px 26px;color:#ffffff;text-decoration:none;font-weight:bold">${escapeHtml(opts.ctaLabel || 'View & pay online')} →</a>
    </td></tr></table>`
        : '';
    const name = config.businessName || '';
    return `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">
  <div style="background:${accent};padding:18px 28px">
    <span style="color:#ffffff;font-size:18px;font-weight:bold">${escapeHtml(name || 'Credit account')}</span>
  </div>
  <div style="padding:26px 28px">
    ${paragraphs}
    ${cta}
    ${opts.extraHtml || ''}
  </div>
  <div style="border-top:1px solid #e5e7eb;background:#f8fafc;padding:16px 28px;font-size:11.5px;color:#94a3b8;line-height:1.7">
    ${name ? `<strong style="color:#64748b">${escapeHtml(name)}</strong>` : ''}
    ${config.emailFooter ? `<br>${escapeHtml(config.emailFooter).replace(/\n/g, '<br>')}` : ''}
  </div>
</div>
</body></html>`;
}
