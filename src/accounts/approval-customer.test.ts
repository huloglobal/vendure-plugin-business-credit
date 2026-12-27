// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { describe, expect, it } from 'vitest';

import { renderKind } from '../dunning/templates';
import { buildSetPasswordUrl, customerNameParts, isPlainEmailAddress } from './rules';

describe('customers created by an approval (applied without registering)', () => {
    it('splits the contact name into first and last name, moving a title out', () => {
        expect(customerNameParts('Dave Jesse', 'Flight Data Consulting')).toEqual({ title: null, firstName: 'Dave', lastName: 'Jesse' });
        expect(customerNameParts('  Mr  Dave   Jesse ', 'X')).toEqual({ title: 'Mr', firstName: 'Dave', lastName: 'Jesse' });
        expect(customerNameParts('Mary Ann van der Berg', 'X')).toEqual({ title: null, firstName: 'Mary', lastName: 'Ann van der Berg' });
        expect(customerNameParts('Dr Who', 'X')).toEqual({ title: null, firstName: 'Dr', lastName: 'Who' }); // two words: a name, not a title
        expect(customerNameParts('Cher', 'X')).toEqual({ title: null, firstName: 'Cher', lastName: '' });
        expect(customerNameParts('', 'Flight Data Consulting')).toEqual({ title: null, firstName: 'Flight Data Consulting', lastName: '' });
        expect(customerNameParts(null, null)).toEqual({ title: null, firstName: '', lastName: '' });
        expect(customerNameParts('Dave\nJesse Jr', 'X')).toEqual({ title: null, firstName: 'Dave', lastName: 'Jesse Jr' });
        expect(customerNameParts('A ' + 'b'.repeat(300), 'X').lastName).toHaveLength(255);
    });

    it('opens logins only for plain e-mail addresses', () => {
        expect(isPlainEmailAddress('dave.jesse@flightdataconsulting.com')).toBe(true);
        expect(isPlainEmailAddress('a+b@example.co.uk')).toBe(true);
        for (const bad of ['', 'nobody', 'a@b', 'a b@example.com', '<a@example.com>', 'a@example.com, b@example.com', `${'a'.repeat(190)}@example.com`]) {
            expect(isPlainEmailAddress(bad)).toBe(false);
        }
    });

    it('builds the set-password link on the storefront password-reset page', () => {
        expect(buildSetPasswordUrl('https://shop.example/', 'abc/+=')).toBe('https://shop.example/password-reset?token=abc%2F%2B%3D');
        expect(buildSetPasswordUrl('https://shop.example', 'tok', 'account/reset')).toBe('https://shop.example/account/reset?token=tok');
        expect(buildSetPasswordUrl('https://shop.example', 'tok', '/reset?src=credit')).toBe('https://shop.example/reset?src=credit&token=tok');
        expect(buildSetPasswordUrl('', 'tok')).toBeNull();
        expect(buildSetPasswordUrl('/relative', 'tok')).toBeNull();
        expect(buildSetPasswordUrl('https://shop.example', null)).toBeNull();
    });

    it('the approval e-mail carries the set-password paragraph only when given', () => {
        const vars = { customerName: 'Dave', businessName: 'Shop', creditLimit: '£5,000.00', termsDays: '30', statementUrl: 'https://shop.example/account/credit' } as any;
        const plain = renderKind('application_approved', vars).text;
        expect(plain).not.toMatch(/Choose a password/);
        expect(plain).not.toMatch(/\n{3,}/);
        expect(plain).toMatch(/Payment terms: 30 days\n\nYou can now choose "Pay on account" at checkout when you are signed in/);

        const withLink = renderKind('application_approved', {
            ...vars, passwordSetup: 'We have set up an account for you on our website with this e-mail address. Choose a password here to sign in:\nhttps://shop.example/password-reset?token=t',
        }).text;
        expect(withLink).toMatch(/Payment terms: 30 days\n\nWe have set up an account for you[^\n]*\nhttps:\/\/shop\.example\/password-reset\?token=t\n\nYou can now choose "Pay on account"/);
    });
});
