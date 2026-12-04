// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';
import { dropEmptyLabelLines, renderKind } from './templates';

describe('empty optional values in e-mails', () => {
    it('leaves out "Requested credit limit:" when no limit was requested', () => {
        const { text } = renderKind('application_received', { customerName: 'Sam', businessName: 'Shop', creditLimit: '' } as any);
        expect(text).not.toMatch(/Requested credit limit/);
        expect(text).toMatch(/We will e-mail you as soon as a decision has been made/);
        expect(text).not.toMatch(/\n{3,}/);
    });
    it('keeps the line when a limit is known', () => {
        const { text } = renderKind('application_received', { customerName: 'Sam', businessName: 'Shop', creditLimit: '£5,000.00' } as any);
        expect(text).toMatch(/Requested credit limit: £5,000.00/);
    });
    it('never drops prose lines that end in a colon or lines with literal text', () => {
        const body = 'Your invoices are here:\n{{url}}\nAmount: {{amount}} today\nPO: {{po}}';
        expect(dropEmptyLabelLines(body, { url: '', amount: '', po: '' } as any)).toBe('Your invoices are here:\n{{url}}\nAmount: {{amount}} today');
    });
});
