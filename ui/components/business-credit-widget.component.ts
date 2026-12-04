// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnInit } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { SharedModule } from '@vendure/admin-ui/core';

const API = '/business-credit';

/**
 * Dashboard widget (Dashboard → Add widget → Business Credit): three
 * last-7-days figures, the licence lifecycle notice when there is one, and
 * a link to the plugin page. Same REST base and auth as the main page.
 */
@Component({
    selector: 'hulo-business-credit-widget',
    standalone: true,
    imports: [SharedModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        <div class="bc-widget">
            <div class="bc-stats" *ngIf="data; else loading">
                <div class="bc-stat" *ngFor="let s of data.stats">
                    <div class="bc-num">{{ s.value }}</div>
                    <div class="bc-label">{{ s.label }}</div>
                </div>
            </div>
            <ng-template #loading><p class="bc-muted">{{ error || 'Loading…' }}</p></ng-template>
            <div class="bc-notice" *ngIf="data?.notice?.message">{{ data.notice.message }}</div>
            <div class="bc-foot">
                <span class="bc-muted" *ngIf="data && data.tier !== 'paid'">{{ data.tier === 'trial' ? 'Evaluation' : 'Free tier' }}</span>
                <a [routerLink]="data?.route || '/extensions/business-credit'">Open Business Credit →</a>
            </div>
        </div>
    `,
    styles: [`
        .bc-widget { display: flex; flex-direction: column; gap: 10px; min-height: 120px; }
        .bc-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 10px; }
        .bc-stat { padding: 10px 12px; border: 1px solid var(--color-weight-200, #e5e9f0); border-radius: 10px; }
        .bc-num { font-size: 22px; font-weight: 700; line-height: 1.1; }
        .bc-label { font-size: 12px; color: var(--color-weight-600, #64748b); margin-top: 4px; }
        .bc-notice { padding: 8px 12px; border-radius: 8px; font-size: 12.5px; background: #fffbeb; border: 1px solid #fcd34d; color: #92400e; }
        .bc-foot { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
        .bc-muted { font-size: 12.5px; color: var(--color-weight-600, #64748b); margin: 0; }
    `],
})
export class BusinessCreditWidgetComponent implements OnInit {
    data: { tier: string; notice: { kind: string; message: string; daysLeft: number } | null; stats: Array<{ label: string; value: string }>; route: string } | null = null;
    error = '';

    constructor(private http: HttpClient, private cdr: ChangeDetectorRef) {}

    ngOnInit() {
        this.http.get<any>(`${API}/widget`).subscribe({
            next: d => { this.data = d; this.cdr.markForCheck(); },
            error: e => { this.error = e?.status === 403 ? 'You do not have permission to see this.' : 'Could not load the figures.'; this.cdr.markForCheck(); },
        });
    }
}
