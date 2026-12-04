// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { BusinessCreditService, STAT_LABELS, UsageStats } from './business-credit.service';
import { BusinessCreditError } from './accounts/types';
import { LoyaltyError } from './loyalty/types';
import { BUY_URL, configureBusinessCredit, effectiveTier, PREMIUM_FEATURES, premiumFeatureLabels, SHORT_ID } from './runtime';

const zero: UsageStats = {
    applicationsReceived: 0, accountsApproved: 0, invoicesIssued: 0, invoicedPence: 0,
    collectedPence: 0, remindersSent: 0, overdueRecoveredPence: 0, pointsIssued: 0,
};

describe('usage stats → digest rows', () => {
    it('keeps every key, in order, with the previous period as the delta base', () => {
        const rows = BusinessCreditService.digestStats({ ...zero, invoicesIssued: 4, collectedPence: 123_456 }, { ...zero, invoicesIssued: 2 });
        expect(rows.map(r => r.key)).toEqual(Object.keys(STAT_LABELS));
        const inv = rows.find(r => r.key === 'invoicesIssued')!;
        expect(inv).toMatchObject({ value: 4, previous: 2, format: 'count' });
        const col = rows.find(r => r.key === 'collectedPence')!;
        expect(col).toMatchObject({ value: 123_456, previous: 0, format: 'pence' });
    });

    it('headline shows only non-zero figures, money formatted in pounds', () => {
        const h = BusinessCreditService.headline({ ...zero, collectedPence: 123_456, remindersSent: 7 });
        expect(h).toEqual([
            { key: 'collectedPence', label: 'collected from credit customers', value: '£1,234.56' },
            { key: 'remindersSent', label: 'payment reminders sent', value: '7' },
        ]);
        expect(BusinessCreditService.headline(zero)).toEqual([]);
    });
});

describe('premium features + tier', () => {
    it('humanises the first five PREMIUM_FEATURES', () => {
        const labels = premiumFeatureLabels(5);
        expect(labels).toHaveLength(5);
        expect(PREMIUM_FEATURES.slice(0, 5)).toEqual(['dunning', 'late_fees', 'auto_suspend', 'statement_emails', 'payment_plans']);
        for (const l of labels) expect(l).not.toMatch(/_/);
    });

    it('0.5.0 tiers: storefront applications are free; weekly report and setup checklist are premium', () => {
        const list = PREMIUM_FEATURES as readonly string[];
        expect(list).not.toContain('storefront_applications');
        expect(list).toContain('weekly_report');
        expect(list).toContain('setup_checklist');
        expect(list).toContain('loyalty');
        // Admin-added company members are free; only storefront team management is licensed.
        expect(premiumFeatureLabels(PREMIUM_FEATURES.length).join(' | ')).toMatch(/Storefront team management/);
    });

    it('effectiveTier follows the licence, then the evaluation window', () => {
        configureBusinessCredit({ getLicenceStatus: () => null, getEvalState: () => null });
        expect(effectiveTier()).toBe('free');
        configureBusinessCredit({ getEvalState: () => ({ active: true, daysRemaining: 3, endsAt: null, source: 'server' }) });
        expect(effectiveTier()).toBe('trial');
        configureBusinessCredit({ getLicenceStatus: () => ({ valid: true, message: 'ok', payload: {} } as any) });
        expect(effectiveTier()).toBe('paid');
    });
});

describe('402 bodies carry the buy URL', () => {
    it('BusinessCreditError and LoyaltyError add buyUrl for licence_required', () => {
        expect(BUY_URL).toBe(`https://elite.charity/licence/buy/${SHORT_ID}`);
        const a = new BusinessCreditError(402, 'licence_required', 'Credit invitations need a licence', { feature: 'invitations' }).toJSON();
        expect(a).toMatchObject({ error: 'licence_required', feature: 'invitations', buyUrl: BUY_URL });
        const b = new LoyaltyError(402, 'licence_required', 'The loyalty programme needs a licence', { feature: 'loyalty' }).toJSON();
        expect(b.buyUrl).toBe(BUY_URL);
        const c = new BusinessCreditError(404, 'not_found', 'No such account').toJSON();
        expect(c.buyUrl).toBeUndefined();
    });
});
