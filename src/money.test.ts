// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { formatMinor } from './money';

describe('formatMinor', () => {
    it('formats two-decimal currencies from minor units', () => {
        expect(formatMinor(123456, 'GBP')).toBe('£1,234.56');
        expect(formatMinor(0, 'GBP')).toBe('£0.00');
        expect(formatMinor(-1999, 'EUR', 'en-GB')).toBe('-€19.99');
    });
    it('honours zero- and three-decimal currencies', () => {
        expect(formatMinor(1234, 'JPY')).toMatch(/^JP¥1,234$|^¥1,234$/);
        expect(formatMinor(1234567, 'KWD')).toMatch(/1,234\.567$/);
    });
    it('is stable across repeated calls (cached formatter)', () => {
        const a = formatMinor(5000, 'USD');
        for (let i = 0; i < 500; i++) expect(formatMinor(5000, 'USD')).toBe(a);
    });
    it('falls back for an unknown currency code', () => {
        expect(formatMinor(100, 'NOPE')).toMatch(/1\.00/);
    });
});
