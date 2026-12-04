// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import {
    addMonths, autoApprovalLimit, buildAcceptUrl, canAcceptInvitation, effectiveInvitationStatus, evaluateAutoApproval, generateInvitationToken,
    initialReviewAt, invitationExpiry, isInvitationTokenShape, isReviewDue, maskEmail, nextReviewAt,
} from './rules';

const rule = {
    autoApproveEnabled: true, autoApproveMaxLimitMinor: 100_000, autoApproveMinOrders: 3, autoApproveMinSpendMinor: 50_000,
    autoApproveRequireCompanyNumber: true, defaultLimitMinor: 25_000,
};
const good = { premium: true, companyNumber: '12345678', orderCount: 5, spendMinor: 120_000, requestedLimitMinor: 60_000 };

describe('evaluateAutoApproval', () => {
    it('approves when every threshold is met, at the requested limit', () => {
        expect(evaluateAutoApproval(rule, good)).toEqual({ eligible: true, creditLimitMinor: 60_000 });
    });
    it('caps the requested limit at the rule maximum', () => {
        expect(evaluateAutoApproval(rule, { ...good, requestedLimitMinor: 500_000 }).creditLimitMinor).toBe(100_000);
    });
    it('falls back to the channel default limit when nothing was requested', () => {
        expect(evaluateAutoApproval(rule, { ...good, requestedLimitMinor: 0 }).creditLimitMinor).toBe(25_000);
        expect(evaluateAutoApproval({ ...rule, defaultLimitMinor: 400_000 }, { ...good, requestedLimitMinor: 0 }).creditLimitMinor).toBe(100_000);
    });
    it('is off when disabled or unlicensed', () => {
        expect(evaluateAutoApproval({ ...rule, autoApproveEnabled: false }, good)).toMatchObject({ eligible: false, reason: 'disabled' });
        expect(evaluateAutoApproval(rule, { ...good, premium: false })).toMatchObject({ eligible: false, reason: 'licence' });
    });
    it('requires a company number only when the rule says so', () => {
        expect(evaluateAutoApproval(rule, { ...good, companyNumber: '  ' })).toMatchObject({ eligible: false, reason: 'company_number' });
        expect(evaluateAutoApproval(rule, { ...good, companyNumber: null })).toMatchObject({ eligible: false, reason: 'company_number' });
        expect(evaluateAutoApproval({ ...rule, autoApproveRequireCompanyNumber: false }, { ...good, companyNumber: null }).eligible).toBe(true);
    });
    it('checks order count then spend', () => {
        expect(evaluateAutoApproval(rule, { ...good, orderCount: 2 })).toMatchObject({ eligible: false, reason: 'min_orders' });
        expect(evaluateAutoApproval(rule, { ...good, orderCount: 3, spendMinor: 49_999 })).toMatchObject({ eligible: false, reason: 'min_spend' });
        expect(evaluateAutoApproval(rule, { ...good, orderCount: 3, spendMinor: 50_000 }).eligible).toBe(true);
    });
    it('never grants a zero limit', () => {
        expect(evaluateAutoApproval({ ...rule, autoApproveMaxLimitMinor: 0 }, good)).toMatchObject({ eligible: false, reason: 'no_limit' });
        expect(evaluateAutoApproval({ ...rule, defaultLimitMinor: 0 }, { ...good, requestedLimitMinor: 0 })).toMatchObject({ eligible: false, reason: 'no_limit' });
    });
    it('autoApprovalLimit rounds and floors negatives', () => {
        expect(autoApprovalLimit(rule, -5)).toBe(25_000);
        expect(autoApprovalLimit(rule, 100_000.4)).toBe(100_000);
    });
});

describe('invitation tokens and expiry', () => {
    it('generates 64-char hex tokens that are unique', () => {
        const a = generateInvitationToken();
        const b = generateInvitationToken();
        expect(a).toMatch(/^[0-9a-f]{64}$/);
        expect(a).not.toBe(b);
        expect(isInvitationTokenShape(a)).toBe(true);
        expect(isInvitationTokenShape(a.slice(1))).toBe(false);
        expect(isInvitationTokenShape("' OR 1=1 --")).toBe(false);
        expect(isInvitationTokenShape(undefined)).toBe(false);
    });
    it('expires after invitationDays, clamped to 1..365 days', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        expect(invitationExpiry(now, 14).toISOString()).toBe('2026-09-30T10:00:00.000Z');
        expect(invitationExpiry(now, 0).toISOString()).toBe('2026-09-30T10:00:00.000Z'); // 0 = unset → default 14
        expect(invitationExpiry(now, 1).toISOString()).toBe('2026-09-17T10:00:00.000Z');
        expect(invitationExpiry(now, 9999).getTime() - now.getTime()).toBe(365 * 86_400_000);
        expect(invitationExpiry(now, NaN).toISOString()).toBe('2026-09-30T10:00:00.000Z');
    });
    it('a pending invitation past expiresAt reads as expired', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        expect(effectiveInvitationStatus({ status: 'pending', expiresAt: '2026-09-17T00:00:00.000Z' }, now)).toBe('pending');
        expect(effectiveInvitationStatus({ status: 'pending', expiresAt: '2026-09-16T10:00:00.000Z' }, now)).toBe('expired');
        expect(effectiveInvitationStatus({ status: 'pending', expiresAt: new Date('2026-01-01') }, now)).toBe('expired');
        expect(effectiveInvitationStatus({ status: 'accepted', expiresAt: new Date('2026-01-01') }, now)).toBe('accepted');
        expect(effectiveInvitationStatus({ status: 'revoked', expiresAt: '2099-01-01' }, now)).toBe('revoked');
    });
    it('acceptance needs pending + unexpired + matching e-mail (case-insensitive)', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        const inv = { status: 'pending', expiresAt: '2026-09-30T00:00:00.000Z', email: 'Buyer@Example.com' };
        expect(canAcceptInvitation(inv, ' buyer@example.COM ', now)).toEqual({ ok: true, status: 'pending' });
        expect(canAcceptInvitation(inv, 'other@example.com', now)).toEqual({ ok: false, reason: 'email_mismatch', status: 'pending' });
        expect(canAcceptInvitation(inv, '', now)).toMatchObject({ ok: false, reason: 'email_mismatch' });
        expect(canAcceptInvitation({ ...inv, expiresAt: '2026-09-01' }, 'buyer@example.com', now)).toEqual({ ok: false, reason: 'expired', status: 'expired' });
        expect(canAcceptInvitation({ ...inv, status: 'revoked' }, 'buyer@example.com', now)).toEqual({ ok: false, reason: 'not_pending', status: 'revoked' });
        expect(canAcceptInvitation({ ...inv, status: 'accepted' }, 'buyer@example.com', now)).toMatchObject({ ok: false, reason: 'not_pending' });
    });
    it('masks e-mail for the public lookup', () => {
        expect(maskEmail('wayne@garrison.me.uk')).toBe('wa***@garrison.me.uk');
        expect(maskEmail('ab@x.io')).toBe('a***@x.io');
        expect(maskEmail('a@x.io')).toBe('a***@x.io');
        expect(maskEmail('nonsense')).toBe('***');
        expect(maskEmail('')).toBe('');
        expect(maskEmail(null)).toBe('');
    });
    it('builds the accept URL without double slashes and with an encoded token', () => {
        expect(buildAcceptUrl('https://shop.example.com/', 'abc')).toBe('https://shop.example.com/account/credit/accept?token=abc');
        expect(buildAcceptUrl('https://shop.example.com', 'a b')).toBe('https://shop.example.com/account/credit/accept?token=a%20b');
    });
});

describe('review dates', () => {
    it('addMonths clamps to month end', () => {
        expect(addMonths(new Date('2026-01-31T12:00:00.000Z'), 1).toISOString()).toBe('2026-02-28T12:00:00.000Z');
        expect(addMonths(new Date('2024-01-31T00:00:00.000Z'), 1).toISOString()).toBe('2024-02-29T00:00:00.000Z');
        expect(addMonths(new Date('2026-09-16T10:00:00.000Z'), 12).toISOString()).toBe('2027-09-16T10:00:00.000Z');
        expect(addMonths(new Date('2026-09-16T10:00:00.000Z'), -1).toISOString()).toBe('2026-08-16T10:00:00.000Z');
    });
    it('initialReviewAt is now + months, or null when reviews are off', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        expect(initialReviewAt(now, 12)?.toISOString()).toBe('2027-09-16T10:00:00.000Z');
        expect(initialReviewAt(now, 0)).toBeNull();
        expect(initialReviewAt(now, -3)).toBeNull();
    });
    it('nextReviewAt adds the cycle to the current date, restarting from now when overdue', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        expect(nextReviewAt('2026-09-10T00:00:00.000Z', now, 12)?.toISOString()).toBe('2027-09-10T00:00:00.000Z');
        expect(nextReviewAt('2024-01-01T00:00:00.000Z', now, 12)?.toISOString()).toBe('2027-09-16T10:00:00.000Z');
        expect(nextReviewAt(null, now, 6)?.toISOString()).toBe('2027-03-16T10:00:00.000Z');
        expect(nextReviewAt('2026-09-10T00:00:00.000Z', now, 0)).toBeNull();
    });
    it('isReviewDue', () => {
        const now = new Date('2026-09-16T10:00:00.000Z');
        expect(isReviewDue('2026-09-16T10:00:00.000Z', 'active', now)).toBe(true);
        expect(isReviewDue('2026-09-16T10:00:01.000Z', 'active', now)).toBe(false);
        expect(isReviewDue('2020-01-01', 'closed', now)).toBe(false);
        expect(isReviewDue('2020-01-01', 'suspended', now)).toBe(true);
        expect(isReviewDue(null, 'active', now)).toBe(false);
        expect(isReviewDue('garbage', 'active', now)).toBe(false);
    });
});
