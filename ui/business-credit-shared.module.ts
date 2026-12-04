// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { NgModule } from '@angular/core';
import { SharedModule, addNavMenuItem, registerDashboardWidget } from '@vendure/admin-ui/core';

/**
 * Registers the "Business credit" entry in the admin nav and the dashboard
 * widget (Dashboard → Add widget → Business Credit). The nav item sits in
 * the built-in "Sales" section (next to Orders and Customers) because that
 * section exists on every Vendure install — `addNavMenuItem` silently drops
 * an item whose section id is unknown. Hosts that group HULO plugins into
 * their own nav section can add a second link there pointing at
 * `/extensions/business-credit`.
 */
@NgModule({
    imports: [SharedModule],
    providers: [
        addNavMenuItem(
            {
                id: 'hulo-business-credit',
                label: 'Business credit',
                routerLink: ['/extensions/business-credit'],
                icon: 'credit-card',
                requiresPermission: 'ReadCustomer',
            },
            'sales',
        ),
        registerDashboardWidget('hulo-vendure-plugin-business-credit', {
            title: 'Business Credit',
            supportedWidths: [4, 6, 8],
            requiresPermissions: ['ReadCustomer'],
            loadComponent: () => import('./components/business-credit-widget.component').then(m => m.BusinessCreditWidgetComponent),
        }),
    ],
})
export class BusinessCreditSharedModule {}
