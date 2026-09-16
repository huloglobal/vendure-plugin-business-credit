import { NgModule } from '@angular/core';
import { SharedModule, addNavMenuItem } from '@vendure/admin-ui/core';

/**
 * Registers the "Business credit" entry in the admin nav. It sits in the
 * built-in "Sales" section (next to Orders and Customers) because that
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
    ],
})
export class BusinessCreditSharedModule {}
