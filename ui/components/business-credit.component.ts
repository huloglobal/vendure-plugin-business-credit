// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { NotificationService, ModalService, DataService } from '@vendure/admin-ui/core';

/** REST prefix shared with the plugin controllers. */
const API = '/business-credit';

type Tab = 'overview' | 'accounts' | 'applications' | 'invoices' | 'invitations' | 'settlements' | 'loyalty' | 'settings';
/** A list fetched less than this long ago is not fetched again when its tab is revisited. */
const LIST_TTL_MS = 30_000;
type Pane = 'summary' | 'team' | 'invoices' | 'ledger' | 'settle' | 'funds' | 'statement' | 'events';
type InvActionKind = 'write_off' | 'void' | 'fee' | 'plan';

interface ChannelOpt { id: number | string; code: string; }

const ACCOUNT_STATUSES: Array<{ key: string; label: string }> = [
    { key: 'pending', label: 'Pending' },
    { key: 'active', label: 'Active' },
    { key: 'suspended', label: 'Suspended' },
    { key: 'closed', label: 'Closed' },
];
const INVOICE_STATUSES: Array<{ key: string; label: string }> = [
    { key: 'open', label: 'Open' },
    { key: 'part_paid', label: 'Part paid' },
    { key: 'overdue', label: 'Overdue' },
    { key: 'paid', label: 'Paid' },
    { key: 'written_off', label: 'Written off' },
    { key: 'void', label: 'Void' },
];
const SETTLEMENT_METHODS: Array<{ key: string; label: string }> = [
    { key: 'bank_transfer', label: 'Bank transfer' },
    { key: 'card', label: 'Card' },
    { key: 'direct_debit', label: 'Direct debit' },
    { key: 'cheque', label: 'Cheque' },
    { key: 'cash', label: 'Cash' },
    { key: 'credit_note', label: 'Credit note' },
    { key: 'write_off', label: 'Write-off' },
    { key: 'other', label: 'Other' },
];
const EMAIL_KINDS: Array<{ key: string; label: string; premium: boolean }> = [
    { key: 'reminder_before', label: 'Reminder — before due', premium: true },
    { key: 'reminder_due', label: 'Reminder — due today', premium: true },
    { key: 'reminder_overdue', label: 'Reminder — overdue', premium: true },
    { key: 'suspended', label: 'Account suspended', premium: true },
    { key: 'statement', label: 'Monthly statement', premium: true },
    { key: 'application_received', label: 'Application received', premium: false },
    { key: 'application_approved', label: 'Application approved', premium: false },
    { key: 'application_rejected', label: 'Application rejected', premium: false },
    { key: 'invoice_issued', label: 'Invoice issued', premium: false },
    { key: 'settlement_received', label: 'Settlement received', premium: false },
    { key: 'invitation', label: 'Credit invitation', premium: true },
    { key: 'invitation_accepted', label: 'Invitation accepted (to you)', premium: true },
    { key: 'member_added', label: 'Team member added', premium: true },
    { key: 'member_invited', label: 'Team member invited (pending)', premium: true },
    { key: 'plan_created', label: 'Payment plan created', premium: true },
    { key: 'plan_requested', label: 'Payment plan requested (to you)', premium: true },
    { key: 'review_due', label: 'Account review due (to you)', premium: true },
    { key: 'tier_changed', label: 'Loyalty tier changed', premium: true },
];
const INVITATION_STATUSES: Array<{ key: string; label: string }> = [
    { key: 'pending', label: 'Pending' },
    { key: 'accepted', label: 'Accepted' },
    { key: 'expired', label: 'Expired' },
    { key: 'revoked', label: 'Revoked' },
];
const MEMBER_ROLES: Array<{ key: string; label: string; hint: string }> = [
    { key: 'buyer', label: 'Buyer', hint: 'can place orders on account and see invoices' },
    { key: 'viewer', label: 'Viewer', hint: 'can see invoices and statements but not order' },
    { key: 'owner', label: 'Owner', hint: 'full control, including the team' },
];
const PLAN_STATUSES: Array<{ key: string; label: string }> = [
    { key: 'active', label: 'Active' },
    { key: 'completed', label: 'Completed' },
    { key: 'cancelled', label: 'Cancelled' },
    { key: 'defaulted', label: 'Defaulted' },
];
const LOYALTY_TX_KINDS: Array<{ key: string; label: string }> = [
    { key: 'earn', label: 'Earned' },
    { key: 'bonus', label: 'Bonus' },
    { key: 'redeem', label: 'Redeemed' },
    { key: 'release', label: 'Released' },
    { key: 'adjust', label: 'Adjustment' },
    { key: 'expire', label: 'Expired' },
    { key: 'reversal', label: 'Reversed' },
];
const AGING_BUCKETS: Array<{ key: string; label: string }> = [
    { key: 'current', label: 'Not yet due' },
    { key: 'd1_30', label: '1–30 days' },
    { key: 'd31_60', label: '31–60 days' },
    { key: 'd61_90', label: '61–90 days' },
    { key: 'd90plus', label: '90+ days' },
];

@Component({
    selector: 'hulo-business-credit',
    changeDetection: ChangeDetectionStrategy.OnPush,
    standalone: false,
    template: `
        <!-- ── HULO brand hero ─────────────────────────────────────── -->
        <vdr-page-block>
            <div class="hulo-hero">
                <div class="hulo-hero-logo" aria-hidden="true">
                    <svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
                        <rect width="64" height="64" rx="14" fill="#0f1419"/>
                        <path d="M15 12 H41 L49 20 V52 H15 Z" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round"/>
                        <path d="M41 12 V20 H49" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="round"/>
                        <path d="M21 27 H37" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" opacity="0.55"/>
                        <path d="M21 33 H43" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" opacity="0.55"/>
                        <path d="M21 39 H33" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" opacity="0.55"/>
                        <circle cx="45" cy="44" r="11.5" fill="#0f1419" stroke="#f59e0b" stroke-width="2.6"/>
                        <path d="M39.5 48 L44 43.5 L46.5 46 L51 40.5" fill="none" stroke="#f59e0b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
                        <path d="M47.5 40.5 H51 V44" fill="none" stroke="#f59e0b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
                    </svg>
                </div>
                <div class="hulo-hero-text">
                    <h2 class="hulo-hero-title">Business credit</h2>
                    <p class="hulo-hero-sub">Trade credit for B2B customers: credit applications, invitations and auto-approval, per-customer limits with temporary increases, periodic reviews and a full audit trail, multi-user accounts, Pay-on-Account invoices with net terms and payment plans, settlements with automatic allocation, prepaid funds, statements with aging, reminders, late fees, auto-suspend and a loyalty points programme.</p>
                </div>
                <div class="hulo-hero-actions">
                    <button class="gbtn gbtn-hero" (click)="helpOpen = !helpOpen" [attr.aria-expanded]="helpOpen">
                        <clr-icon shape="help"></clr-icon> Help
                    </button>
                    <button class="gbtn gbtn-hero" (click)="reloadAll()" [disabled]="loading">
                        <clr-icon shape="refresh"></clr-icon> Refresh
                    </button>
                </div>
            </div>
        </vdr-page-block>

        <vdr-page-block *ngIf="helpOpen">
            <div class="hulo-help-drawer">
                <div class="hulo-help-grid">
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">1</div>
                        <h4>Open an account</h4>
                        <p>Approve a storefront application or create an account for an existing customer. Each account has a credit limit, payment terms and an optional purchase-order requirement. Temporary limit increases expire on their own.</p>
                    </div>
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">2</div>
                        <h4>Pay on Account</h4>
                        <p>Add a payment method with the <code class="mono">business-credit</code> handler and the <code class="mono">business-credit-eligibility</code> checker. Eligible customers place orders on account; each order becomes an invoice with a due date and appears here.</p>
                    </div>
                    <div class="hulo-help-card">
                        <div class="hulo-help-num">3</div>
                        <h4>Settle and chase</h4>
                        <p>Record bank transfers, cheques or credit notes against invoices (oldest first, or per invoice). Card pay links settle through Stripe automatically. Prepaid funds — deposits or card top-ups held on the account — settle each new invoice the moment it is issued. The daily run marks overdue invoices, sends reminders, applies late fees and suspends accounts that stop paying.</p>
                    </div>
                </div>
                <div class="hulo-help-links">
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/docs/" target="_blank">Full docs ↗</a>
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/" target="_blank">Plugin page ↗</a>
                    <a href="mailto:support@huloglobal.com">Email support</a>
                </div>
            </div>
        </vdr-page-block>

        <!-- ── Licence & billing ───────────────────────────────────── -->
        <vdr-page-block *ngIf="meta && meta.licensed">
            <div class="update-banner" style="margin-top:8px">
                <div><strong>✅ Licensed</strong> — {{ licenceLabel() }}</div>
                <div class="actions eval-actions">
                    <ng-container *ngIf="meta.licence && !meta.licence.master && meta.licence.plan !== 'lifetime'">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="openPortal()" [disabled]="portalOpening">{{ portalOpening ? 'Opening…' : 'Manage billing ↗' }}</button>
                        <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLifetime()" [disabled]="buying">{{ buying ? 'Opening checkout…' : 'Upgrade to lifetime →' }}</button>
                    </ng-container>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a>
                </div>
            </div>
            <div class="notice-strip" *ngIf="meta.notice?.message">{{ meta.notice.message }}</div>
        </vdr-page-block>
        <vdr-page-block *ngIf="meta && !meta.licensed">
            <div class="update-banner major" *ngIf="meta.tier === 'trial'">
                <div>
                    <strong>⏳ Full-featured evaluation</strong> —
                    <ng-container *ngIf="meta.eval?.daysRemaining != null; else evalNoClock">
                        <strong>{{ meta.eval.daysRemaining }} day{{ meta.eval.daysRemaining === 1 ? '' : 's' }} left</strong> with everything enabled — card pay links, reminders and dunning, late fees, auto-suspend, statement emails, CSV exports and storefront applications included.
                    </ng-container>
                    <ng-template #evalNoClock>everything is enabled — card pay links, reminders and dunning, late fees, auto-suspend, statement emails, CSV exports and storefront applications included.</ng-template>
                    Afterwards the plugin drops to the free tier.
                    <div class="banner-line" *ngIf="meta.premiumFeatures?.length">Included now, lost on the free tier: {{ meta.premiumFeatures.join(' · ') }}</div>
                    <div class="banner-line" *ngIf="meta.recentStats?.length"><strong>So far:</strong> {{ recentStatsLine() }}</div>
                </div>
                <div class="actions eval-actions">
                    <select [(ngModel)]="buyPlan" [disabled]="buying" class="plan-select"><option value="monthly">Monthly</option><option value="annual">Annual · 2 months free</option><option value="lifetime">Lifetime · one-off</option></select>
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLicence()" [disabled]="buying">{{ buying ? 'Opening checkout…' : (buyPlan === 'lifetime' ? 'Buy lifetime →' : (meta?.tier === 'trial' ? 'Subscribe — first charge when the evaluation ends →' : 'Subscribe →')) }}</button>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a>
                </div>
                <div class="actions eval-actions" style="flex-basis:100%">
                    <input class="eval-email" type="email" placeholder="you@company.com" [(ngModel)]="remindEmail" [disabled]="reminding || remindDone">
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="remindMe()" [disabled]="reminding || remindDone || !remindEmail">{{ remindDone ? '✓ We will email you' : (reminding ? 'Saving…' : 'Email me before it ends') }}</button>
                </div>
            </div>
            <div class="update-banner major" *ngIf="meta.tier !== 'trial'">
                <div>
                    <strong>🔓 Free tier</strong> — accounts, limits and the audit trail, the Pay-on-Account method, invoices, manual settlements with allocation, the ledger and statements stay active. Card pay links, reminders and dunning emails, late fees, auto-suspend, statement emails, CSV exports and storefront credit applications need a licence.
                    Subscribe below (monthly or annual, cancel any time) or buy a lifetime licence.
                    <div class="banner-line" *ngIf="meta.premiumFeatures?.length">Switch on with a licence: {{ meta.premiumFeatures.join(' · ') }}</div>
                    <div class="banner-line" *ngIf="meta.recentStats?.length"><strong>{{ meta.eval?.source === 'server' ? 'During your evaluation:' : 'So far:' }}</strong> {{ recentStatsLine() }}</div>
                </div>
                <div class="actions">
                    <select [(ngModel)]="buyPlan" [disabled]="buying" class="plan-select"><option value="monthly">Monthly</option><option value="annual">Annual (2 months free)</option><option value="lifetime">Lifetime</option></select>
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="buyLicence()" [disabled]="buying">{{ buying ? 'Opening checkout…' : 'Buy licence →' }}</button>
                    <span *ngIf="claim?.state === 'pending'" style="font-size:12.5px;font-weight:600">⏳ Waiting for checkout to finish — the licence installs itself. <a (click)="checkClaim(true)" style="cursor:pointer;text-decoration:underline">Check now</a></span>
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/" target="_blank" class="gbtn gbtn-outline gbtn-sm">Details ↗</a>
                </div>
            </div>
            <div class="notice-strip" *ngIf="meta.notice?.message">{{ meta.notice.message }}</div>
            <div class="update-banner" style="margin-top:8px">
                <div><strong>🔑 Already have a licence key?</strong> Paste it from your purchase email to activate instantly — no .env edit, no redeploy.</div>
                <div class="actions eval-actions">
                    <input class="eval-email" style="min-width:280px" type="text" placeholder="eyJhbGciOi…" [(ngModel)]="licenceKeyInput" [disabled]="activating">
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="activateLicence()" [disabled]="activating || !licenceKeyInput">{{ activating ? 'Verifying…' : 'Activate' }}</button>
                </div>
            </div>
        </vdr-page-block>
        <!-- 2026-12: security notices (licensed installs), AGPL source link and support (shown to everyone). -->
        <vdr-page-block *ngIf="meta?.update?.security">
            <div class="lic-banner" role="alert" style="border-left:4px solid #c0392b">
                <div>
                    <strong>Security update available</strong>: v{{ meta.update.current }} is affected by
                    <ng-container *ngFor="let a of meta.update.advisories; let last = last"><a *ngIf="a.url" [href]="a.url" target="_blank" rel="noopener">{{ a.id }}</a><span *ngIf="!a.url">{{ a.id }}</span> ({{ a.severity }}, fixed in v{{ a.fixedIn }}): {{ a.summary }}<span *ngIf="!last">; </span></ng-container>.
                    Please update to v{{ meta.update.latest }}.
                </div>
            </div>
        </vdr-page-block>
        <vdr-page-block>
            <div class="hulo-oss-line" style="font-size:12px;opacity:.85;margin:2px 0 6px">
                Free software under the GNU AGPL-3.0:
                <a [href]="meta?.update?.source?.sourceUrl || 'https://github.com/huloglobal/vendure-plugin-business-credit'" target="_blank" rel="noopener">source code<span *ngIf="meta?.update?.current"> for v{{ meta.update.current }}</span> ↗</a>.
                If you modify it and let others use it over a network, offer them your modified source.
                <span *ngIf="meta?.update?.licenceRequired">Update and security notices and the one-click updater come with a licence key or an active evaluation.</span>
                Support is for licensed customers: please quote your licence key or order number at
                <a href="https://huloglobal.com/support" target="_blank" rel="noopener">huloglobal.com/support</a>.
            </div>
        </vdr-page-block>
        <vdr-page-block *ngIf="updateAvailable()">
            <div class="update-banner">
                <div>
                    <strong>📦 Update available</strong>
                    <!--email_off-->{{ meta.name }} {{ meta.version }} → <strong>{{ meta.update.latest }}</strong><!--/email_off-->
                    <span *ngIf="updateMessage" class="small muted"> — {{ updateMessage }}</span>
                </div>
                <div class="actions">
                    <button class="gbtn gbtn-primary gbtn-sm" (click)="runUpdate()" [disabled]="updating">{{ updating ? 'Updating…' : 'Update now' }}</button>
                    <a href="https://huloglobal.com/vendure-plugins/business-credit/changelog/" target="_blank" class="gbtn gbtn-outline gbtn-sm">What&rsquo;s new ↗</a>
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="meta.update = null">Dismiss</button>
                </div>
            </div>
        </vdr-page-block>

        <!-- ── Top bar: status sentence + tabs ─────────────────────── -->
        <vdr-page-block>
            <div class="card top-bar">
                <div class="card-block">
                    <div class="row-between">
                        <p class="status-sentence" style="flex:1 1 320px" [class.status-off]="premiumLocked" [class.status-danger]="!premiumLocked && attentionCount() > 0">{{ statusSentence() }}</p>
                        <div class="picker" style="margin:0" *ngIf="channels.length > 1">
                            <span class="lbl">Channel</span>
                            <select class="form-select" [(ngModel)]="channelId" (ngModelChange)="setChannel()">
                                <option [ngValue]="null">All channels</option>
                                <option *ngFor="let c of channels" [ngValue]="c.id">{{ c.code }}</option>
                            </select>
                        </div>
                    </div>
                    <div class="tabs" role="tablist" aria-label="Business credit sections">
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'overview'" [class.active]="tab === 'overview'" (click)="go('overview')">Overview</button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'accounts'" [class.active]="tab === 'accounts'" (click)="go('accounts')">
                            Accounts<span class="tab-count" *ngIf="kpiNum('accountsActive')">{{ kpiNum('accountsActive') }}</span>
                        </button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'applications'" [class.active]="tab === 'applications'" (click)="go('applications')">
                            Applications<span class="tab-count" *ngIf="pendingApplications()">{{ pendingApplications() }}</span>
                        </button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'invoices'" [class.active]="tab === 'invoices'" (click)="go('invoices')">
                            Invoices<span class="tab-count" *ngIf="kpiNum('invoicesOverdue')">{{ kpiNum('invoicesOverdue') }}</span>
                        </button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'invitations'" [class.active]="tab === 'invitations'" (click)="go('invitations')">
                            Invitations<span class="tab-count" *ngIf="pendingInvitations()">{{ pendingInvitations() }}</span>
                        </button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'settlements'" [class.active]="tab === 'settlements'" (click)="go('settlements')">Settlements</button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'loyalty'" [class.active]="tab === 'loyalty'" (click)="go('loyalty')">Loyalty</button>
                        <button class="tab" role="tab" [attr.aria-selected]="tab === 'settings'" [class.active]="tab === 'settings'" (click)="go('settings')">Settings</button>
                    </div>
                </div>
            </div>
        </vdr-page-block>

        <!-- ============================================================ OVERVIEW -->
        <ng-container *ngIf="tab === 'overview'">
            <vdr-page-block *ngIf="setupVisible()">
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Set-up checklist <small>{{ setupDoneCount() }} of {{ setup.items.length }} done</small></h3>
                            <a href="javascript:void(0)" class="small" (click)="hideSetup()">Hide</a>
                        </div>
                        <ul class="feature-list setup-list">
                            <li *ngFor="let it of setup.items">
                                <span class="status-dot" [class.on]="it.done"></span>
                                <span>
                                    <strong>{{ it.label }}</strong><span *ngIf="!it.done"> — {{ it.hint }}</span>
                                    <a href="javascript:void(0)" *ngIf="!it.done && (it.tab || it.url)" (click)="setupGo(it)" style="margin-left:6px">{{ it.url && !it.tab ? 'Open ↗' : 'Go →' }}</a>
                                </span>
                            </li>
                        </ul>
                    </div>
                </div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="kpi-row">
                    <div class="kpi">
                        <div class="kpi-label">Total exposure</div>
                        <div class="kpi-num">{{ fmt(kpiNum('totalExposureMinor'), dashCurrency()) }}</div>
                        <div class="kpi-sub">{{ kpiNum('accountsActive') }} active account{{ kpiNum('accountsActive') === 1 ? '' : 's' }}</div>
                    </div>
                    <div class="kpi" [class.kpi-alert]="kpiNum('totalOverdueMinor') > 0">
                        <div class="kpi-label">Overdue</div>
                        <div class="kpi-num">{{ fmt(kpiNum('totalOverdueMinor'), dashCurrency()) }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="goOverdue()">see overdue invoices →</a></div>
                    </div>
                    <div class="kpi">
                        <div class="kpi-label">Funds held</div>
                        <div class="kpi-num">{{ fmt(kpiNum('creditBalanceMinor'), dashCurrency()) }}</div>
                        <div class="kpi-sub">prepaid funds and unallocated credit</div>
                    </div>
                    <div class="kpi">
                        <div class="kpi-label">Due in 7 days</div>
                        <div class="kpi-num">{{ fmt(kpiNum('dueIn7DaysMinor'), dashCurrency()) }}</div>
                        <div class="kpi-sub">{{ kpiNum('dueIn7DaysCount') }} invoice{{ kpiNum('dueIn7DaysCount') === 1 ? '' : 's' }}</div>
                    </div>
                    <div class="kpi" [class.kpi-alert]="pendingApplications() > 0">
                        <div class="kpi-label">Applications</div>
                        <div class="kpi-num">{{ pendingApplications() }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="go('applications')">waiting for a decision →</a></div>
                    </div>
                    <div class="kpi" *ngIf="hasKpi('reviewsDue')" [class.kpi-alert]="reviewsDueCount() > 0">
                        <div class="kpi-label">Reviews due</div>
                        <div class="kpi-num">{{ reviewsDueCount() }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="goReviewsDue()">accounts to review →</a></div>
                    </div>
                    <div class="kpi" *ngIf="hasKpi('pendingInvitations') || pendingInvitationsCount != null">
                        <div class="kpi-label">Pending invitations</div>
                        <div class="kpi-num">{{ pendingInvitations() }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="go('invitations')">businesses invited →</a></div>
                    </div>
                    <div class="kpi" *ngIf="hasKpi('activePlans') || activePlansCount != null">
                        <div class="kpi-label">Active plans</div>
                        <div class="kpi-num">{{ activePlans() }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="goPlans()">payment plans →</a></div>
                    </div>
                    <div class="kpi" *ngIf="hasKpi('pointsOutstanding') || loyaltyStats">
                        <div class="kpi-label">Points outstanding</div>
                        <div class="kpi-num">{{ pointsOutstanding() | number }}</div>
                        <div class="kpi-sub"><a href="javascript:void(0)" (click)="go('loyalty')">{{ loyaltyStats ? fmt(statNum('valueOutstandingMinor'), dashCurrency()) + ' in rewards' : 'loyalty programme' }} →</a></div>
                    </div>
                    <ng-container *ngIf="meta?.stats30">
                        <div class="kpi">
                            <div class="kpi-label">Collected (30d)</div>
                            <div class="kpi-num">{{ fmt(stat30('collectedPence'), dashCurrency()) }}</div>
                            <div class="kpi-sub">settlements received, {{ fmt(stat30('invoicedPence'), dashCurrency()) }} invoiced</div>
                        </div>
                        <div class="kpi">
                            <div class="kpi-label">Recovered after reminders (30d)</div>
                            <div class="kpi-num">{{ fmt(stat30('overdueRecoveredPence'), dashCurrency()) }}</div>
                            <div class="kpi-sub">paid on invoices that were already overdue</div>
                        </div>
                        <div class="kpi">
                            <div class="kpi-label">Reminders sent (30d)</div>
                            <div class="kpi-num">{{ stat30('remindersSent') | number }}</div>
                            <div class="kpi-sub">by the daily run<span *ngIf="premiumLocked"> · needs a licence</span></div>
                        </div>
                    </ng-container>
                </div>
            </vdr-page-block>

            <vdr-page-block>
                <div class="two-col">
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Aging <small>open balance by days past due</small></h3>
                            <table class="table" *ngIf="agingRows().length; else noAging">
                                <tbody>
                                    <tr *ngFor="let a of agingRows()">
                                        <td class="nowrap" style="width:120px">{{ a.label }}</td>
                                        <td><span class="mini-track"><span class="mini-fill" [class.mini-fill-bad]="a.key === 'd61_90' || a.key === 'd90plus'" [style.width.%]="a.pct"></span></span></td>
                                        <td class="num-col">{{ fmt(a.minor, dashCurrency()) }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            <ng-template #noAging><p class="hint" *ngIf="!dashLoading">No open invoices yet.</p></ng-template>
                            <div class="subsection-title">Accounts by status</div>
                            <div class="chip-row">
                                <span class="level-pill" *ngFor="let s of accountStatuses" [ngClass]="statusClass(s.key)">{{ s.label }} · {{ kpiNum('accounts.' + s.key) }}</span>
                            </div>
                        </div>
                    </div>
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Top exposures</h3>
                            <table class="table" *ngIf="topExposures().length; else noTop">
                                <thead><tr><th>Account</th><th>Status</th><th class="num-col">Exposure</th><th class="num-col">Limit</th><th class="num-col">Overdue</th></tr></thead>
                                <tbody>
                                    <tr *ngFor="let t of topExposures()">
                                        <td><a href="javascript:void(0)" (click)="openAccount(t.accountId || t.id)">{{ accountLabel(t) }}</a><div class="small muted" *ngIf="(t.customerEmail || t.emailAddress)">{{ (t.customerEmail || t.emailAddress) }}</div></td>
                                        <td><span class="level-pill" [ngClass]="statusClass(t.status)">{{ t.status || '—' }}</span></td>
                                        <td class="num-col">{{ fmt(t.exposureMinor, t.currencyCode || dashCurrency()) }}</td>
                                        <td class="num-col">{{ t.noLimit ? 'No limit' : fmt(t.creditLimitMinor, t.currencyCode || dashCurrency()) }}</td>
                                        <td class="num-col" [class.exp-soon]="num(t.overdueMinor) > 0">{{ fmt(t.overdueMinor, t.currencyCode || dashCurrency()) }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            <ng-template #noTop><p class="hint" *ngIf="!dashLoading">No accounts carry a balance.</p></ng-template>
                            <div class="subsection-title">What is active</div>
                            <ul class="feature-list">
                                <li><span class="status-dot on"></span> Accounts, limits with temporary increases, audit trail</li>
                                <li><span class="status-dot on"></span> Pay-on-Account payment method + eligibility checker, invoices with net terms, invoices raised by hand with lines</li>
                                <li><span class="status-dot on"></span> Manual settlements with automatic allocation, prepaid funds (deposits, withdrawals), ledger, statements</li>
                                <li><span class="status-dot on"></span> Storefront credit applications, paying one invoice online by card, one-click reminders, company members added by an admin</li>
                                <li><span class="status-dot" [class.on]="!premiumLocked"></span> Automatic reminders and dunning emails, late fees, auto-suspend, statement emails <span class="mini-chip" *ngIf="premiumLocked">licence required</span></li>
                                <li><span class="status-dot" [class.on]="!premiumLocked"></span> Card pay links for several invoices, card top-ups, CSV exports <span class="mini-chip" *ngIf="premiumLocked">licence required</span></li>
                                <li><span class="status-dot" [class.on]="!premiumLocked"></span> Invitations, auto-approval, storefront team management, payment plans, loyalty points (incl. against invoices) <span class="mini-chip" *ngIf="premiumLocked">licence required</span></li>
                                <li><span class="status-dot" [class.on]="!premiumLocked"></span> Weekly e-mail report and set-up checklist <span class="mini-chip" *ngIf="premiumLocked">licence required</span></li>
                            </ul>
                        </div>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- ============================================================ ACCOUNTS -->
        <ng-container *ngIf="tab === 'accounts'">
            <vdr-page-block *ngIf="!selectedId">
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Credit accounts</h3>
                            <div class="picker" style="margin:0">
                                <input class="form-input" style="min-width:220px" type="text" placeholder="Search company, name, email, ref…" [(ngModel)]="accountSearch" (keyup.enter)="loadAccounts(true)">
                                <select class="form-select" [(ngModel)]="accountStatus" (ngModelChange)="loadAccounts(true)">
                                    <option value="">All statuses</option>
                                    <option *ngFor="let s of accountStatuses" [value]="s.key">{{ s.label }}</option>
                                </select>
                                <label class="check-inline"><input type="checkbox" [(ngModel)]="accountOverdueOnly" (ngModelChange)="loadAccounts(true)"> Overdue only</label>
                                <label class="check-inline"><input type="checkbox" [(ngModel)]="accountReviewDueOnly" (ngModelChange)="loadAccounts(true)"> Review due</label>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadAccounts(true)" [disabled]="accountsLoading">{{ accountsLoading ? 'Loading…' : 'Search' }}</button>
                                <button class="gbtn gbtn-primary gbtn-sm" (click)="newAccountOpen = !newAccountOpen">{{ newAccountOpen ? 'Close' : 'New account' }}</button>
                            </div>
                        </div>

                        <div class="inline-form" *ngIf="newAccountOpen">
                            <h4 class="inline-form-title">Open an account for an existing customer</h4>
                            <div class="form-grid">
                                <div class="form-row wide" style="position:relative">
                                    <label>Customer</label>
                                    <input class="form-input" type="text" placeholder="Type a name or email…" [(ngModel)]="custQuery" (ngModelChange)="searchCustomers()">
                                    <div class="dropdown" *ngIf="custResults.length">
                                        <button type="button" class="dropdown-item" *ngFor="let c of custResults" (click)="pickCustomer(c)" [disabled]="c.hasAccount">
                                            {{ c.name || (c.firstName + ' ' + c.lastName) }} <span class="muted small">{{ c.email || c.emailAddress }}</span> <span class="mini-chip" *ngIf="c.hasAccount">has account</span>
                                        </button>
                                    </div>
                                    <div class="hint" *ngIf="newAccount.customerId">Selected: <strong>{{ newAccount.customerLabel }}</strong> (#{{ newAccount.customerId }})</div>
                                </div>
                                <div class="form-row"><label>Credit limit ({{ cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="newAccount.creditLimit"></div>
                                <div class="form-row"><label>Terms (days)</label><input class="form-input" type="number" min="0" [(ngModel)]="newAccount.termsDays"></div>
                                <div class="form-row"><label>Company name</label><input class="form-input" type="text" [(ngModel)]="newAccount.companyName"></div>
                                <div class="form-row"><label>Billing email <small>(optional)</small></label><input class="form-input" type="email" [(ngModel)]="newAccount.billingEmail"></div>
                                <div class="form-row"><label>Purchase order</label><label class="check-inline"><input type="checkbox" [(ngModel)]="newAccount.requirePurchaseOrder"> Required on every order</label></div>
                            </div>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="createAccount()" [disabled]="busyKey === 'account:create' || !newAccount.customerId">{{ busyKey === 'account:create' ? 'Creating…' : 'Create account' }}</button>
                                <button class="gbtn gbtn-ghost" (click)="newAccountOpen = false">Cancel</button>
                            </div>
                        </div>

                        <table class="table" *ngIf="visibleAccounts().length; else noAccounts">
                            <thead>
                                <tr><th>Account</th><th>Customer</th><th>Status</th><th class="num-col">Limit</th><th class="num-col">Exposure</th><th class="num-col">Available</th><th class="num-col">Overdue</th><th>Terms</th><th></th></tr>
                            </thead>
                            <tbody>
                                <tr *ngFor="let a of visibleAccounts(); trackBy: trackById">
                                    <td><a href="javascript:void(0)" (click)="openAccount(a.id)">{{ a.companyName || a.accountRef || ('#' + a.id) }}</a><div class="small muted mono" *ngIf="a.accountRef && a.companyName">{{ a.accountRef }}</div></td>
                                    <td>{{ customerName(a) }}<div class="small muted" *ngIf="a.emailAddress">{{ a.emailAddress }}</div></td>
                                    <td><span class="level-pill" [ngClass]="statusClass(a.status)">{{ a.status }}</span><span class="level-pill lvl-warn" *ngIf="a.reviewDue" style="margin-left:4px" title="Periodic review is due">Review due</span><div class="small muted" *ngIf="a.status === 'suspended' && a.holdReason">{{ a.holdReason }}</div></td>
                                    <td class="num-col">{{ a.noLimit ? 'No limit' : fmt(a.creditLimitMinor, a.currencyCode) }}<div class="small muted" *ngIf="tempActive(a)">temp {{ fmt(a.tempLimitMinor, a.currencyCode) }}</div></td>
                                    <td class="num-col">{{ fmt(a.exposureMinor, a.currencyCode) }}</td>
                                    <td class="num-col">{{ a.noLimit ? 'No limit' : fmt(a.availableMinor, a.currencyCode) }}</td>
                                    <td class="num-col" [class.exp-soon]="num(a.overdueMinor) > 0">{{ num(a.overdueMinor) > 0 ? fmt(a.overdueMinor, a.currencyCode) : '—' }}<div class="small" *ngIf="num(a.oldestOverdueDays) > 0">{{ a.oldestOverdueDays }} days</div></td>
                                    <td class="nowrap">Net {{ a.termsDays }}<span class="mini-chip" *ngIf="a.requirePurchaseOrder">PO</span></td>
                                    <td><div class="case-actions"><button class="gbtn gbtn-outline gbtn-sm" (click)="openAccount(a.id)">Open</button></div></td>
                                </tr>
                            </tbody>
                        </table>
                        <ng-template #noAccounts><p class="hint" *ngIf="!accountsLoading">{{ accountReviewDueOnly && accounts.length ? 'No account on this page is due for review.' : 'No accounts match. Approve an application, invite a business or create an account for a customer.' }}</p></ng-template>
                        <div class="pager" *ngIf="accounts.length || accountPage > 1">
                            <button class="gbtn gbtn-ghost gbtn-sm" (click)="accountPage = accountPage - 1; loadAccounts(false)" [disabled]="accountPage <= 1 || accountsLoading">← Previous</button>
                            <span class="small muted">Page {{ accountPage }}<span *ngIf="accountsTotal"> · {{ accountsTotal }} total</span></span>
                            <button class="gbtn gbtn-ghost gbtn-sm" (click)="accountPage = accountPage + 1; loadAccounts(false)" [disabled]="!hasMore(accounts.length, accountPage, accountsTotal) || accountsLoading">Next →</button>
                        </div>
                    </div>
                </div>
            </vdr-page-block>

            <!-- Account detail -->
            <ng-container *ngIf="selectedId">
                <vdr-page-block>
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <div>
                                    <button class="gbtn gbtn-ghost gbtn-sm" (click)="closeDetail()">← All accounts</button>
                                </div>
                                <div class="picker" style="margin:0">
                                    <a *ngIf="acct()?.customerId" [routerLink]="['/customer/customers', acct().customerId]" class="gbtn gbtn-outline gbtn-sm">Customer record ↗</a>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadDetail()" [disabled]="detailLoading">{{ detailLoading ? 'Loading…' : 'Refresh' }}</button>
                                </div>
                            </div>
                            <ng-container *ngIf="acct(); else detailEmpty">
                                <div class="detail-head">
                                    <div>
                                        <h3 class="step-title" style="font-size:18px">{{ acct().companyName || accountLabel(acct()) }} <span class="level-pill" [ngClass]="statusClass(acct().status)">{{ acct().status }}</span><span class="level-pill lvl-warn" *ngIf="acct().reviewDue" style="margin-left:4px">Review due</span></h3>
                                        <div class="small muted">
                                            {{ customerName(acct()) }} · {{ acct().emailAddress || acct().billingEmail || '' }}
                                            <span *ngIf="acct().accountRef"> · ref <span class="mono">{{ acct().accountRef }}</span></span>
                                            · Net {{ acct().termsDays }}<span *ngIf="num(acct().graceDays) > 0"> (+{{ acct().graceDays }} grace)</span>
                                            <span *ngIf="acct().requirePurchaseOrder"> · PO required</span>
                                        </div>
                                        <div class="small warn-inline" *ngIf="acct().status === 'suspended' && acct().holdReason">On hold: {{ acct().holdReason }}</div>
                                    </div>
                                </div>
                                <div class="gauge-wrap">
                                    <div class="gauge-labels">
                                        <span><strong>{{ fmt(avail().exposureMinor, acct().currencyCode) }}</strong> used<ng-container *ngIf="!avail().noLimit"> of <strong>{{ fmt(avail().effectiveLimitMinor, acct().currencyCode) }}</strong></ng-container><span *ngIf="avail().noLimit" class="mini-chip">no fixed limit</span><span *ngIf="tempActive(acct())" class="mini-chip">temporary limit until {{ acct().tempLimitExpiresAt | date: 'd MMM y' }}</span></span>
                                        <span><strong>{{ avail().noLimit ? 'No limit' : fmt(avail().availableMinor, acct().currencyCode) }}</strong> available<span *ngIf="num(avail().creditBalanceMinor) > 0"> · {{ fmt(avail().creditBalanceMinor, acct().currencyCode) }} funds held</span></span>
                                    </div>
                                    <div class="gauge"><div class="gauge-fill" [class.gauge-warn]="usedPct() >= 80" [class.gauge-bad]="usedPct() >= 100" [style.width.%]="usedPct()"></div></div>
                                    <div class="gauge-labels small muted">
                                        <span>{{ avail().noLimit ? 'No fixed limit: orders on terms' : (usedPct() | number: '1.0-0') + '% of limit' }}</span>
                                        <span [class.exp-soon]="num(avail().overdueMinor) > 0">{{ num(avail().overdueMinor) > 0 ? fmt(avail().overdueMinor, acct().currencyCode) + ' overdue · oldest ' + avail().oldestOverdueDays + ' days' : 'Nothing overdue' }}</span>
                                    </div>
                                </div>
                                <div class="tabs" role="tablist" aria-label="Account sections" style="border-top:0;padding-top:4px;margin-top:8px">
                                    <button class="tab" role="tab" *ngFor="let p of panes" [attr.aria-selected]="pane === p.key" [class.active]="pane === p.key" (click)="setPane(p.key)">{{ p.label }}</button>
                                </div>
                            </ng-container>
                            <ng-template #detailEmpty><p class="hint" *ngIf="!detailLoading">This account could not be loaded.</p></ng-template>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Summary pane: edit, status, limit -->
                <vdr-page-block *ngIf="acct() && pane === 'summary'">
                    <div class="two-col">
                        <div class="card">
                            <div class="card-block">
                                <h3 class="step-title">Account details</h3>
                                <div class="form-grid">
                                    <div class="form-row"><label>Company name</label><input class="form-input" type="text" [(ngModel)]="editForm.companyName"></div>
                                    <div class="form-row"><label>Company number</label><input class="form-input" type="text" [(ngModel)]="editForm.companyNumber"></div>
                                    <div class="form-row"><label>VAT number</label><input class="form-input" type="text" [(ngModel)]="editForm.vatNumber"></div>
                                    <div class="form-row"><label>Billing email <small>(statements and reminders; blank = customer email)</small></label><input class="form-input" type="email" [(ngModel)]="editForm.billingEmail"></div>
                                    <div class="form-row"><label>Payment terms (days)</label><input class="form-input" type="number" min="0" [(ngModel)]="editForm.termsDays"></div>
                                    <div class="form-row"><label>Grace days <small>(before marking overdue)</small></label><input class="form-input" type="number" min="0" [(ngModel)]="editForm.graceDays"></div>
                                    <div class="form-row"><label>Purchase order</label><label class="check-inline"><input type="checkbox" [(ngModel)]="editForm.requirePurchaseOrder"> Required on every order</label></div>
                                    <div class="form-row wide"><label>Internal notes</label><textarea class="form-input" rows="3" [(ngModel)]="editForm.notes"></textarea></div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary" (click)="saveAccount()" [disabled]="busyKey === 'account:save'">{{ busyKey === 'account:save' ? 'Saving…' : 'Save details' }}</button>
                                </div>
                                <div class="subsection-title">Status</div>
                                <div class="form-row"><label>Reason <small>(recorded in the audit trail)</small></label><input class="form-input" type="text" [(ngModel)]="statusReason" placeholder="e.g. 45 days overdue, awaiting payment plan"></div>
                                <div class="picker">
                                    <button class="gbtn gbtn-danger gbtn-sm" *ngIf="acct().status === 'active' || acct().status === 'pending'" (click)="setStatus('suspended')" [disabled]="!!busyKey">Suspend</button>
                                    <button class="gbtn gbtn-primary gbtn-sm" *ngIf="acct().status === 'suspended' || acct().status === 'pending' || acct().status === 'closed'" (click)="setStatus('active')" [disabled]="!!busyKey">{{ acct().status === 'suspended' ? 'Reactivate' : 'Activate' }}</button>
                                    <button class="gbtn gbtn-outline gbtn-sm" *ngIf="acct().status !== 'closed'" (click)="setStatus('closed')" [disabled]="!!busyKey || num(avail().exposureMinor) > 0" [title]="num(avail().exposureMinor) > 0 ? 'Settle all invoices before closing' : ''">Close account</button>
                                </div>
                                <p class="hint" *ngIf="num(avail().exposureMinor) > 0">An account can only be closed once every invoice is settled.</p>
                                <div class="subsection-title">Periodic review <span class="level-pill lvl-warn" *ngIf="acct().reviewDue">Review due</span></div>
                                <p class="hint">{{ reviewText() }}</p>
                                <div class="form-row"><label>Review note <small>(optional, kept on the account and in the audit trail)</small></label><input class="form-input" type="text" [(ngModel)]="reviewNote" placeholder="e.g. trading normally, limit unchanged, references re-checked"></div>
                                <div class="picker">
                                    <button class="gbtn gbtn-sm" [ngClass]="acct().reviewDue ? 'gbtn-primary' : 'gbtn-outline'" (click)="markReviewed()" [disabled]="busyKey === 'account:review'">{{ busyKey === 'account:review' ? 'Saving…' : 'Mark reviewed' }}</button>
                                    <span class="small muted" *ngIf="cfg?.reviewEveryMonths">Next review is scheduled {{ cfg.reviewEveryMonths }} months later.</span>
                                </div>
                            </div>
                        </div>
                        <div class="card">
                            <div class="card-block">
                                <h3 class="step-title">Adjust credit limit</h3>
                                <div class="form-grid">
                                    <div class="form-row"><label>New limit ({{ acct().currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="limitForm.newLimit"></div>
                                    <div class="form-row"><label>Kind</label>
                                        <select class="form-select" [(ngModel)]="limitForm.kind">
                                            <option value="permanent">Permanent</option>
                                            <option value="temporary">Temporary (expires)</option>
                                        </select>
                                    </div>
                                    <div class="form-row" *ngIf="limitForm.kind === 'temporary'"><label>Expires</label><input class="form-input" type="date" [(ngModel)]="limitForm.expiresAt"></div>
                                    <div class="form-row wide"><label>Reason</label><input class="form-input" type="text" [(ngModel)]="limitForm.reason" placeholder="e.g. seasonal order, trade references checked"></div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary" (click)="submitLimit()" [disabled]="busyKey === 'account:limit' || limitForm.newLimit === '' || (limitForm.kind === 'temporary' && !limitForm.expiresAt)">{{ busyKey === 'account:limit' ? 'Saving…' : 'Apply limit' }}</button>
                                </div>
                                <div class="subsection-title">Limit history</div>
                                <table class="table" *ngIf="limitHistory.length; else noLimitHistory">
                                    <thead><tr><th>When</th><th>Change</th><th>Kind</th><th>Reason</th><th>By</th></tr></thead>
                                    <tbody>
                                        <tr *ngFor="let l of limitHistory">
                                            <td class="nowrap">{{ l.createdAt | date: 'd MMM y, HH:mm' }}</td>
                                            <td class="nowrap">{{ fmt(l.oldLimitMinor, acct().currencyCode) }} → <strong>{{ fmt(l.newLimitMinor, acct().currencyCode) }}</strong></td>
                                            <td><span class="level-pill" [ngClass]="l.kind === 'temporary' ? 'lvl-warn' : (l.kind === 'expired' ? 'lvl-info' : '')">{{ l.kind }}</span><div class="small muted" *ngIf="l.expiresAt">until {{ l.expiresAt | date: 'd MMM y' }}</div></td>
                                            <td class="detail-cell">{{ l.reason || '—' }}</td>
                                            <td class="small">{{ l.actorName || '—' }}</td>
                                        </tr>
                                    </tbody>
                                </table>
                                <ng-template #noLimitHistory><p class="hint">No limit changes recorded.</p></ng-template>
                            </div>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Team pane: members of a multi-user account -->
                <vdr-page-block *ngIf="acct() && pane === 'team'">
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Team <small>people who can use this account</small></h3>
                                <div class="picker" style="margin:0">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadMembers()" [disabled]="membersLoading">{{ membersLoading ? 'Loading…' : 'Refresh' }}</button>
                                    <button class="gbtn gbtn-primary gbtn-sm" (click)="addMemberOpen = !addMemberOpen">{{ addMemberOpen ? 'Close' : 'Add member' }}</button>
                                </div>
                            </div>
                            <p class="hint">The account owner is the customer the account was opened for. Buyers place orders on account under the same limit and terms; viewers can see invoices and statements but cannot order. Members must already have a customer record in this channel. Adding members here is free<span *ngIf="premiumLocked" class="warn-inline">; letting account holders invite colleagues from the storefront needs a licence</span>.<span *ngIf="cfg && !cfg.allowMemberManagement"> Owners cannot manage their own team from the storefront (Settings → Customer self-service).</span></p>

                            <div class="inline-form" *ngIf="addMemberOpen">
                                <h4 class="inline-form-title">Add a team member</h4>
                                <div class="form-grid">
                                    <div class="form-row"><label>Customer email</label><input class="form-input" type="email" [(ngModel)]="memberForm.email" placeholder="buyer@company.com" (keyup.enter)="submitMember()"></div>
                                    <div class="form-row"><label>Role</label>
                                        <select class="form-select" [(ngModel)]="memberForm.role">
                                            <option *ngFor="let r of memberRoles" [value]="r.key">{{ r.label }} — {{ r.hint }}</option>
                                        </select>
                                    </div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary" (click)="submitMember()" [disabled]="busyKey === 'member:add' || !memberForm.email">{{ busyKey === 'member:add' ? 'Adding…' : 'Add member' }}</button>
                                    <button class="gbtn gbtn-ghost" (click)="addMemberOpen = false">Cancel</button>
                                </div>
                            </div>

                            <table class="table">
                                <thead><tr><th>Person</th><th>Role</th><th>Added</th><th>By</th><th></th></tr></thead>
                                <tbody>
                                    <tr>
                                        <td>{{ customerName(acct()) || '—' }}<div class="small muted" *ngIf="acct().emailAddress">{{ acct().emailAddress }}</div></td>
                                        <td><span class="level-pill lvl-ok">Owner</span></td>
                                        <td class="nowrap">{{ acct().createdAt | date: 'd MMM y' }}</td>
                                        <td class="small muted">account holder</td>
                                        <td><div class="case-actions"><a *ngIf="acct().customerId" [routerLink]="['/customer/customers', acct().customerId]" class="gbtn gbtn-ghost gbtn-sm">Customer ↗</a></div></td>
                                    </tr>
                                    <tr *ngFor="let m of members">
                                        <td>{{ memberName(m) || '—' }}<div class="small muted" *ngIf="memberEmail(m)">{{ memberEmail(m) }}</div></td>
                                        <td>
                                            <select class="form-select" style="min-width:120px;min-height:30px;padding:3px 8px" [ngModel]="m.role" (ngModelChange)="changeRole(m, $event)" [disabled]="!!busyKey">
                                                <option *ngFor="let r of memberRoles" [value]="r.key">{{ r.label }}</option>
                                            </select>
                                        </td>
                                        <td class="nowrap">{{ m.createdAt | date: 'd MMM y' }}</td>
                                        <td class="small">{{ m.addedBy || '—' }}</td>
                                        <td><div class="case-actions">
                                            <a *ngIf="m.customerId" [routerLink]="['/customer/customers', m.customerId]" class="gbtn gbtn-ghost gbtn-sm">Customer ↗</a>
                                            <button class="gbtn gbtn-danger gbtn-sm" (click)="removeMember(m)" [disabled]="!!busyKey">Remove</button>
                                        </div></td>
                                    </tr>
                                </tbody>
                            </table>
                            <p class="hint" *ngIf="!members.length && !membersLoading">No additional members — only the owner can use this account.</p>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Invoices pane -->
                <vdr-page-block *ngIf="acct() && pane === 'invoices'">
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Invoices</h3>
                                <div class="picker" style="margin:0">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="exportCsv('invoices', { accountId: selectedId })" [disabled]="busyKey === 'export:invoices'">Export CSV<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadAcctInvoices()" [disabled]="acctInvoicesLoading">{{ acctInvoicesLoading ? 'Loading…' : 'Refresh' }}</button>
                                    <button class="gbtn gbtn-primary gbtn-sm" (click)="toggleRaiseInvoice()">{{ raiseOpen ? 'Close' : 'Raise invoice' }}</button>
                                </div>
                            </div>
                            <div class="subsection" *ngIf="raiseOpen">
                                <div class="subsection-title">Raise an invoice <small>lines you type, no order — it counts against the credit limit like an order on account</small></div>
                                <table class="table">
                                    <thead><tr><th>Description</th><th class="num-col">Quantity</th><th class="num-col">Unit price ({{ acct()?.currencyCode }}, incl. tax)</th><th class="num-col">Line total</th><th></th></tr></thead>
                                    <tbody>
                                        <tr *ngFor="let l of raiseForm.lines; let i = index">
                                            <td><input class="form-input" [(ngModel)]="l.description" maxlength="190" placeholder="e.g. Consulting day"></td>
                                            <td class="num-col"><input class="form-input" type="number" min="0" step="any" [(ngModel)]="l.quantity" style="max-width:7em"></td>
                                            <td class="num-col"><input class="form-input" type="number" min="0" step="0.01" [(ngModel)]="l.unitPrice" style="max-width:9em"></td>
                                            <td class="num-col">{{ fmt(raiseLineTotal(l), acct()?.currencyCode) }}</td>
                                            <td><button class="gbtn gbtn-ghost gbtn-sm" (click)="removeRaiseLine(i)" [disabled]="raiseForm.lines.length <= 1">Remove</button></td>
                                        </tr>
                                        <tr><td><button class="gbtn gbtn-ghost gbtn-sm" (click)="addRaiseLine()">+ Add line</button></td><td></td><td class="num-col"><strong>Total</strong></td><td class="num-col"><strong>{{ fmt(raiseTotal(), acct()?.currencyCode) }}</strong></td><td></td></tr>
                                    </tbody>
                                </table>
                                <div class="form-grid">
                                    <div class="form-row"><label>Purchase order <small *ngIf="acct()?.requirePurchaseOrder">(required on this account)</small></label><input class="form-input" [(ngModel)]="raiseForm.purchaseOrder" maxlength="128"></div>
                                    <div class="form-row"><label>Terms <small>(days, default {{ acct()?.termsDays }})</small></label><input class="form-input" type="number" min="0" max="365" [(ngModel)]="raiseForm.termsDays" [placeholder]="acct()?.termsDays"></div>
                                    <div class="form-row"><label>Internal note <small>(not shown to the customer)</small></label><input class="form-input" [(ngModel)]="raiseForm.notes" maxlength="4000"></div>
                                    <div class="form-row"><label>E-mail the invoice</label>
                                        <span class="gb-switch-group"><button class="gb-switch" role="switch" [attr.aria-checked]="raiseForm.sendEmail" [class.on]="raiseForm.sendEmail" (click)="raiseForm.sendEmail = !raiseForm.sendEmail"><span class="gb-switch-knob"></span></button><span class="gb-switch-label">{{ raiseForm.sendEmail ? 'Send it to the customer' : 'Do not e-mail' }}</span></span>
                                    </div>
                                    <div class="form-row"><label>Over the limit / overdue / no PO</label>
                                        <span class="gb-switch-group"><button class="gb-switch" role="switch" [attr.aria-checked]="raiseForm.overrideLimit" [class.on]="raiseForm.overrideLimit" (click)="raiseForm.overrideLimit = !raiseForm.overrideLimit"><span class="gb-switch-knob"></span></button><span class="gb-switch-label">{{ raiseForm.overrideLimit ? 'Raise it anyway (recorded in the audit trail)' : 'Refuse, as for an order' }}</span></span>
                                    </div>
                                </div>
                                <p class="hint">Available credit now: <strong>{{ acct()?.noLimit ? 'no fixed limit' : fmt(acct()?.availableMinor, acct()?.currencyCode) }}</strong>. A suspended or closed account cannot be invoiced. Held funds are applied to the new invoice straight away.</p>
                                <div class="picker"><button class="gbtn gbtn-primary gbtn-sm" (click)="submitRaiseInvoice()" [disabled]="busyKey === 'invoice:raise' || raiseTotal() <= 0">{{ busyKey === 'invoice:raise' ? 'Raising…' : 'Raise invoice for ' + fmt(raiseTotal(), acct()?.currencyCode) }}</button></div>
                            </div>
                            <ng-container *ngTemplateOutlet="invoiceTable; context: { rows: acctInvoices, loading: acctInvoicesLoading, showAccount: false }"></ng-container>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Ledger pane -->
                <vdr-page-block *ngIf="acct() && pane === 'ledger'">
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Ledger <small>every debit and credit on the account</small></h3>
                                <div class="picker" style="margin:0">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="exportCsv('ledger', { accountId: selectedId })" [disabled]="busyKey === 'export:ledger'">Export CSV<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadLedger()" [disabled]="ledgerLoading">{{ ledgerLoading ? 'Loading…' : 'Refresh' }}</button>
                                </div>
                            </div>
                            <table class="table" *ngIf="ledger.length; else noLedger">
                                <thead><tr><th>When</th><th>Kind</th><th>Reference</th><th>Note</th><th class="num-col">Debit</th><th class="num-col">Credit</th><th>By</th></tr></thead>
                                <tbody>
                                    <tr *ngFor="let l of ledger; trackBy: trackById">
                                        <td class="nowrap">{{ l.createdAt | date: 'd MMM y, HH:mm' }}</td>
                                        <td><span class="level-pill" [ngClass]="ledgerClass(l.kind)">{{ l.kind }}</span></td>
                                        <td class="mono small">{{ l.reference || (l.invoiceNumber ? l.invoiceNumber : (l.invoiceId ? 'invoice #' + l.invoiceId : '—')) }}</td>
                                        <td class="detail-cell">{{ l.note || '—' }}</td>
                                        <td class="num-col">{{ num(l.amountMinor) > 0 ? fmt(l.amountMinor, l.currencyCode || acct().currencyCode) : '' }}</td>
                                        <td class="num-col">{{ isNeg(l.amountMinor) ? fmt(-num(l.amountMinor), l.currencyCode || acct().currencyCode) : '' }}</td>
                                        <td class="small">{{ l.actorName || '—' }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            <ng-template #noLedger><p class="hint" *ngIf="!ledgerLoading">No ledger entries yet.</p></ng-template>
                            <div class="pager" *ngIf="ledger.length || ledgerPage > 1">
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="ledgerPage = ledgerPage - 1; loadLedger()" [disabled]="ledgerPage <= 1 || ledgerLoading">← Previous</button>
                                <span class="small muted">Page {{ ledgerPage }}</span>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="ledgerPage = ledgerPage + 1; loadLedger()" [disabled]="!hasMore(ledger.length, ledgerPage, ledgerTotal) || ledgerLoading">Next →</button>
                            </div>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Record settlement pane -->
                <vdr-page-block *ngIf="acct() && pane === 'settle'">
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Record a settlement</h3>
                            <p class="hint">Money received outside Stripe — bank transfer, cheque, cash, direct debit — or a credit note. Allocate automatically (oldest invoice first) or choose the invoices yourself. Anything left over is held as credit on the account and applied to the next invoice.</p>
                            <div class="form-grid">
                                <div class="form-row"><label>Method</label>
                                    <select class="form-select" [(ngModel)]="settleForm.method">
                                        <option *ngFor="let m of settlementMethods" [value]="m.key">{{ m.label }}</option>
                                    </select>
                                </div>
                                <div class="form-row"><label>Amount ({{ acct().currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="settleForm.amount"></div>
                                <div class="form-row"><label>Reference <small>(bank reference, cheque number…)</small></label><input class="form-input" type="text" [(ngModel)]="settleForm.reference"></div>
                                <div class="form-row"><label>Received on</label><input class="form-input" type="date" [(ngModel)]="settleForm.receivedAt"></div>
                                <div class="form-row wide"><label>Note</label><input class="form-input" type="text" [(ngModel)]="settleForm.note"></div>
                                <div class="form-row wide"><label>Allocation</label>
                                    <span class="mode-seg" role="radiogroup" aria-label="Allocation mode">
                                        <button class="seg" role="radio" [attr.aria-checked]="settleForm.mode === 'auto'" [class.active]="settleForm.mode === 'auto'" (click)="settleForm.mode = 'auto'">Automatic (oldest first)</button>
                                        <button class="seg" role="radio" [attr.aria-checked]="settleForm.mode === 'explicit'" [class.active]="settleForm.mode === 'explicit'" (click)="settleForm.mode = 'explicit'; loadAcctInvoices()">Choose invoices</button>
                                    </span>
                                </div>
                            </div>
                            <ng-container *ngIf="settleForm.mode === 'explicit'">
                                <table class="table" *ngIf="openInvoices().length; else noOpenInv">
                                    <thead><tr><th>Invoice</th><th>Due</th><th>Status</th><th class="num-col">Balance</th><th class="num-col" style="width:180px">Allocate</th></tr></thead>
                                    <tbody>
                                        <tr *ngFor="let inv of openInvoices()">
                                            <td class="mono">{{ inv.invoiceNumber }}<div class="small muted" *ngIf="inv.orderCode">{{ inv.orderCode }}</div></td>
                                            <td class="nowrap">{{ inv.dueAt | date: 'd MMM y' }}</td>
                                            <td><span class="level-pill" [ngClass]="statusClass(inv.status)">{{ invStatusLabel(inv.status) }}</span></td>
                                            <td class="num-col">{{ fmt(balanceOf(inv), inv.currencyCode) }}</td>
                                            <td class="num-col"><div class="alloc-cell"><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="settleAlloc[inv.id]" placeholder="0.00"> <button class="gbtn gbtn-ghost gbtn-sm" type="button" (click)="settleAlloc[inv.id] = major(balanceOf(inv))">full</button></div></td>
                                        </tr>
                                    </tbody>
                                </table>
                                <ng-template #noOpenInv><p class="hint" *ngIf="!acctInvoicesLoading">No open invoices — the whole amount will be held as credit.</p></ng-template>
                                <p class="hint">Allocated <strong>{{ fmt(allocTotalMinor(), acct().currencyCode) }}</strong> of {{ fmt(toMinor(settleForm.amount), acct().currencyCode) }}<span *ngIf="allocTotalMinor() > toMinor(settleForm.amount)" class="warn-inline"> — more than the amount received</span><span *ngIf="allocTotalMinor() < toMinor(settleForm.amount)"> — {{ fmt(toMinor(settleForm.amount) - allocTotalMinor(), acct().currencyCode) }} will be held as credit</span></p>
                            </ng-container>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="submitSettlement()" [disabled]="busyKey === 'settlement:create' || toMinor(settleForm.amount) <= 0 || (settleForm.mode === 'explicit' && allocTotalMinor() > toMinor(settleForm.amount))">{{ busyKey === 'settlement:create' ? 'Recording…' : 'Record settlement' }}</button>
                            </div>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Funds pane: prepaid money held on the account -->
                <vdr-page-block *ngIf="acct() && pane === 'funds'">
                    <div class="card" style="margin-bottom:16px">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Prepaid funds <small>money held on the account before any invoice</small></h3>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadFunds()" [disabled]="fundsLoading">{{ fundsLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                            <div class="kpi-row" style="margin-bottom:12px">
                                <div class="kpi"><div class="kpi-label">Funds held</div><div class="kpi-num">{{ fmt(fundsHeld(), acct().currencyCode) }}</div><div class="kpi-sub">settles the next invoice automatically</div></div>
                                <div class="kpi"><div class="kpi-label">Available to spend</div><div class="kpi-num">{{ avail().noLimit ? 'No limit' : fmt(avail().availableMinor, acct().currencyCode) }}</div><div class="kpi-sub">{{ avail().noLimit ? 'no fixed limit on this account' : 'limit − exposure + funds' }}</div></div>
                                <div class="kpi"><div class="kpi-label">Open balance</div><div class="kpi-num">{{ fmt(avail().exposureMinor, acct().currencyCode) }}</div><div class="kpi-sub">a deposit is applied to this first</div></div>
                            </div>
                            <p class="hint">Funds are settlement money not yet allocated to an invoice. A deposit or card top-up pays any open invoice at once (oldest first); whatever remains is held, and every new invoice — including orders placed on account — is settled from it the moment it is issued. An account with a zero credit limit can trade on prepaid funds alone.</p>
                            <div class="update-banner" *ngIf="lastTopUpLink" style="margin-bottom:12px">
                                <div><strong>💳 Top-up link for {{ fmt(lastTopUpLink.amountMinor, acct().currencyCode) }}</strong> — <a [href]="lastTopUpLink.url" target="_blank" class="mono small">{{ lastTopUpLink.url }}</a></div>
                                <div class="actions">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="copyText(lastTopUpLink.url)">Copy</button>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="lastTopUpLink = null">Dismiss</button>
                                </div>
                            </div>
                            <div class="picker">
                                <input class="form-input" type="number" step="0.01" min="0" style="max-width:160px" placeholder="Amount" [(ngModel)]="topUpAmount">
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="topUpLink()" [disabled]="busyKey === 'topup:link' || toMinor(topUpAmount) <= 0" title="Create a Stripe Checkout link the customer pays to add funds">{{ busyKey === 'topup:link' ? 'Creating…' : 'Card top-up link' }}<span class="lock" *ngIf="premiumLocked">🔒</span></button>
                                <span class="small muted">Send the link to the customer — the Stripe webhook records the payment as a card settlement held as funds.<span *ngIf="premiumLocked" class="warn-inline"> Card top-up links need a licence.</span></span>
                            </div>
                        </div>
                    </div>
                    <div class="two-col">
                        <div class="card">
                            <div class="card-block">
                                <h3 class="step-title">Record a deposit</h3>
                                <p class="hint">Money received with no invoice to pay — bank transfer, cheque, cash, direct debit or a card payment taken by hand. Credit notes and write-offs belong on the Record settlement tab.</p>
                                <div class="form-grid">
                                    <div class="form-row"><label>Method</label>
                                        <select class="form-select" [(ngModel)]="depositForm.method">
                                            <option *ngFor="let m of depositMethods" [value]="m.key">{{ m.label }}</option>
                                        </select>
                                    </div>
                                    <div class="form-row"><label>Amount ({{ acct().currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="depositForm.amount"></div>
                                    <div class="form-row"><label>Reference <small>(bank reference, cheque number…)</small></label><input class="form-input" type="text" [(ngModel)]="depositForm.reference"></div>
                                    <div class="form-row"><label>Received on</label><input class="form-input" type="date" [(ngModel)]="depositForm.receivedAt"></div>
                                    <div class="form-row wide"><label>Note</label><input class="form-input" type="text" [(ngModel)]="depositForm.note" placeholder="Funds deposit"></div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary" (click)="submitDeposit()" [disabled]="busyKey === 'funds:deposit' || toMinor(depositForm.amount) <= 0">{{ busyKey === 'funds:deposit' ? 'Recording…' : 'Record deposit' }}</button>
                                </div>
                            </div>
                        </div>
                        <div class="card">
                            <div class="card-block">
                                <h3 class="step-title">Withdraw funds</h3>
                                <p class="hint">Returns held funds to the customer on the ledger (most recent deposit first) so they no longer settle invoices. Send the money back yourself — by bank transfer, or a refund in Stripe for a card top-up — this does not move it.</p>
                                <div class="form-grid">
                                    <div class="form-row"><label>Amount ({{ acct().currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="withdrawForm.amount"><div class="hint">Up to {{ fmt(fundsHeld(), acct().currencyCode) }} held</div></div>
                                    <div class="form-row wide"><label>Note</label><input class="form-input" type="text" [(ngModel)]="withdrawForm.note" placeholder="Funds withdrawal"></div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-danger" (click)="submitWithdraw()" [disabled]="busyKey === 'funds:withdraw' || toMinor(withdrawForm.amount) <= 0 || toMinor(withdrawForm.amount) > fundsHeld()">{{ busyKey === 'funds:withdraw' ? 'Withdrawing…' : 'Withdraw funds' }}</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Statement pane -->
                <vdr-page-block *ngIf="acct() && pane === 'statement'">
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Statement</h3>
                                <div class="picker" style="margin:0">
                                    <input class="form-input" type="month" [(ngModel)]="statementMonth" (ngModelChange)="loadStatement()">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadStatement()" [disabled]="statementLoading">{{ statementLoading ? 'Loading…' : 'Refresh' }}</button>
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="openStatementTab()" [disabled]="busyKey === 'statement:open'">{{ busyKey === 'statement:open' ? 'Opening…' : 'Open in new tab ↗' }}</button>
                                </div>
                            </div>
                            <ng-container *ngIf="statement">
                                <div class="kpi-row" style="margin-bottom:12px">
                                    <div class="kpi"><div class="kpi-label">Opening balance</div><div class="kpi-num">{{ fmt(statement.openingBalanceMinor, statement.currencyCode || acct().currencyCode) }}</div></div>
                                    <div class="kpi"><div class="kpi-label">Closing balance</div><div class="kpi-num">{{ fmt(statement.closingBalanceMinor, statement.currencyCode || acct().currencyCode) }}</div></div>
                                    <div class="kpi"><div class="kpi-label">Open invoices</div><div class="kpi-num">{{ (statement.openInvoices || []).length }}</div></div>
                                </div>
                                <table class="table" *ngIf="(statement.lines || []).length; else noLines">
                                    <thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Description</th><th class="num-col">Debit</th><th class="num-col">Credit</th><th class="num-col">Balance</th></tr></thead>
                                    <tbody>
                                        <tr *ngFor="let ln of statement.lines">
                                            <td class="nowrap">{{ ln.date | date: 'd MMM y' }}</td>
                                            <td><span class="level-pill" [ngClass]="ledgerClass(ln.type)">{{ ln.type }}</span></td>
                                            <td class="mono small">{{ ln.reference || '—' }}</td>
                                            <td class="detail-cell">{{ ln.description || '—' }}</td>
                                            <td class="num-col">{{ num(ln.debitMinor) ? fmt(ln.debitMinor, statement.currencyCode || acct().currencyCode) : '' }}</td>
                                            <td class="num-col">{{ num(ln.creditMinor) ? fmt(ln.creditMinor, statement.currencyCode || acct().currencyCode) : '' }}</td>
                                            <td class="num-col">{{ fmt(ln.balanceMinor, statement.currencyCode || acct().currencyCode) }}</td>
                                        </tr>
                                    </tbody>
                                </table>
                                <ng-template #noLines><p class="hint">No activity in this period.</p></ng-template>
                            </ng-container>
                            <p class="hint" *ngIf="!statement && !statementLoading">Pick a month to build the statement.</p>
                            <div class="subsection-title" *ngIf="statementHtml">Customer-facing preview</div>
                            <iframe class="stmt-frame" *ngIf="statementHtml" [srcdoc]="statementHtml" title="Statement preview"></iframe>
                        </div>
                    </div>
                </vdr-page-block>

                <!-- ── Events pane -->
                <vdr-page-block *ngIf="acct() && pane === 'events'">
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Audit trail</h3>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadAcctEvents()" [disabled]="eventsLoading">{{ eventsLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                            <table class="table" *ngIf="acctEvents.length; else noEvents">
                                <thead><tr><th>When</th><th>Event</th><th>Detail</th><th>By</th></tr></thead>
                                <tbody>
                                    <tr *ngFor="let e of acctEvents">
                                        <td class="nowrap">{{ e.createdAt | date: 'd MMM y, HH:mm' }}</td>
                                        <td><span class="level-pill" [ngClass]="eventClass(e.type)">{{ e.type }}</span></td>
                                        <td class="detail-cell mono small">{{ payloadText(e.payload) }}</td>
                                        <td class="small">{{ e.actorName || '—' }}</td>
                                    </tr>
                                </tbody>
                            </table>
                            <ng-template #noEvents><p class="hint" *ngIf="!eventsLoading">No events recorded.</p></ng-template>
                        </div>
                    </div>
                </vdr-page-block>
            </ng-container>
        </ng-container>

        <!-- ============================================================ APPLICATIONS -->
        <ng-container *ngIf="tab === 'applications'">
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Credit applications</h3>
                            <div class="picker" style="margin:0">
                                <span class="mode-seg" role="radiogroup" aria-label="Application status">
                                    <button class="seg" role="radio" [attr.aria-checked]="appStatus === 'pending'" [class.active]="appStatus === 'pending'" (click)="setAppStatus('pending')">Pending</button>
                                    <button class="seg" role="radio" [attr.aria-checked]="appStatus === 'approved'" [class.active]="appStatus === 'approved'" (click)="setAppStatus('approved')">Approved</button>
                                    <button class="seg" role="radio" [attr.aria-checked]="appStatus === 'rejected'" [class.active]="appStatus === 'rejected'" (click)="setAppStatus('rejected')">Rejected</button>
                                    <button class="seg" role="radio" [attr.aria-checked]="appStatus === ''" [class.active]="appStatus === ''" (click)="setAppStatus('')">All</button>
                                </span>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadApplications()" [disabled]="appsLoading">{{ appsLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                        </div>
                        <p class="hint">Applications arrive from the storefront credit form (free; switch it off under Settings → Storefront credit applications)<span *ngIf="premiumLocked" class="warn-inline"> — auto-approval rules need a licence</span>. Approving one opens the account with the limit and terms you set here; the customer is emailed either way.</p>

                        <div class="inline-form" *ngIf="approveTarget">
                            <h4 class="inline-form-title">Approve — {{ approveTarget.companyName }} <span class="muted small">({{ approveTarget.email }})</span></h4>
                            <div class="form-grid">
                                <div class="form-row"><label>Credit limit ({{ approveTarget.currencyCode || cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="approveForm.limit"><div class="hint">Requested {{ fmt(approveTarget.requestedLimitMinor, approveTarget.currencyCode) }}</div></div>
                                <div class="form-row"><label>Terms (days)</label><input class="form-input" type="number" min="0" [(ngModel)]="approveForm.termsDays"><div class="hint">Requested net {{ approveTarget.requestedTermsDays }}</div></div>
                                <div class="form-row wide"><label>Note to the applicant <small>(optional, included in the approval email)</small></label><input class="form-input" type="text" [(ngModel)]="approveForm.note"></div>
                            </div>
                            <p class="hint" *ngIf="isZeroAmount(approveForm.limit) && approveZeroLimitNoLimit !== null">{{ approveZeroLimitNoLimit
                                ? 'A ' + fmt(0, approveTarget.currencyCode || cfgCurrency()) + ' limit means no fixed limit in this channel: they can pay on account on net ' + (approveForm.termsDays || 30) + ' terms with no cap. Overdue invoices still stop new orders.'
                                : 'A ' + fmt(0, approveTarget.currencyCode || cfgCurrency()) + ' limit means prepaid funds only in this channel: they cannot order on account until they pay money in. To give them terms with no cap, turn on Settings → Credit terms → "A ' + fmt(0, cfgCurrency()) + ' credit limit means: No fixed limit".' }}</p>
                            <p class="hint" *ngIf="!approveTarget.customerId">They applied without registering. Approving opens a customer account for {{ approveTarget.email }} (if there is none yet) and the approval email gives them a link to choose a password, so they can sign in and pay on account.</p>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="submitApprove()" [disabled]="busyKey === 'app:' + approveTarget.id || approveForm.limit === ''">{{ busyKey === 'app:' + approveTarget.id ? 'Approving…' : 'Approve and open account' }}</button>
                                <button class="gbtn gbtn-ghost" (click)="cancelAppAction()">Cancel</button>
                            </div>
                        </div>
                        <div class="inline-form" *ngIf="rejectTarget">
                            <h4 class="inline-form-title">Reject — {{ rejectTarget.companyName }} <span class="muted small">({{ rejectTarget.email }})</span></h4>
                            <div class="form-row wide"><label>Reason <small>(sent to the applicant)</small></label><input class="form-input" type="text" [(ngModel)]="rejectNote" placeholder="e.g. we need two trade references before opening an account"></div>
                            <div class="picker">
                                <button class="gbtn gbtn-danger" (click)="submitReject()" [disabled]="busyKey === 'app:' + rejectTarget.id">{{ busyKey === 'app:' + rejectTarget.id ? 'Rejecting…' : 'Reject application' }}</button>
                                <button class="gbtn gbtn-ghost" (click)="cancelAppAction()">Cancel</button>
                            </div>
                        </div>

                        <table class="table" *ngIf="applications.length; else noApps">
                            <thead><tr><th>Received</th><th>Company</th><th>Contact</th><th class="num-col">Requested</th><th>Trading since</th><th>Status</th><th></th></tr></thead>
                            <tbody>
                                <tr *ngFor="let a of applications">
                                    <td class="nowrap">{{ a.createdAt | date: 'd MMM y' }}</td>
                                    <td>{{ a.companyName }}<div class="small muted" *ngIf="a.companyNumber || a.vatNumber">{{ a.companyNumber ? 'Co. ' + a.companyNumber : '' }}{{ a.companyNumber && a.vatNumber ? ' · ' : '' }}{{ a.vatNumber ? 'VAT ' + a.vatNumber : '' }}</div><div class="small muted" *ngIf="a.website">{{ a.website }}</div></td>
                                    <td>{{ a.contactName || '—' }}<div class="small muted">{{ a.email }}<span *ngIf="a.phone"> · {{ a.phone }}</span></div><div class="small muted" *ngIf="!a.customerId">no customer record yet</div></td>
                                    <td class="num-col">{{ fmt(a.requestedLimitMinor, a.currencyCode) }}<div class="small muted">net {{ a.requestedTermsDays }}</div></td>
                                    <td>{{ a.tradingSince || '—' }}<div class="small muted detail-cell" *ngIf="a.tradeReferences">{{ a.tradeReferences }}</div></td>
                                    <td><span class="level-pill" [ngClass]="statusClass(a.status)">{{ a.status }}</span><span class="mini-chip" *ngIf="a.decidedBy === 'auto'" title="Approved automatically by the auto-approval rule">Auto-approved</span><div class="small muted" *ngIf="a.decidedAt">{{ a.decidedAt | date: 'd MMM y' }}<span *ngIf="a.decidedBy"> · {{ a.decidedBy === 'auto' ? 'rule' : a.decidedBy }}</span></div><div class="small muted detail-cell" *ngIf="a.decisionNote">{{ a.decisionNote }}</div></td>
                                    <td>
                                        <div class="case-actions" *ngIf="a.status === 'pending'">
                                            <button class="gbtn gbtn-primary gbtn-sm" (click)="startApprove(a)" [disabled]="!!busyKey">Approve…</button>
                                            <button class="gbtn gbtn-danger gbtn-sm" (click)="startReject(a)" [disabled]="!!busyKey">Reject…</button>
                                        </div>
                                        <div class="case-actions" *ngIf="a.status === 'approved' && a.accountId">
                                            <button class="gbtn gbtn-outline gbtn-sm" (click)="openAccount(a.accountId)">Account</button>
                                        </div>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                        <ng-template #noApps><p class="hint" *ngIf="!appsLoading">No applications{{ appStatus ? ' with status ' + appStatus : '' }}.</p></ng-template>
                        <div class="small muted" *ngFor="let a of applications">
                            <div class="app-message" *ngIf="a.status === 'pending' && a.message"><strong>{{ a.companyName }}:</strong> {{ a.message }}</div>
                        </div>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- ============================================================ INVOICES -->
        <ng-container *ngIf="tab === 'invoices'">
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <div class="picker" style="margin:0">
                                <span class="mode-seg" role="radiogroup" aria-label="Invoices or payment plans">
                                    <button class="seg" role="radio" [attr.aria-checked]="invView === 'invoices'" [class.active]="invView === 'invoices'" (click)="setInvView('invoices')">Invoices</button>
                                    <button class="seg" role="radio" [attr.aria-checked]="invView === 'plans'" [class.active]="invView === 'plans'" (click)="setInvView('plans')">Payment plans<span class="tab-count" *ngIf="activePlans()" style="margin-left:6px">{{ activePlans() }}</span></button>
                                </span>
                            </div>
                            <div class="picker" style="margin:0" *ngIf="invView === 'invoices'">
                                <select class="form-select" [(ngModel)]="invStatus" (ngModelChange)="loadInvoices(true)">
                                    <option value="">All statuses</option>
                                    <option *ngFor="let s of invoiceStatuses" [value]="s.key">{{ s.label }}</option>
                                </select>
                                <label class="check-inline"><input type="checkbox" [(ngModel)]="invOverdueOnly" (ngModelChange)="loadInvoices(true)"> Overdue only</label>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="exportCsv('invoices', {})" [disabled]="busyKey === 'export:invoices'">Export CSV<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadInvoices(false)" [disabled]="invoicesLoading">{{ invoicesLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                            <div class="picker" style="margin:0" *ngIf="invView === 'plans'">
                                <select class="form-select" [(ngModel)]="planStatus" (ngModelChange)="loadPlans()">
                                    <option value="">All statuses</option>
                                    <option *ngFor="let s of planStatuses" [value]="s.key">{{ s.label }}</option>
                                </select>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadPlans()" [disabled]="plansLoading">{{ plansLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                        </div>
                        <ng-container *ngIf="invView === 'invoices'">
                            <p class="hint">Every order paid on account becomes an invoice. Balance = amount + late fees − paid. Overdue invoices are marked by the daily run after the account's grace days — or, with a payment plan, when an instalment is late.</p>
                            <ng-container *ngTemplateOutlet="invoiceTable; context: { rows: invoices, loading: invoicesLoading, showAccount: true }"></ng-container>
                            <div class="pager" *ngIf="invoices.length || invPage > 1">
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="invPage = invPage - 1; loadInvoices(false)" [disabled]="invPage <= 1 || invoicesLoading">← Previous</button>
                                <span class="small muted">Page {{ invPage }}<span *ngIf="invoicesTotal"> · {{ invoicesTotal }} total</span></span>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="invPage = invPage + 1; loadInvoices(false)" [disabled]="!hasMore(invoices.length, invPage, invoicesTotal) || invoicesLoading">Next →</button>
                            </div>
                        </ng-container>
                        <ng-container *ngIf="invView === 'plans'">
                            <p class="hint">A payment plan splits an invoice balance into instalments. While a plan is active, reminders and overdue marking follow the next unpaid instalment, no late fees accrue, and settlements against the invoice pay instalments in order.<span *ngIf="premiumLocked" class="warn-inline"> Payment plans need a licence.</span><span *ngIf="cfg && cfg.allowCustomerPlanRequests"> Customers can request a plan from the storefront; requests arrive by email at the notify address.</span></p>
                            <table class="table" *ngIf="plans.length; else noPlans">
                                <thead><tr><th>Invoice</th><th>Account</th><th>Status</th><th>Progress</th><th>Next due</th><th class="num-col">Remaining</th><th>Created</th><th></th></tr></thead>
                                <tbody>
                                    <ng-container *ngFor="let p of plans">
                                        <tr>
                                            <td class="mono">{{ p.invoiceNumber || ('invoice #' + p.invoiceId) }}<div class="small muted" *ngIf="p.note">{{ p.note }}</div></td>
                                            <td><a href="javascript:void(0)" (click)="openAccount(p.accountId)">{{ p.companyName || p.accountRef || ('#' + p.accountId) }}</a></td>
                                            <td><span class="level-pill" [ngClass]="statusClass(p.status)">{{ p.status }}</span></td>
                                            <td class="nowrap">{{ planPaidCount(p) }} of {{ p.instalments.length }} paid<div class="small exp-soon" *ngIf="planOverdueCount(p)">{{ planOverdueCount(p) }} overdue</div></td>
                                            <td class="nowrap">{{ planNextDue(p) ? (planNextDue(p) | date: 'd MMM y') : '—' }}</td>
                                            <td class="num-col">{{ fmt(planRemainingMinor(p), p.currencyCode) }}</td>
                                            <td class="nowrap">{{ p.createdAt | date: 'd MMM y' }}<div class="small muted" *ngIf="p.createdBy">{{ p.createdBy }}</div></td>
                                            <td><div class="case-actions">
                                                <button class="gbtn gbtn-outline gbtn-sm" (click)="expandedPlanId = expandedPlanId === p.id ? null : p.id">{{ expandedPlanId === p.id ? 'Hide' : 'Instalments' }}</button>
                                                <button class="gbtn gbtn-danger gbtn-sm" *ngIf="p.status === 'active'" (click)="cancelPlan(p)" [disabled]="!!busyKey">Cancel plan</button>
                                            </div></td>
                                        </tr>
                                        <tr *ngIf="expandedPlanId === p.id">
                                            <td colspan="8" style="padding:0 10px 12px">
                                                <ng-container *ngTemplateOutlet="instalmentTable; context: { plan: p }"></ng-container>
                                            </td>
                                        </tr>
                                    </ng-container>
                                </tbody>
                            </table>
                            <ng-template #noPlans><p class="hint" *ngIf="!plansLoading">No payment plans{{ planStatus ? ' with status ' + planStatus : '' }}. Create one from an open invoice's "Plan" action.</p></ng-template>
                        </ng-container>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- Shared instalment table (plan viewer + plans list) -->
        <ng-template #instalmentTable let-plan="plan">
            <table class="table" style="max-width:720px">
                <thead><tr><th>#</th><th>Due</th><th class="num-col">Amount</th><th class="num-col">Paid</th><th>Status</th></tr></thead>
                <tbody>
                    <tr *ngFor="let i of plan.instalments">
                        <td>{{ i.n }}</td>
                        <td class="nowrap" [class.exp-soon]="i.status === 'overdue'">{{ i.dueAt | date: 'd MMM y' }}</td>
                        <td class="num-col">{{ fmt(i.amountMinor, plan.currencyCode) }}</td>
                        <td class="num-col">{{ num(i.paidMinor) > 0 ? fmt(i.paidMinor, plan.currencyCode) : '—' }}</td>
                        <td><span class="level-pill" [ngClass]="i.status === 'paid' ? 'lvl-ok' : (i.status === 'overdue' ? 'lvl-bad' : 'lvl-info')">{{ i.status || 'due' }}</span></td>
                    </tr>
                </tbody>
            </table>
        </ng-template>

        <!-- Shared invoice table (Invoices tab + account detail) -->
        <ng-template #invoiceTable let-rows="rows" let-isLoading="loading" let-showAccount="showAccount">
            <div class="inline-form" *ngIf="invAction">
                <h4 class="inline-form-title">
                    <ng-container *ngIf="invAction.kind === 'write_off'">Write off {{ invAction.inv.invoiceNumber }}</ng-container>
                    <ng-container *ngIf="invAction.kind === 'void'">Void {{ invAction.inv.invoiceNumber }}</ng-container>
                    <ng-container *ngIf="invAction.kind === 'fee'">Add a fee to {{ invAction.inv.invoiceNumber }}</ng-container>
                    <ng-container *ngIf="invAction.kind === 'plan'">Payment plan for {{ invAction.inv.invoiceNumber }}</ng-container>
                    <span class="muted small"> · balance {{ fmt(balanceOf(invAction.inv), invAction.inv.currencyCode) }}</span>
                </h4>
                <p class="hint" *ngIf="invAction.kind === 'write_off'">The remaining balance is written off as bad debt: a write-off ledger entry is created and the invoice closes. This cannot be undone.</p>
                <p class="hint" *ngIf="invAction.kind === 'void'">Only possible while nothing has been paid. The invoice is cancelled and its charge reversed.</p>
                <p class="hint" *ngIf="invAction.kind === 'fee'">A manual late or admin fee. It is added to the invoice balance and appears on the statement.<span *ngIf="premiumLocked" class="warn-inline"> Automatic late fees need a licence.</span></p>
                <p class="hint" *ngIf="invAction.kind === 'plan'">Splits the balance equally across the instalments (the last one takes the rounding). An overdue invoice returns to open, late fees pause, and the customer is emailed the schedule.<span *ngIf="premiumLocked" class="warn-inline"> Payment plans need a licence.</span></p>
                <div class="form-grid">
                    <div class="form-row" *ngIf="invAction.kind === 'fee'"><label>Fee amount ({{ invAction.inv.currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="invAction.amount"></div>
                    <div class="form-row" *ngIf="invAction.kind === 'plan'"><label>Instalments</label><input class="form-input" type="number" min="1" max="60" [(ngModel)]="invAction.instalments"></div>
                    <div class="form-row" *ngIf="invAction.kind === 'plan'"><label>First due</label><input class="form-input" type="date" [(ngModel)]="invAction.startAt"></div>
                    <div class="form-row" *ngIf="invAction.kind === 'plan'"><label>Interval (days)</label><input class="form-input" type="number" min="1" [(ngModel)]="invAction.intervalDays"></div>
                    <div class="form-row wide"><label>Note</label><input class="form-input" type="text" [(ngModel)]="invAction.note"></div>
                </div>
                <div class="small muted" *ngIf="invAction.kind === 'plan' && planPreview().length" style="margin-bottom:10px">
                    Schedule: <span *ngFor="let s of planPreview(); let last = last"><strong>{{ fmt(s.amountMinor, invAction.inv.currencyCode) }}</strong> on {{ s.dueAt | date: 'd MMM y' }}{{ last ? '' : ' · ' }}</span>
                </div>
                <div class="picker">
                    <button class="gbtn" [ngClass]="invAction.kind === 'fee' || invAction.kind === 'plan' ? 'gbtn-primary' : 'gbtn-danger'" (click)="submitInvAction()" [disabled]="busyKey === 'invoice:' + invAction.inv.id || (invAction.kind === 'fee' && toMinor(invAction.amount) <= 0) || (invAction.kind === 'plan' && num(invAction.instalments) < 1)">{{ busyKey === 'invoice:' + invAction.inv.id ? 'Working…' : (invAction.kind === 'write_off' ? 'Write off' : (invAction.kind === 'void' ? 'Void invoice' : (invAction.kind === 'plan' ? 'Create plan' : 'Add fee'))) }}</button>
                    <button class="gbtn gbtn-ghost" (click)="cancelInvAction()">Cancel</button>
                </div>
            </div>
            <div class="inline-form" *ngIf="planView">
                <div class="row-between">
                    <h4 class="inline-form-title" style="margin:0">Payment plan — {{ planView.inv.invoiceNumber }} <span class="level-pill" *ngIf="planView.plan" [ngClass]="statusClass(planView.plan.status)">{{ planView.plan.status }}</span></h4>
                    <div class="picker" style="margin:0">
                        <button class="gbtn gbtn-outline gbtn-sm" (click)="viewPlan(planView.inv)" [disabled]="planViewLoading">{{ planViewLoading ? 'Loading…' : 'Refresh' }}</button>
                        <button class="gbtn gbtn-ghost gbtn-sm" (click)="planView = null">Close</button>
                    </div>
                </div>
                <ng-container *ngIf="planView.plan; else noPlanYet">
                    <p class="hint" *ngIf="planView.plan.note">{{ planView.plan.note }}</p>
                    <ng-container *ngTemplateOutlet="instalmentTable; context: { plan: planView.plan }"></ng-container>
                    <div class="picker" *ngIf="planView.plan.status === 'active'" style="margin-top:10px">
                        <input class="form-input" type="text" style="min-width:260px" placeholder="Reason for cancelling (optional)" [(ngModel)]="planCancelNote">
                        <button class="gbtn gbtn-danger gbtn-sm" (click)="cancelPlan(planView.plan, planView.inv)" [disabled]="!!busyKey">Cancel plan</button>
                        <span class="small muted">The invoice goes back to its original due date; if that has passed it becomes overdue again.</span>
                    </div>
                </ng-container>
                <ng-template #noPlanYet><p class="hint" *ngIf="!planViewLoading">No plan is recorded for this invoice.</p></ng-template>
            </div>
            <div class="update-banner" *ngIf="lastPayLink" style="margin-bottom:12px">
                <div><strong>💳 Pay link for {{ lastPayLink.invoiceNumber }}</strong> — <a [href]="lastPayLink.url" target="_blank" class="mono small">{{ lastPayLink.url }}</a></div>
                <div class="actions">
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="copyText(lastPayLink.url)">Copy</button>
                    <button class="gbtn gbtn-outline gbtn-sm" (click)="lastPayLink = null">Dismiss</button>
                </div>
            </div>
            <table class="table" *ngIf="rows.length; else noInvoices">
                <thead>
                    <tr><th>Invoice</th><th *ngIf="showAccount">Account</th><th>Order</th><th>Issued</th><th>Due</th><th>Status</th><th>Plan</th><th class="num-col">Amount</th><th class="num-col">Paid</th><th class="num-col">Balance</th><th></th></tr>
                </thead>
                <tbody>
                    <tr *ngFor="let inv of rows; trackBy: trackById">
                        <td class="mono">{{ inv.invoiceNumber }}<div class="small muted" *ngIf="inv.purchaseOrder">PO {{ inv.purchaseOrder }}</div></td>
                        <td *ngIf="showAccount"><a href="javascript:void(0)" (click)="openAccount(inv.accountId)">{{ inv.companyName || inv.accountRef || ('#' + inv.accountId) }}</a><div class="small muted" *ngIf="inv.emailAddress">{{ inv.emailAddress }}</div></td>
                        <td><a *ngIf="inv.orderId" [routerLink]="['/orders', inv.orderId]">{{ inv.orderCode || inv.orderId }}</a>
                            <ng-container *ngIf="!inv.orderId">
                                <span class="mini-chip" title="Raised by hand, no order">manual</span>
                                <details *ngIf="inv.lines?.length" class="small"><summary>{{ inv.lines.length }} line{{ inv.lines.length === 1 ? '' : 's' }}</summary>
                                    <div *ngFor="let l of inv.lines">{{ l.description }} — {{ l.quantity }} × {{ fmt(l.unitPriceMinor, inv.currencyCode) }} = {{ fmt(l.totalMinor, inv.currencyCode) }}</div>
                                </details>
                            </ng-container></td>
                        <td class="nowrap">{{ inv.issuedAt | date: 'd MMM y' }}</td>
                        <td class="nowrap" [class.exp-soon]="inv.status === 'overdue'">{{ inv.dueAt | date: 'd MMM y' }}<div class="small" *ngIf="num(inv.daysOverdue) > 0">{{ inv.daysOverdue }} days late</div></td>
                        <td><span class="level-pill" [ngClass]="statusClass(inv.status)">{{ invStatusLabel(inv.status) }}</span><div class="small muted" *ngIf="inv.payLinkRef">pay link sent</div></td>
                        <td>
                            <ng-container *ngIf="planOf(inv); else noPlanCell">
                                <a href="javascript:void(0)" class="level-pill" [ngClass]="planClass(planOf(inv))" (click)="viewPlan(inv)" title="View the instalment schedule">{{ planLabel(planOf(inv)) }}</a>
                                <div class="small muted" *ngIf="planNextDue(planOf(inv))">next {{ planNextDue(planOf(inv)) | date: 'd MMM' }}</div>
                            </ng-container>
                            <ng-template #noPlanCell><span class="muted">—</span></ng-template>
                        </td>
                        <td class="num-col">{{ fmt(inv.amountMinor, inv.currencyCode) }}<div class="small muted" *ngIf="num(inv.lateFeeMinor) > 0">+ {{ fmt(inv.lateFeeMinor, inv.currencyCode) }} fees</div></td>
                        <td class="num-col">{{ fmt(inv.paidMinor, inv.currencyCode) }}</td>
                        <td class="num-col"><strong>{{ fmt(balanceOf(inv), inv.currencyCode) }}</strong></td>
                        <td>
                            <div class="case-actions" *ngIf="isOpenInvoice(inv)">
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="payLink(inv)" [disabled]="busyKey === 'paylink:' + inv.id" title="Create a Stripe Checkout link to send to the customer">{{ busyKey === 'paylink:' + inv.id ? 'Creating…' : 'Pay link' }}</button>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="remind(inv)" [disabled]="!!busyKey" title="E-mail the customer a payment reminder for this invoice now">{{ busyKey === 'remind:' + inv.id ? 'Sending…' : 'Remind' }}</button>
                                <button class="gbtn gbtn-ghost gbtn-sm" *ngIf="!planOf(inv)" (click)="startInvAction(inv, 'plan')" [disabled]="!!busyKey" title="Split the balance into instalments">Plan<span class="lock" *ngIf="premiumLocked">🔒</span></button>
                                <button class="gbtn gbtn-ghost gbtn-sm" *ngIf="planOf(inv)" (click)="viewPlan(inv)" [disabled]="!!busyKey">View plan</button>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="startInvAction(inv, 'fee')" [disabled]="!!busyKey">Fee</button>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="startInvAction(inv, 'void')" [disabled]="!!busyKey || num(inv.paidMinor) > 0" [title]="num(inv.paidMinor) > 0 ? 'Cannot void a part-paid invoice' : ''">Void</button>
                                <button class="gbtn gbtn-danger gbtn-sm" (click)="startInvAction(inv, 'write_off')" [disabled]="!!busyKey">Write off</button>
                            </div>
                            <span class="small muted" *ngIf="!isOpenInvoice(inv) && inv.paidAt">paid {{ inv.paidAt | date: 'd MMM y' }}</span>
                        </td>
                    </tr>
                </tbody>
            </table>
            <ng-template #noInvoices><p class="hint" *ngIf="!isLoading">No invoices match.</p></ng-template>
        </ng-template>

        <!-- ============================================================ SETTLEMENTS -->
        <ng-container *ngIf="tab === 'settlements'">
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Settlements</h3>
                            <div class="picker" style="margin:0">
                                <select class="form-select" [(ngModel)]="setMethod" (ngModelChange)="loadSettlements(true)">
                                    <option value="">All methods</option>
                                    <option *ngFor="let m of settlementMethods" [value]="m.key">{{ m.label }}</option>
                                </select>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="exportCsv('settlements', {})" [disabled]="busyKey === 'export:settlements'">Export CSV<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadSettlements(false)" [disabled]="settlementsLoading">{{ settlementsLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                        </div>
                        <p class="hint">Money received against accounts — recorded by hand, or automatically when a customer pays a card link or tops up their funds. A row with no invoice allocations is money held as funds. Refunding reverses the allocations proportionally and reopens the invoices.</p>

                        <div class="inline-form" *ngIf="refundTarget">
                            <h4 class="inline-form-title">Refund settlement #{{ refundTarget.id }} <span class="muted small">· {{ fmt(refundTarget.amountMinor, refundTarget.currencyCode) }} by {{ methodLabel(refundTarget.method) }}</span></h4>
                            <p class="hint">Records the refund on the ledger and reverses the invoice allocations. For card settlements, issue the refund in Stripe as well — this does not move money.</p>
                            <div class="form-grid">
                                <div class="form-row"><label>Amount to refund ({{ refundTarget.currencyCode }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="refundForm.amount"></div>
                                <div class="form-row wide"><label>Note</label><input class="form-input" type="text" [(ngModel)]="refundForm.note"></div>
                            </div>
                            <div class="picker">
                                <button class="gbtn gbtn-danger" (click)="submitRefund()" [disabled]="busyKey === 'settlement:' + refundTarget.id || toMinor(refundForm.amount) <= 0 || toMinor(refundForm.amount) > num(refundTarget.amountMinor)">{{ busyKey === 'settlement:' + refundTarget.id ? 'Refunding…' : 'Record refund' }}</button>
                                <button class="gbtn gbtn-ghost" (click)="cancelRefund()">Cancel</button>
                            </div>
                        </div>

                        <table class="table" *ngIf="settlements.length; else noSettlements">
                            <thead><tr><th>Received</th><th>Account</th><th>Method</th><th>Reference</th><th class="num-col">Amount</th><th class="num-col">Unallocated</th><th>Status</th><th>By</th><th></th></tr></thead>
                            <tbody>
                                <tr *ngFor="let s of settlements; trackBy: trackById">
                                    <td class="nowrap">{{ s.receivedAt | date: 'd MMM y' }}</td>
                                    <td><a href="javascript:void(0)" (click)="openAccount(s.accountId)">{{ s.companyName || s.accountRef || ('#' + s.accountId) }}</a></td>
                                    <td>{{ methodLabel(s.method) }}<div class="small muted" *ngIf="isFundsRow(s)">Funds top-up / deposit</div></td>
                                    <td class="mono small">{{ s.reference || '—' }}<div class="muted" *ngIf="s.providerRef">{{ s.providerRef }}</div><div class="muted" *ngIf="s.note">{{ s.note }}</div></td>
                                    <td class="num-col">{{ fmt(s.amountMinor, s.currencyCode) }}<div class="small muted" *ngIf="allocationCount(s)">{{ allocationCount(s) }} invoice{{ allocationCount(s) === 1 ? '' : 's' }}</div></td>
                                    <td class="num-col">{{ num(s.unallocatedMinor) > 0 ? fmt(s.unallocatedMinor, s.currencyCode) : '—' }}</td>
                                    <td><span class="level-pill" [ngClass]="statusClass(s.status)">{{ s.status }}</span></td>
                                    <td class="small">{{ s.actorName || '—' }}</td>
                                    <td><div class="case-actions" *ngIf="s.status === 'completed'"><button class="gbtn gbtn-danger gbtn-sm" (click)="startRefund(s)" [disabled]="!!busyKey">Refund…</button></div></td>
                                </tr>
                            </tbody>
                        </table>
                        <ng-template #noSettlements><p class="hint" *ngIf="!settlementsLoading">No settlements recorded yet.</p></ng-template>
                        <div class="pager" *ngIf="settlements.length || setPage > 1">
                            <button class="gbtn gbtn-ghost gbtn-sm" (click)="setPage = setPage - 1; loadSettlements(false)" [disabled]="setPage <= 1 || settlementsLoading">← Previous</button>
                            <span class="small muted">Page {{ setPage }}<span *ngIf="settlementsTotal"> · {{ settlementsTotal }} total</span></span>
                            <button class="gbtn gbtn-ghost gbtn-sm" (click)="setPage = setPage + 1; loadSettlements(false)" [disabled]="!hasMore(settlements.length, setPage, settlementsTotal) || settlementsLoading">Next →</button>
                        </div>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- ============================================================ INVITATIONS -->
        <ng-container *ngIf="tab === 'invitations'">
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Credit invitations</h3>
                            <div class="picker" style="margin:0">
                                <span class="mode-seg" role="radiogroup" aria-label="Invitation status">
                                    <button class="seg" role="radio" *ngFor="let s of invitationStatuses" [attr.aria-checked]="invitationStatus === s.key" [class.active]="invitationStatus === s.key" (click)="setInvitationStatus(s.key)">{{ s.label }}</button>
                                    <button class="seg" role="radio" [attr.aria-checked]="invitationStatus === ''" [class.active]="invitationStatus === ''" (click)="setInvitationStatus('')">All</button>
                                </span>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadInvitations()" [disabled]="invitationsLoading">{{ invitationsLoading ? 'Loading…' : 'Refresh' }}</button>
                                <button class="gbtn gbtn-primary gbtn-sm" (click)="inviteOpen = !inviteOpen">{{ inviteOpen ? 'Close' : 'Invite a business' }}<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                            </div>
                        </div>
                        <p class="hint">Invite a business to trade on account without an application: they receive an email with the offered limit and terms and a link that opens the account as soon as they accept while signed in with that email address. Invitations expire after {{ cfg?.invitationDays || 14 }} days (Settings → Reviews and invitations).<span *ngIf="premiumLocked" class="warn-inline"> Invitations need a licence.</span></p>

                        <div class="inline-form" *ngIf="inviteOpen">
                            <h4 class="inline-form-title">Invite a business</h4>
                            <div class="form-grid">
                                <div class="form-row"><label>Email</label><input class="form-input" type="email" [(ngModel)]="inviteForm.email" placeholder="accounts@company.com"></div>
                                <div class="form-row"><label>Company name <small>(optional)</small></label><input class="form-input" type="text" [(ngModel)]="inviteForm.companyName"></div>
                                <div class="form-row"><label>Credit limit ({{ cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="inviteForm.creditLimit"></div>
                                <div class="form-row"><label>Terms (days)</label><input class="form-input" type="number" min="0" [(ngModel)]="inviteForm.termsDays"></div>
                                <div class="form-row wide"><label>Message <small>(optional, included in the email)</small></label><textarea class="form-input" rows="2" [(ngModel)]="inviteForm.message" placeholder="e.g. Thanks for your enquiry — here is the trade account we discussed."></textarea></div>
                            </div>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="submitInvite()" [disabled]="busyKey === 'invitation:create' || !inviteForm.email || inviteForm.creditLimit === ''">{{ busyKey === 'invitation:create' ? 'Sending…' : 'Send invitation' }}</button>
                                <button class="gbtn gbtn-ghost" (click)="inviteOpen = false">Cancel</button>
                            </div>
                        </div>

                        <div class="update-banner" *ngIf="lastInviteLink" style="margin-bottom:12px">
                            <div><strong>✉️ Invitation sent to {{ lastInviteLink.email }}</strong><span *ngIf="lastInviteLink.url"> — <a [href]="lastInviteLink.url" target="_blank" class="mono small">{{ lastInviteLink.url }}</a></span></div>
                            <div class="actions">
                                <button class="gbtn gbtn-outline gbtn-sm" *ngIf="lastInviteLink.url" (click)="copyText(lastInviteLink.url)">Copy link</button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="lastInviteLink = null">Dismiss</button>
                            </div>
                        </div>

                        <table class="table" *ngIf="invitations.length; else noInvitations">
                            <thead><tr><th>Sent</th><th>Business</th><th class="num-col">Offer</th><th>Status</th><th>Emails</th><th>By</th><th></th></tr></thead>
                            <tbody>
                                <tr *ngFor="let i of invitations">
                                    <td class="nowrap">{{ i.createdAt | date: 'd MMM y' }}</td>
                                    <td>{{ i.companyName || '—' }}<div class="small muted">{{ i.email }}</div><div class="small muted" *ngIf="i.customerId">customer #{{ i.customerId }}</div><div class="small muted detail-cell" *ngIf="i.message">{{ i.message }}</div></td>
                                    <td class="num-col">{{ fmt(i.creditLimitMinor, i.currencyCode) }}<div class="small muted">net {{ i.termsDays }}</div></td>
                                    <td>
                                        <span class="level-pill" [ngClass]="invitationClass(i)">{{ invitationStatusLabel(i) }}</span>
                                        <div class="small muted" *ngIf="i.status === 'pending'">{{ invitationExpired(i) ? 'expired' : 'expires' }} {{ i.expiresAt | date: 'd MMM y' }}</div>
                                        <div class="small muted" *ngIf="i.status === 'accepted' && i.acceptedAt">accepted {{ i.acceptedAt | date: 'd MMM y' }}</div>
                                    </td>
                                    <td class="small">{{ num(i.sentCount) || 0 }} sent<div class="muted" *ngIf="i.lastSentAt">last {{ i.lastSentAt | date: 'd MMM y' }}</div></td>
                                    <td class="small">{{ i.createdBy || '—' }}</td>
                                    <td><div class="case-actions">
                                        <button class="gbtn gbtn-outline gbtn-sm" *ngIf="i.status === 'accepted' && i.accountId" (click)="openAccount(i.accountId)">Account</button>
                                        <button class="gbtn gbtn-ghost gbtn-sm" *ngIf="i.status === 'pending' && inviteLink(i)" (click)="copyText(inviteLink(i), 'Accept link copied to the clipboard')" title="Copy the accept link to send by hand">Copy link</button>
                                        <button class="gbtn gbtn-outline gbtn-sm" *ngIf="i.status === 'pending' || i.status === 'expired'" (click)="resendInvitation(i)" [disabled]="busyKey === 'invitation:' + i.id">{{ busyKey === 'invitation:' + i.id ? 'Sending…' : 'Resend' }}</button>
                                        <button class="gbtn gbtn-danger gbtn-sm" *ngIf="i.status === 'pending'" (click)="revokeInvitation(i)" [disabled]="!!busyKey">Revoke</button>
                                    </div></td>
                                </tr>
                            </tbody>
                        </table>
                        <ng-template #noInvitations><p class="hint" *ngIf="!invitationsLoading">No invitations{{ invitationStatus ? ' with status ' + invitationStatus : '' }}.</p></ng-template>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- ============================================================ LOYALTY -->
        <ng-container *ngIf="tab === 'loyalty'">
            <vdr-page-block>
                <div class="card top-bar">
                    <div class="card-block">
                        <div class="row-between">
                            <div>
                                <h3 class="step-title">{{ loyaltyCfg?.programmeName || 'Loyalty points' }} <span class="level-pill" [ngClass]="loyaltyCfg?.enabled && !premiumLocked ? 'lvl-ok' : ''">{{ !loyaltyCfg ? '…' : (premiumLocked ? 'licence required' : (loyaltyCfg.enabled ? 'live' : 'off')) }}</span></h3>
                                <p class="hint" style="margin-bottom:0">Customers earn points on settled orders and on invoices you raise by hand once they are paid, and redeem them at checkout as a discount or against an open credit invoice (booked as a credit note on it). Tiers multiply earning by lifetime points; unused points expire.<span *ngIf="premiumLocked" class="warn-inline"> The loyalty programme needs a licence — nothing is earned or redeemed until one is active.</span></p>
                            </div>
                            <div class="picker" style="margin:0">
                                <ng-container *ngIf="channels.length > 1">
                                    <span class="lbl">Channel</span>
                                    <select class="form-select" [(ngModel)]="settingsChannelId" (ngModelChange)="loadLoyalty()">
                                        <option *ngFor="let c of channels" [ngValue]="c.id">{{ c.code }}</option>
                                    </select>
                                </ng-container>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="exportLoyaltyCsv()" [disabled]="busyKey === 'export:loyalty'">Export CSV<span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></button>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadLoyalty()" [disabled]="loyaltyStatsLoading">{{ loyaltyStatsLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                        </div>
                        <div class="kpi-row" style="margin-top:12px">
                            <div class="kpi"><div class="kpi-label">Members</div><div class="kpi-num">{{ statNum('members') | number }}</div><div class="kpi-sub">customers with a points balance</div></div>
                            <div class="kpi"><div class="kpi-label">Points outstanding</div><div class="kpi-num">{{ statNum('pointsOutstanding') | number }}</div><div class="kpi-sub">worth {{ fmt(statNum('valueOutstandingMinor'), dashCurrency()) }}</div></div>
                            <div class="kpi"><div class="kpi-label">Earned · 30 days</div><div class="kpi-num">{{ statNum('earnedLast30') | number }}</div><div class="kpi-sub">points</div></div>
                            <div class="kpi"><div class="kpi-label">Redeemed · 30 days</div><div class="kpi-num">{{ statNum('redeemedLast30') | number }}</div><div class="kpi-sub">points</div></div>
                        </div>
                    </div>
                </div>
            </vdr-page-block>

            <vdr-page-block *ngIf="loyaltyDetail">
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <div>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="closeLoyaltyAccount()">← All members</button>
                            </div>
                            <div class="picker" style="margin:0">
                                <a *ngIf="loyaltyDetail.customerId" [routerLink]="['/customer/customers', loyaltyDetail.customerId]" class="gbtn gbtn-outline gbtn-sm">Customer record ↗</a>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="openLoyaltyAccount(loyaltyDetail)" [disabled]="loyaltyDetailLoading">{{ loyaltyDetailLoading ? 'Loading…' : 'Refresh' }}</button>
                            </div>
                        </div>
                        <h3 class="step-title" style="font-size:18px">{{ memberName(loyaltyDetail) || ('customer #' + loyaltyDetail.customerId) }} <span class="level-pill lvl-info" *ngIf="loyaltyDetail.tier">{{ loyaltyDetail.tier }}</span></h3>
                        <div class="small muted" *ngIf="memberEmail(loyaltyDetail)">{{ memberEmail(loyaltyDetail) }}</div>
                        <div class="kpi-row" style="margin:12px 0">
                            <div class="kpi"><div class="kpi-label">Balance</div><div class="kpi-num">{{ num(loyaltyDetail.balancePoints) | number }}</div><div class="kpi-sub">worth {{ fmt(pointsValueMinor(loyaltyDetail.balancePoints), dashCurrency()) }}</div></div>
                            <div class="kpi"><div class="kpi-label">Lifetime</div><div class="kpi-num">{{ num(loyaltyDetail.lifetimePoints) | number }}</div><div class="kpi-sub" *ngIf="loyaltyDetail.nextTier">{{ num(loyaltyDetail.nextTier.pointsToGo) | number }} to {{ loyaltyDetail.nextTier.name }}</div><div class="kpi-sub" *ngIf="!loyaltyDetail.nextTier">top tier reached</div></div>
                            <div class="kpi"><div class="kpi-label">Expiring soon</div><div class="kpi-num">{{ loyaltyDetail.expiringSoon ? (num(loyaltyDetail.expiringSoon.points) | number) : '—' }}</div><div class="kpi-sub" *ngIf="loyaltyDetail.expiringSoon?.at">on {{ loyaltyDetail.expiringSoon.at | date: 'd MMM y' }}</div></div>
                        </div>
                        <div class="two-col">
                            <div>
                                <div class="subsection-title" style="margin-top:0">Adjust points</div>
                                <div class="form-grid">
                                    <div class="form-row"><label>Points <small>(negative to deduct)</small></label><input class="form-input" type="number" step="1" [(ngModel)]="adjustForm.points" placeholder="e.g. 500 or -200"></div>
                                    <div class="form-row"><label>Note <small>(shown to the customer)</small></label><input class="form-input" type="text" [(ngModel)]="adjustForm.note" placeholder="e.g. goodwill for late delivery"></div>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary gbtn-sm" (click)="submitAdjust()" [disabled]="busyKey === 'loyalty:adjust' || !num(adjustForm.points) || !adjustForm.note">{{ busyKey === 'loyalty:adjust' ? 'Saving…' : 'Apply adjustment' }}<span class="lock" *ngIf="premiumLocked">🔒</span></button>
                                </div>
                            </div>
                            <div>
                                <div class="row-between" style="margin-bottom:0">
                                    <div class="subsection-title" style="margin-top:0">Transactions</div>
                                    <button class="gbtn gbtn-ghost gbtn-sm" (click)="loadLoyaltyTx()" [disabled]="loyaltyTxLoading">{{ loyaltyTxLoading ? 'Loading…' : 'Refresh' }}</button>
                                </div>
                                <table class="table" *ngIf="loyaltyTx.length; else noTx">
                                    <thead><tr><th>When</th><th>Kind</th><th class="num-col">Points</th><th>Detail</th></tr></thead>
                                    <tbody>
                                        <tr *ngFor="let t of loyaltyTx; trackBy: trackById">
                                            <td class="nowrap">{{ t.createdAt | date: 'd MMM y, HH:mm' }}</td>
                                            <td><span class="level-pill" [ngClass]="txClass(t.kind)">{{ txLabel(t.kind) }}</span><div class="small muted" *ngIf="t.status && t.status !== 'final'">{{ t.status }}</div></td>
                                            <td class="num-col" [class.exp-soon]="num(t.points) < 0">{{ num(t.points) > 0 ? '+' : '' }}{{ num(t.points) | number }}</td>
                                            <td class="detail-cell small"><a *ngIf="t.orderId" [routerLink]="['/orders', t.orderId]">{{ t.orderCode || ('order #' + t.orderId) }}</a><span *ngIf="t.valueMinor != null"> · {{ fmt(t.valueMinor, dashCurrency()) }}</span><span *ngIf="t.note"> · {{ t.note }}</span><span *ngIf="t.expiresAt" class="muted"> · expires {{ t.expiresAt | date: 'd MMM y' }}</span><span *ngIf="t.actorName" class="muted"> · {{ t.actorName }}</span></td>
                                        </tr>
                                    </tbody>
                                </table>
                                <ng-template #noTx><p class="hint" *ngIf="!loyaltyTxLoading">No transactions yet.</p></ng-template>
                                <div class="pager" *ngIf="loyaltyTx.length || loyaltyTxPage > 1">
                                    <button class="gbtn gbtn-ghost gbtn-sm" (click)="loyaltyTxPage = loyaltyTxPage - 1; loadLoyaltyTx()" [disabled]="loyaltyTxPage <= 1 || loyaltyTxLoading">← Previous</button>
                                    <span class="small muted">Page {{ loyaltyTxPage }}</span>
                                    <button class="gbtn gbtn-ghost gbtn-sm" (click)="loyaltyTxPage = loyaltyTxPage + 1; loadLoyaltyTx()" [disabled]="!hasMore(loyaltyTx.length, loyaltyTxPage, loyaltyTxTotal) || loyaltyTxLoading">Next →</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            </vdr-page-block>

            <vdr-page-block *ngIf="!loyaltyDetail">
                <div class="two-col">
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Programme settings <small>per channel</small></h3>
                            <p class="hint" *ngIf="loyaltyCfgLoading">Loading…</p>
                            <ng-container *ngIf="loyaltyCfg">
                                <div class="form-grid">
                                    <div class="form-row"><label>Programme <span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></label>
                                        <span class="gb-switch-group">
                                            <button class="gb-switch" role="switch" [attr.aria-checked]="!!loyaltyCfg.enabled" [class.on]="!!loyaltyCfg.enabled" (click)="loyaltyCfg.enabled = !loyaltyCfg.enabled"><span class="gb-switch-knob"></span></button>
                                            <span class="gb-switch-label">{{ loyaltyCfg.enabled ? 'Enabled — customers earn and redeem' : 'Off' }}</span>
                                        </span>
                                    </div>
                                    <div class="form-row"><label>Programme name <small>(shown at checkout and in emails)</small></label><input class="form-input" type="text" maxlength="64" [(ngModel)]="loyaltyCfg.programmeName" placeholder="Reward points"></div>
                                    <div class="form-row"><label>Points earned per {{ fmt(100, dashCurrency()) }} spent</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="loyaltyCfg.earnPointsPer100Minor"></div>
                                    <div class="form-row"><label>Value of one point <small>(minor units, e.g. pence)</small></label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="loyaltyCfg.redeemValueMinorPerPoint"><div class="hint">{{ examplePoints() | number }} points = {{ fmt(pointsValueMinor(examplePoints()), dashCurrency()) }}</div></div>
                                    <div class="form-row"><label>Minimum redemption <small>(points)</small></label><input class="form-input" type="number" min="0" [(ngModel)]="loyaltyCfg.minRedeemPoints"></div>
                                    <div class="form-row"><label>Max % of an order paid with points</label><input class="form-input" type="number" min="0" max="100" [(ngModel)]="loyaltyCfg.maxRedeemPercent"></div>
                                    <div class="form-row"><label>Points expire after <small>(months; blank = never)</small></label><input class="form-input" type="number" min="1" [(ngModel)]="loyaltyCfg.expiryMonths"></div>
                                    <div class="form-row"><label>Sign-up bonus <small>(points on first activity)</small></label><input class="form-input" type="number" min="0" [(ngModel)]="loyaltyCfg.signupBonusPoints"></div>
                                    <div class="form-row wide"><label>Orders paid on account</label>
                                        <span class="gb-switch-group">
                                            <button class="gb-switch" role="switch" [attr.aria-checked]="!!loyaltyCfg.earnOnAccountOrders" [class.on]="!!loyaltyCfg.earnOnAccountOrders" (click)="loyaltyCfg.earnOnAccountOrders = !loyaltyCfg.earnOnAccountOrders"><span class="gb-switch-knob"></span></button>
                                            <span class="gb-switch-label">{{ loyaltyCfg.earnOnAccountOrders ? 'Earn points on Pay-on-Account orders too' : 'Only card and other settled payments earn points' }}</span>
                                        </span>
                                    </div>
                                </div>
                                <div class="subsection-title">Tiers <small class="muted" style="text-transform:none;letter-spacing:0;font-weight:500">by lifetime points; the multiplier scales earning</small></div>
                                <div class="tier-grid tier-head"><span>Name</span><span>From lifetime points</span><span>Multiplier</span><span></span></div>
                                <div class="tier-grid" *ngFor="let t of loyaltyCfg.tiers; let i = index">
                                    <input class="form-input" type="text" maxlength="64" [(ngModel)]="t.name" placeholder="Silver">
                                    <input class="form-input" type="number" min="0" [(ngModel)]="t.minLifetimePoints">
                                    <input class="form-input" type="number" step="0.05" min="0" [(ngModel)]="t.multiplier">
                                    <button class="gbtn gbtn-ghost gbtn-sm" type="button" (click)="removeTier(i)" title="Remove tier">✕</button>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-outline gbtn-sm" type="button" (click)="addTier()">Add tier</button>
                                    <span class="small muted" *ngIf="!loyaltyCfg.tiers.length">No tiers — every member earns at the base rate.</span>
                                </div>
                                <div class="picker">
                                    <button class="gbtn gbtn-primary" (click)="saveLoyaltyConfig()" [disabled]="loyaltyCfgSaving">{{ loyaltyCfgSaving ? 'Saving…' : 'Save programme' }}</button>
                                </div>
                            </ng-container>
                            <p class="hint" *ngIf="!loyaltyCfg && !loyaltyCfgLoading">{{ loyaltyCfgError || 'The programme settings could not be loaded.' }}</p>
                        </div>
                    </div>
                    <div class="card">
                        <div class="card-block">
                            <div class="row-between">
                                <h3 class="step-title">Members</h3>
                                <div class="picker" style="margin:0">
                                    <input class="form-input" style="min-width:200px" type="text" placeholder="Search name or email…" [(ngModel)]="loyaltySearch" (keyup.enter)="loadLoyaltyMembers(true)">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="loadLoyaltyMembers(true)" [disabled]="loyaltyMembersLoading">{{ loyaltyMembersLoading ? 'Loading…' : 'Search' }}</button>
                                </div>
                            </div>
                            <table class="table" *ngIf="loyaltyMembers.length; else noLoyaltyMembers">
                                <thead><tr><th>Customer</th><th>Tier</th><th class="num-col">Balance</th><th class="num-col">Lifetime</th><th></th></tr></thead>
                                <tbody>
                                    <tr *ngFor="let m of loyaltyMembers; trackBy: trackById">
                                        <td><a href="javascript:void(0)" (click)="openLoyaltyAccount(m)">{{ memberName(m) || ('customer #' + m.customerId) }}</a><div class="small muted" *ngIf="memberEmail(m)">{{ memberEmail(m) }}</div></td>
                                        <td><span class="level-pill lvl-info" *ngIf="m.tier">{{ m.tier }}</span><span class="muted" *ngIf="!m.tier">—</span></td>
                                        <td class="num-col">{{ num(m.balancePoints) | number }}<div class="small muted">{{ fmt(pointsValueMinor(m.balancePoints), dashCurrency()) }}</div></td>
                                        <td class="num-col">{{ num(m.lifetimePoints) | number }}</td>
                                        <td><div class="case-actions"><button class="gbtn gbtn-outline gbtn-sm" (click)="openLoyaltyAccount(m)">Open</button></div></td>
                                    </tr>
                                </tbody>
                            </table>
                            <ng-template #noLoyaltyMembers><p class="hint" *ngIf="!loyaltyMembersLoading">No members yet — accounts are created the first time a customer earns points.</p></ng-template>
                            <div class="pager" *ngIf="loyaltyMembers.length || loyaltyPage > 1">
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="loyaltyPage = loyaltyPage - 1; loadLoyaltyMembers(false)" [disabled]="loyaltyPage <= 1 || loyaltyMembersLoading">← Previous</button>
                                <span class="small muted">Page {{ loyaltyPage }}<span *ngIf="loyaltyTotal"> · {{ loyaltyTotal }} total</span></span>
                                <button class="gbtn gbtn-ghost gbtn-sm" (click)="loyaltyPage = loyaltyPage + 1; loadLoyaltyMembers(false)" [disabled]="!hasMore(loyaltyMembers.length, loyaltyPage, loyaltyTotal) || loyaltyMembersLoading">Next →</button>
                            </div>
                            <div class="subsection-title">Storefront</div>
                            <ul class="feature-list">
                                <li><span class="status-dot" [class.on]="!!loyaltyCfg?.enabled && !premiumLocked"></span> <span><code class="mono">GET /business-credit/my/loyalty</code> — balance, tier, earn and redeem rules for the account page</span></li>
                                <li><span class="status-dot" [class.on]="!!loyaltyCfg?.enabled && !premiumLocked"></span> <span><code class="mono">POST /business-credit/my/loyalty/redeem</code> with <code class="mono">points</code> in the body — applies a discount to the active order; <code class="mono">POST …/unredeem</code> removes it</span></li>
                                <li><span class="status-dot" [class.on]="!!loyaltyCfg?.enabled && !premiumLocked"></span> <span><code class="mono">GET /business-credit/loyalty/preview?amountMinor=</code> — "earn N points" hint for product pages</span></li>
                            </ul>
                        </div>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>

        <!-- ============================================================ SETTINGS -->
        <ng-container *ngIf="tab === 'settings'">
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <div class="row-between">
                            <h3 class="step-title">Channel configuration</h3>
                            <div class="picker" style="margin:0" *ngIf="channels.length > 1">
                                <span class="lbl">Channel</span>
                                <select class="form-select" [(ngModel)]="settingsChannelId" (ngModelChange)="loadConfig()">
                                    <option *ngFor="let c of channels" [ngValue]="c.id">{{ c.code }}</option>
                                </select>
                            </div>
                        </div>
                        <p class="hint" *ngIf="cfgLoading">Loading…</p>
                        <ng-container *ngIf="cfg">
                            <div class="subsection-title">Credit terms</div>
                            <div class="form-grid">
                                <div class="form-row"><label>Currency</label><input class="form-input" type="text" maxlength="8" [(ngModel)]="cfg.currencyCode" placeholder="GBP"></div>
                                <div class="form-row"><label>Default terms (days)</label><input class="form-input" type="number" min="0" [(ngModel)]="cfg.defaultTermsDays"></div>
                                <div class="form-row"><label>Default credit limit ({{ cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="cfgDefaultLimit"></div>
                                <div class="form-row"><label>A {{ fmt(0, cfgCurrency()) }} credit limit means</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.zeroLimitNoLimit" [class.on]="!!cfg.zeroLimitNoLimit" (click)="cfg.zeroLimitNoLimit = !cfg.zeroLimitNoLimit"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.zeroLimitNoLimit ? 'No fixed limit: they pay on account on their agreed terms, with no cap' : 'Prepaid funds only: they can spend only money paid in ahead' }}</span>
                                    </span>
                                    <div class="hint">Either way, overdue invoices, a suspended account and a purchase-order requirement still stop new orders on account.</div>
                                </div>
                                <div class="form-row"><label>Grace days <small>(after due date before an invoice is overdue)</small></label><input class="form-input" type="number" min="0" [(ngModel)]="cfg.graceDays"></div>
                                <div class="form-row"><label>Invoice prefix</label><input class="form-input" type="text" maxlength="16" [(ngModel)]="cfg.invoicePrefix" placeholder="INV-"><div class="hint">Next number: <span class="mono">{{ cfg.invoicePrefix }}{{ padSeq(cfg.invoiceSequence) }}</span></div></div>
                                <div class="form-row"><label>Purchase orders</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.requirePurchaseOrder" [class.on]="!!cfg.requirePurchaseOrder" (click)="cfg.requirePurchaseOrder = !cfg.requirePurchaseOrder"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.requirePurchaseOrder ? 'Required on new accounts by default' : 'Optional' }}</span>
                                    </span>
                                </div>
                            </div>

                            <div class="subsection-title">Applications and settlements</div>
                            <div class="form-grid">
                                <div class="form-row"><label>Storefront credit applications</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.allowStorefrontApplications" [class.on]="!!cfg.allowStorefrontApplications" (click)="cfg.allowStorefrontApplications = !cfg.allowStorefrontApplications"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.allowStorefrontApplications ? 'Customers can apply from the storefront' : 'Off — accounts are opened by admins' }}</span>
                                    </span>
                                </div>
                                <div class="form-row"><label>Card settlements (Stripe pay links) <span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.cardSettlements" [class.on]="!!cfg.cardSettlements" (click)="cfg.cardSettlements = !cfg.cardSettlements"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.cardSettlements ? 'On — customers can pay invoices by card' : 'Off' }}</span>
                                    </span>
                                </div>
                                <div class="form-row wide"><label>Remittance text <small>(bank details shown on invoices and in emails)</small></label><textarea class="form-input" rows="3" [(ngModel)]="cfg.remittanceText" placeholder="Pay by bank transfer to: Sort 00-00-00 · Account 12345678 · Reference: invoice number"></textarea></div>
                            </div>

                            <div class="subsection-title">Auto-approval <span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></div>
                            <p class="hint">Storefront applications that meet every rule are approved on the spot with the smaller of the requested and maximum limits; everything else waits in the Applications queue. Only the customer's settled order history in this channel counts.</p>
                            <div class="form-grid">
                                <div class="form-row"><label>Auto-approve applications</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.autoApproveEnabled" [class.on]="!!cfg.autoApproveEnabled" (click)="cfg.autoApproveEnabled = !cfg.autoApproveEnabled"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.autoApproveEnabled ? 'On — qualifying applications open an account immediately' : 'Off — every application is reviewed by hand' }}</span>
                                    </span>
                                </div>
                                <div class="form-row"><label>Maximum auto-approved limit ({{ cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="cfgAutoApproveMaxLimit"></div>
                                <div class="form-row"><label>Minimum settled orders</label><input class="form-input" type="number" min="0" [(ngModel)]="cfg.autoApproveMinOrders"></div>
                                <div class="form-row"><label>Minimum total spend ({{ cfgCurrency() }})</label><input class="form-input" type="number" step="0.01" min="0" [(ngModel)]="cfgAutoApproveMinSpend"></div>
                                <div class="form-row"><label>Company number</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.autoApproveRequireCompanyNumber" [class.on]="!!cfg.autoApproveRequireCompanyNumber" (click)="cfg.autoApproveRequireCompanyNumber = !cfg.autoApproveRequireCompanyNumber"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.autoApproveRequireCompanyNumber ? 'Required for auto-approval' : 'Not required' }}</span>
                                    </span>
                                </div>
                            </div>

                            <div class="subsection-title">Reviews and invitations</div>
                            <div class="form-grid">
                                <div class="form-row"><label>Review accounts every <small>(months; sets the next review date on approval and on "Mark reviewed")</small></label><input class="form-input" type="number" min="1" [(ngModel)]="cfg.reviewEveryMonths"></div>
                                <div class="form-row"><label>Invitations valid for <small>(days)</small> <span class="lock" *ngIf="premiumLocked" title="Invitations need a licence">🔒</span></label><input class="form-input" type="number" min="1" [(ngModel)]="cfg.invitationDays"></div>
                            </div>

                            <div class="subsection-title">Customer self-service <span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></div>
                            <div class="form-grid">
                                <div class="form-row"><label>Payment plan requests</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.allowCustomerPlanRequests" [class.on]="!!cfg.allowCustomerPlanRequests" (click)="cfg.allowCustomerPlanRequests = !cfg.allowCustomerPlanRequests"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.allowCustomerPlanRequests ? 'Customers can ask for a plan on an invoice (emailed to you)' : 'Off' }}</span>
                                    </span>
                                </div>
                                <div class="form-row"><label>Team management</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.allowMemberManagement" [class.on]="!!cfg.allowMemberManagement" (click)="cfg.allowMemberManagement = !cfg.allowMemberManagement"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.allowMemberManagement ? 'Account owners can add and remove team members from the storefront' : 'Off — only admins manage teams' }}</span>
                                    </span>
                                </div>
                            </div>

                            <div class="subsection-title">Reminders, fees and suspension <span class="lock" *ngIf="premiumLocked" title="Needs a licence">🔒</span></div>
                            <div class="form-grid">
                                <div class="form-row"><label>Reminder schedule <small>(days relative to the due date, comma-separated; negative = before)</small></label><input class="form-input" type="text" [(ngModel)]="reminderScheduleText" placeholder="-3, 0, 7, 14, 30"><div class="hint" *ngIf="scheduleInvalid()">Use whole numbers separated by commas.</div></div>
                                <div class="form-row"><label>Auto-suspend after <small>(days overdue; blank = never)</small></label><input class="form-input" type="number" min="1" [(ngModel)]="cfg.autoSuspendAfterDays"></div>
                                <div class="form-row"><label>Late fee <small>(% per month of the overdue balance; blank = none)</small></label><input class="form-input" type="number" step="0.001" min="0" [(ngModel)]="cfg.lateFeePercentMonthly"></div>
                                <div class="form-row"><label>Late fee grace <small>(days overdue before fees start)</small></label><input class="form-input" type="number" min="0" [(ngModel)]="cfg.lateFeeGraceDays"></div>
                            </div>

                            <div class="subsection-title">Statements <span class="lock" *ngIf="premiumLocked" title="Statement emails need a licence">🔒</span></div>
                            <div class="form-grid">
                                <div class="form-row"><label>Statement day <small>(day of month)</small></label><input class="form-input" type="number" min="1" max="28" [(ngModel)]="cfg.statementDay"></div>
                                <div class="form-row"><label>Email monthly statements</label>
                                    <span class="gb-switch-group">
                                        <button class="gb-switch" role="switch" [attr.aria-checked]="!!cfg.statementEmails" [class.on]="!!cfg.statementEmails" (click)="cfg.statementEmails = !cfg.statementEmails"><span class="gb-switch-knob"></span></button>
                                        <span class="gb-switch-label">{{ cfg.statementEmails ? 'On — sent on the statement day' : 'Off' }}</span>
                                    </span>
                                </div>
                            </div>

                            <div class="subsection-title">Branding and email</div>
                            <div class="form-grid">
                                <div class="form-row"><label>Business name</label><input class="form-input" type="text" [(ngModel)]="cfg.businessName"></div>
                                <div class="form-row"><label>Notify email <small>(new applications, suspensions)</small></label><input class="form-input" type="email" [(ngModel)]="cfg.notifyEmail"></div>
                                <div class="form-row"><label>Reply-to</label><input class="form-input" type="email" [(ngModel)]="cfg.replyTo"></div>
                                <div class="form-row"><label>Storefront URL <small>(pay and statement links in emails)</small></label><input class="form-input" type="url" [(ngModel)]="cfg.storefrontBaseUrl" placeholder="https://shop.example.com"></div>
                                <div class="form-row wide"><label>Email footer</label><textarea class="form-input" rows="2" [(ngModel)]="cfg.emailFooter"></textarea></div>
                            </div>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="saveConfig()" [disabled]="cfgSaving || scheduleInvalid()">{{ cfgSaving ? 'Saving…' : 'Save settings' }}</button>
                            </div>
                        </ng-container>
                        <p class="hint" *ngIf="!cfg && !cfgLoading">{{ cfgError || 'Settings could not be loaded.' }}</p>
                    </div>
                </div>
            </vdr-page-block>

            <vdr-page-block>
                <div class="two-col">
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Customer emails</h3>
                            <p class="hint">Preview each email with sample data, or send a test to yourself. Variables available in templates: <span class="mono">{{ tv('customerName') }} {{ tv('businessName') }} {{ tv('invoiceNumber') }} {{ tv('amount') }} {{ tv('dueDate') }} {{ tv('daysOverdue') }} {{ tv('payUrl') }} {{ tv('statementUrl') }} {{ tv('remittanceText') }} {{ tv('creditLimit') }} {{ tv('availableCredit') }}</span></p>
                            <div class="picker">
                                <select class="form-select" [(ngModel)]="previewKind" (ngModelChange)="loadPreview()">
                                    <option *ngFor="let k of emailKinds" [value]="k.key">{{ k.label }}{{ k.premium && premiumLocked ? ' 🔒' : '' }}</option>
                                </select>
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="loadPreview()" [disabled]="previewLoading">{{ previewLoading ? 'Loading…' : 'Preview' }}</button>
                            </div>
                            <div class="tpl-preview" *ngIf="preview">
                                <div class="tpl-preview-subject">{{ preview.subject }}</div>
                                <iframe class="mail-frame" *ngIf="previewHtml" [srcdoc]="previewHtml" title="Email preview"></iframe>
                                <pre class="mail-text" *ngIf="!previewHtml">{{ preview.text }}</pre>
                            </div>
                            <div class="subsection-title">Send a test</div>
                            <div class="picker">
                                <input class="form-input" type="email" style="min-width:240px" placeholder="you@company.com" [(ngModel)]="testTo">
                                <button class="gbtn gbtn-outline gbtn-sm" (click)="sendTest()" [disabled]="testSending || !testTo">{{ testSending ? 'Sending…' : 'Send test email' }}</button>
                            </div>
                            <p class="hint" *ngIf="serverSettings && !serverSettings.smtpConfigured" style="margin-top:8px"><span class="warn-inline">No SMTP is configured</span> — set the plugin's <span class="mono">smtp</span> option or the <span class="mono">SMTP_*</span> environment variables before emails can go out.</p>
                        </div>
                    </div>
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Daily run <small>overdue marking, reminders, fees, suspensions, statements, plan instalments, invitation expiry, review reminders</small></h3>
                            <p class="hint">Runs every day at {{ serverSettings?.crons?.dailyAt || '07:00' }} on the worker. Run it now to see what it would do — reminders and statement emails go out for real.<span *ngIf="premiumLocked" class="warn-inline"> On the free tier only overdue marking, temporary-limit expiry and credit application run; reminders, fees, suspension and statements need a licence.</span></p>
                            <div class="picker">
                                <button class="gbtn gbtn-primary" (click)="runDunning()" [disabled]="dunningRunning">{{ dunningRunning ? 'Running…' : 'Run dunning now' }}</button>
                            </div>
                            <table class="table kv" *ngIf="dunningReport">
                                <tbody>
                                    <tr *ngFor="let r of reportRows()"><td class="kv-key">{{ r.key }}</td><td class="mono">{{ r.value }}</td></tr>
                                </tbody>
                            </table>
                            <p class="hint" style="margin-top:10px" *ngIf="!premiumLocked">The set-up checklist (payment method, terms, notification email, SMTP, Stripe webhook at <code class="mono">{{ webhookUrl() }}</code>, first account) lives on the <a href="javascript:void(0)" (click)="go('overview')">Overview</a>.</p>
                        </div>
                    </div>
                    <div class="card">
                        <div class="card-block">
                            <h3 class="step-title">Weekly report <small>what Business Credit did for you, every Monday 08:00</small> <span class="lock" *ngIf="premiumLocked || digest?.locked" title="Needs a licence">🔒</span></h3>
                            <p class="hint">Applications, accounts, invoices, money collected, reminders and what came in on overdue invoices for the week, against the week before — with the next set-up steps. Needs SMTP.</p>
                            <p class="hint warn-inline" *ngIf="premiumLocked || digest?.locked">The weekly report is part of the licensed tier: it is not sent on the free tier and stops when a licence lapses. Your recipient and settings are kept and apply again as soon as a licence is active.</p>
                            <ng-container *ngIf="digest && !(premiumLocked || digest?.locked)">
                                <div class="form-grid">
                                    <div class="form-row"><label>Send the report</label>
                                        <span class="gb-switch-group">
                                            <button class="gb-switch" role="switch" [attr.aria-checked]="digest.enabled" [class.on]="digest.enabled" (click)="toggleDigest()" [disabled]="digestSaving"><span class="gb-switch-knob"></span></button>
                                            <span class="gb-switch-label">{{ digest.enabled ? 'On' : 'Off' }}</span>
                                        </span>
                                    </div>
                                    <div class="form-row"><label>Recipient</label>
                                        <input class="form-input" type="email" [(ngModel)]="digestRecipient" [placeholder]="digest.defaultRecipient ? 'Defaults to ' + digest.defaultRecipient : 'No default — enter an address'" (change)="saveDigestRecipient()">
                                    </div>
                                </div>
                                <p class="hint">Last sent {{ digest.lastSentAt ? (digest.lastSentAt | date: 'd MMM y, HH:mm') : 'never' }} · next {{ digest.nextDueAt ? (digest.nextDueAt | date: 'd MMM y, HH:mm') : '—' }}</p>
                                <div class="picker">
                                    <button class="gbtn gbtn-outline gbtn-sm" (click)="sendDigestTest()" [disabled]="digestSending">{{ digestSending ? 'Sending…' : 'Send me a test' }}</button>
                                    <button class="gbtn gbtn-ghost gbtn-sm" (click)="previewDigest()" [disabled]="busyKey === 'digest:preview'">{{ busyKey === 'digest:preview' ? 'Opening…' : 'Preview' }}</button>
                                </div>
                            </ng-container>
                            <p class="hint" *ngIf="!digest && digestLoading">Loading…</p>
                        </div>
                    </div>
                </div>
            </vdr-page-block>

            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <h3 class="step-title">Endpoints</h3>
                        <table class="table">
                            <thead><tr><th>Route</th><th>Who</th><th>Purpose</th></tr></thead>
                            <tbody>
                                <tr><td class="mono small">POST /business-credit/stripe-webhook</td><td>Stripe</td><td>Signed webhook — records card settlements from pay links and funds top-ups</td></tr>
                                <tr><td class="mono small">GET /business-credit/my/account · POST …/apply · GET …/application</td><td>Storefront</td><td>Customer's account, availability and credit application (free; 5 applications an hour)</td></tr>
                                <tr><td class="mono small">GET /business-credit/my/invoices · POST …/invoices/pay-link · GET …/statement · GET …/ledger</td><td>Storefront</td><td>Customer's invoices, card payment (one invoice free; several at once: licence), statements</td></tr>
                                <tr><td class="mono small">POST /business-credit/my/top-up · GET …/settlements</td><td>Storefront</td><td>Card top-up of prepaid funds; payments and funds held</td></tr>
                                <tr><td class="mono small">POST /business-credit/accounts/:id/deposit · …/withdraw · …/top-up-link · GET …/funds</td><td>Admin</td><td>Prepaid funds (Accounts → Funds)</td></tr>
                                <tr><td class="mono small">GET /business-credit/invitations/:token · POST …/my/invitations/accept</td><td>Public / Storefront</td><td>Invitation details for the accept page (30 lookups a minute per IP); accepting opens the account (licence)</td></tr>
                                <tr><td class="mono small">GET /business-credit/my/members · POST …/members · DELETE …/members/:id</td><td>Storefront</td><td>Account owner invites colleagues (licence; 5 an hour, 20 a day)</td></tr>
                                <tr><td class="mono small">POST /business-credit/my/invoices/:id/plan/request</td><td>Storefront</td><td>Customer asks for a payment plan (licence)</td></tr>
                                <tr><td class="mono small">GET /business-credit/my/loyalty · POST …/loyalty/redeem · …/unredeem · GET /business-credit/loyalty/preview</td><td>Storefront</td><td>Loyalty balance, redeem at checkout, earn preview (licence)</td></tr>
                                <tr><td class="mono small">GET /business-credit/my/loyalty/invoices/:id · POST …/loyalty/redeem-invoice</td><td>Storefront</td><td>Spend points against an open invoice — booked as a credit note on it (licence)</td></tr>
                                <tr><td class="mono small">POST /business-credit/accounts/:id/invoices · POST …/invoices/:id/remind</td><td>Admin</td><td>Raise an invoice with lines and no order; send a one-click reminder</td></tr>
                                <tr><td class="mono small">GET /business-credit/accounts · /applications · /invoices · /settlements · /invitations · /plans · /loyalty/*</td><td>Admin</td><td>This page</td></tr>
                                <tr><td class="mono small">GET /business-credit/export/invoices.csv · settlements.csv · ledger.csv</td><td>Admin</td><td>CSV exports (licence)</td></tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </vdr-page-block>
            <vdr-page-block>
                <div class="card">
                    <div class="card-block">
                        <h3 class="step-title">About</h3>
                        <p class="hint" *ngIf="meta">
                            <!--email_off-->{{ meta.name }} v{{ meta.version }}<!--/email_off--> ·
                            Licence: <strong>{{ meta.licensed ? '✓ active' : (meta.tier === 'trial' ? 'evaluation' : 'free tier') }}</strong>
                            <span *ngIf="!meta.licensed && meta.licenceMessage"> — {{ meta.licenceMessage }}</span>
                        </p>
                        <p class="hint">Daily run at {{ serverSettings?.crons?.dailyAt || '07:00' }} on the worker: expire temporary limits → mark overdue (next plan instalment when a plan is active) → reminders → late fees → auto-suspend → apply held credit → statements → expire invitations → review reminders.</p>
                    </div>
                </div>
            </vdr-page-block>
        </ng-container>
    `,
    styles: [`
        :host { display: block; color: var(--gb-strong); }

        /* ── Verified theme tokens (HULO admin design system) ─────────
           Same machine-checked token set as checkout-guard — every
           text/surface pair >= 4.5:1 and every control boundary >= 3:1
           against the real admin theme values, both themes. */
        :host {
            --gb-surface: var(--color-component-bg-100, #fafafa);
            --gb-surface-2: var(--color-component-bg-200, #f2f3f5);
            --gb-line: var(--color-component-border-200, #d5d8de);
            --gb-line-soft: var(--color-component-border-100, #e8eaee);
            --gb-strong: #3d4147;
            --gb-muted: #5d6470;
            --gb-ui-border: #79818f;
            --gb-amber: #f59e0b;
            --gb-amber-hover: #e18f06;
            --gb-amber-edge: #b45309;
            --gb-amber-ink: #231602;
            --gb-danger-ink: #b91c1c;
            --gb-ok: #10b981; --gb-warn: #f59e0b; --gb-bad: #ef4444; --gb-info: #3b82f6;
            --gb-blue: #2a78d6;
            --gb-tint-ok:   color-mix(in srgb, var(--gb-ok) 10%, var(--gb-surface));
            --gb-tint-warn: color-mix(in srgb, var(--gb-warn) 12%, var(--gb-surface));
            --gb-tint-bad:  color-mix(in srgb, var(--gb-bad) 10%, var(--gb-surface));
            --gb-tint-info: color-mix(in srgb, var(--gb-info) 10%, var(--gb-surface));
            --gb-line-ok:   color-mix(in srgb, var(--gb-ok) 45%, transparent);
            --gb-line-warn: color-mix(in srgb, var(--gb-warn) 50%, transparent);
            --gb-line-bad:  color-mix(in srgb, var(--gb-bad) 45%, transparent);
            --gb-line-info: color-mix(in srgb, var(--gb-info) 45%, transparent);
            --gb-shadow-1: 0 1px 2px rgba(15, 23, 42, 0.06);
        }
        :host-context([data-theme='dark']) {
            --gb-strong: var(--color-text-100, hsl(210, 16%, 93%));
            --gb-muted: hsl(205, 14%, 74%);
            --gb-ui-border: hsl(203, 12%, 50%);
            --gb-amber-edge: #f59e0b;
            --gb-danger-ink: #f87171;
            --gb-blue: #3987e5;
            --gb-shadow-1: 0 1px 2px rgba(0, 0, 0, 0.35);
        }

        /* ── Buttons (self-owned) ─────────────────────────────────── */
        .gbtn {
            display: inline-flex; align-items: center; justify-content: center; gap: 6px;
            min-height: 36px; padding: 0 16px; border-radius: 8px;
            font-size: 13px; font-weight: 600; line-height: 1.2; white-space: nowrap;
            border: 1px solid transparent; background: none; cursor: pointer;
            color: var(--gb-strong); text-decoration: none;
            transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease, box-shadow 0.12s ease;
        }
        .gbtn:disabled { opacity: 0.45; cursor: not-allowed; }
        .gbtn:focus-visible, .tab:focus-visible, .seg:focus-visible, .gb-switch:focus-visible {
            outline: 2px solid var(--gb-amber-edge); outline-offset: 2px;
        }
        .gbtn-sm { min-height: 30px; padding: 0 12px; font-size: 12px; }
        .gbtn-primary { background: var(--gb-amber); border-color: var(--gb-amber-edge); color: var(--gb-amber-ink); box-shadow: var(--gb-shadow-1); }
        .gbtn-primary:hover:not(:disabled) { background: var(--gb-amber-hover); }
        .gbtn-outline { border-color: var(--gb-ui-border); background: var(--gb-surface); }
        .gbtn-outline:hover:not(:disabled) { border-color: var(--gb-amber-edge); background: var(--gb-surface-2); }
        .gbtn-ghost { color: var(--gb-muted); }
        .gbtn-ghost:hover:not(:disabled) { color: var(--gb-strong); background: var(--gb-surface-2); }
        .gbtn-danger { color: var(--gb-danger-ink); }
        .gbtn-danger:hover:not(:disabled) { color: var(--gb-danger-ink); background: var(--gb-tint-bad); }
        .gbtn-hero { color: #e2e8f0; }
        .gbtn-hero:hover:not(:disabled) { color: #ffffff; background: rgba(255, 255, 255, 0.12); }
        .gbtn-hero:focus-visible { outline-color: #f59e0b; }
        .lock { font-size: 11px; margin-left: 4px; opacity: 0.8; }

        /* ── Hero ─────────────────────────────────────────────────── */
        .hulo-hero {
            display: flex; align-items: center; gap: 18px;
            padding: 20px 22px; border-radius: 14px;
            background: linear-gradient(135deg, #0f1419 0%, #1e293b 100%);
            color: #fff;
            box-shadow: 0 1px 3px rgba(15, 23, 42, 0.15), 0 8px 24px rgba(15, 23, 42, 0.08);
        }
        .hulo-hero-logo { flex: 0 0 auto; width: 56px; height: 56px; }
        .hulo-hero-logo svg { width: 100%; height: 100%; display: block; }
        .hulo-hero-text { flex: 1 1 auto; min-width: 0; }
        .hulo-hero-title { color: #fff; font-size: 22px; font-weight: 700; margin: 0; letter-spacing: -0.01em; }
        .hulo-hero-sub { color: #cbd5e1; font-size: 13px; line-height: 1.5; margin: 4px 0 0; max-width: 720px; }
        .hulo-hero-actions { display: flex; gap: 6px; align-items: center; flex: 0 0 auto; }

        /* ── Help drawer ──────────────────────────────────────────── */
        .hulo-help-drawer { background: var(--gb-tint-warn); border: 1px solid var(--gb-line-warn); border-radius: 12px; padding: 20px 22px; color: var(--gb-strong); }
        .hulo-help-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
        .hulo-help-card { background: var(--gb-surface); border-radius: 10px; padding: 16px; border: 1px solid var(--gb-line); }
        .hulo-help-num { width: 24px; height: 24px; border-radius: 999px; background: var(--gb-amber); color: var(--gb-amber-ink); font-weight: 800; font-size: 13px; display: grid; place-items: center; margin-bottom: 8px; }
        .hulo-help-card h4 { margin: 0 0 4px; font-size: 14px; color: var(--gb-strong); }
        .hulo-help-card p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--gb-muted); }
        .hulo-help-links { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--gb-line-warn); display: flex; gap: 18px; flex-wrap: wrap; font-size: 13px; }
        .hulo-help-links a { color: var(--gb-strong); text-decoration: underline; text-underline-offset: 2px; font-weight: 600; }
        .hulo-help-links a:hover { color: var(--gb-amber-edge); }

        /* ── Cards + layout ───────────────────────────────────────── */
        .card { background: var(--gb-surface); border: 1px solid var(--gb-line); border-radius: 12px; overflow: visible; min-width: 0; box-shadow: var(--gb-shadow-1); }
        .card-block { padding: 18px 20px; }
        .two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; }
        .row-between { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
        .step-title { font-size: 15px; font-weight: 700; color: var(--gb-strong); margin: 0 0 4px; }
        .step-title small { font-weight: 500; font-size: 12px; color: var(--gb-muted); }
        .hint { font-size: 12px; color: var(--gb-muted); margin: 2px 0 12px; line-height: 1.5; }
        .mono { font-family: ui-monospace, monospace; }
        .small { font-size: 11.5px; }
        .muted { color: var(--gb-muted); }
        .nowrap { white-space: nowrap; }
        .warn-inline { color: var(--gb-amber-edge); font-weight: 600; }
        .feature-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: var(--gb-strong); }
        .feature-list li { display: flex; align-items: flex-start; gap: 10px; line-height: 1.45; }
        .feature-list .status-dot { margin-top: 5px; }
        .chip-row { display: flex; gap: 6px; flex-wrap: wrap; }
        .app-message { margin-top: 6px; padding: 8px 10px; border-radius: 8px; background: var(--gb-surface-2); border: 1px solid var(--gb-line-soft); font-size: 12.5px; color: var(--gb-strong); }

        /* ── Top bar ──────────────────────────────────────────────── */
        .top-bar { border-left: 4px solid var(--gb-amber); }
        .lbl { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--gb-muted); }
        .form-select, .form-input {
            padding: 7px 10px; border-radius: 8px; min-height: 36px;
            border: 1px solid var(--gb-ui-border); background: var(--gb-surface);
            color: var(--gb-strong); font-size: 13px;
        }
        .form-select { min-width: 160px; }
        .form-select:focus, .form-input:focus {
            outline: none; border-color: var(--gb-amber-edge);
            box-shadow: 0 0 0 3px color-mix(in srgb, var(--gb-amber) 30%, transparent);
        }
        .plan-select { padding: 5px 9px; border: 1px solid #d1d5db; border-radius: 7px; font-size: 12.5px; background: #fff; color: #0f172a; }
        .mode-seg { display: inline-flex; border: 1px solid var(--gb-ui-border); border-radius: 999px; overflow: hidden; }
        .seg {
            padding: 7px 14px; min-height: 34px; border: 0; background: none; cursor: pointer;
            font-size: 12px; font-weight: 700; color: var(--gb-muted);
        }
        .seg + .seg { border-left: 1px solid var(--gb-line); }
        .seg:hover { color: var(--gb-strong); background: var(--gb-surface-2); }
        .seg.active { background: var(--gb-amber); color: var(--gb-amber-ink); }
        .status-sentence {
            margin: 0; padding: 10px 14px; border-radius: 8px;
            font-size: 13px; line-height: 1.5; color: var(--gb-strong);
            background: var(--gb-tint-ok); border: 1px solid var(--gb-line-ok); border-left-width: 4px;
        }
        .status-sentence.status-off { background: var(--gb-surface-2); border-color: var(--gb-line); color: var(--gb-muted); }
        .status-sentence.status-danger { background: var(--gb-tint-warn); border-color: var(--gb-line-warn); font-weight: 600; }
        .tabs { display: flex; gap: 4px; margin-top: 14px; flex-wrap: wrap; border-top: 1px solid var(--gb-line-soft); padding-top: 12px; }
        .tab {
            display: inline-flex; align-items: center; gap: 6px;
            padding: 7px 14px; min-height: 34px; border-radius: 999px;
            border: 1px solid transparent; background: none; cursor: pointer;
            font-size: 13px; font-weight: 600; color: var(--gb-muted);
            transition: background 0.12s ease, color 0.12s ease;
        }
        .tab:hover { color: var(--gb-strong); background: var(--gb-surface-2); }
        .tab.active { background: var(--gb-amber); border-color: var(--gb-amber-edge); color: var(--gb-amber-ink); }
        .tab-count {
            font-size: 10px; font-weight: 800; min-width: 16px; height: 16px;
            padding: 0 4px; border-radius: 999px; display: inline-grid; place-items: center;
            background: color-mix(in srgb, currentColor 18%, transparent);
        }

        /* ── KPI tiles ────────────────────────────────────────────── */
        .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
        .kpi { background: var(--gb-surface); border: 1px solid var(--gb-line); border-radius: 12px; padding: 16px 18px; min-width: 0; }
        .kpi-alert { border-color: var(--gb-line-warn); border-left: 4px solid var(--gb-amber); }
        .kpi-label { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--gb-muted); }
        .kpi-num { margin-top: 6px; font-size: 24px; font-weight: 700; line-height: 1.1; color: var(--gb-strong); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; overflow-wrap: anywhere; }
        .kpi-sub { margin-top: 4px; font-size: 12px; color: var(--gb-muted); }
        .kpi-sub a { color: var(--gb-amber-edge); font-weight: 600; text-decoration: none; }
        .kpi-sub a:hover { text-decoration: underline; }

        /* ── Pills + chips ────────────────────────────────────────── */
        .level-pill {
            font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px; white-space: nowrap;
            color: var(--gb-strong); border: 1px solid var(--gb-line); background: var(--gb-surface-2);
        }
        .lvl-info { background: var(--gb-tint-info); border-color: var(--gb-line-info); }
        .lvl-warn { background: var(--gb-tint-warn); border-color: var(--gb-line-warn); }
        .lvl-bad { background: var(--gb-tint-bad); border-color: var(--gb-line-bad); }
        .lvl-ok { background: var(--gb-tint-ok); border-color: var(--gb-line-ok); }
        .mini-chip {
            font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 5px;
            background: var(--gb-surface); border: 1px solid var(--gb-line-warn);
            color: var(--gb-strong); margin: 1px 0 1px 6px; display: inline-block; vertical-align: middle;
        }
        .exp-soon { color: var(--gb-danger-ink); font-weight: 700; }

        /* ── Tables ───────────────────────────────────────────────── */
        .table { width: 100%; border-collapse: collapse; font-size: 13px; }
        .table th {
            text-align: left; font-size: 11px; font-weight: 700; letter-spacing: 0.05em;
            text-transform: uppercase; color: var(--gb-muted);
            padding: 8px 10px; border-bottom: 1px solid var(--gb-line);
        }
        .table td { padding: 9px 10px; border-bottom: 1px solid var(--gb-line-soft); color: var(--gb-strong); vertical-align: top; }
        .table tbody tr:hover { background: var(--gb-surface-2); }
        .table td a { color: var(--gb-blue); font-weight: 600; text-decoration: none; }
        .table td a:hover { text-decoration: underline; }
        .table .num-col { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .table th.num-col { text-align: right; }
        .table.kv td { padding: 6px 8px; font-size: 12.5px; }
        .table.kv .kv-key { color: var(--gb-muted); white-space: nowrap; width: 42%; }
        .detail-cell { max-width: 320px; overflow-wrap: anywhere; white-space: normal; }
        .mini-track { display: inline-block; height: 8px; width: 100%; max-width: 320px; background: var(--gb-surface-2); border-radius: 999px; overflow: hidden; vertical-align: middle; }
        .mini-fill { display: block; height: 100%; background: var(--gb-amber); border-radius: 999px; }
        .mini-fill-bad { background: var(--gb-bad); }
        .case-actions { display: flex; gap: 6px; align-items: center; justify-content: flex-end; flex-wrap: wrap; }
        .picker { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
        .pager { display: flex; gap: 10px; align-items: center; justify-content: flex-end; margin-top: 10px; }
        .status-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--gb-ui-border); flex: 0 0 auto; display: inline-block; }
        .status-dot.on { background: var(--gb-ok); box-shadow: 0 0 0 3px color-mix(in srgb, var(--gb-ok) 25%, transparent); }
        .alloc-cell { display: inline-flex; gap: 4px; align-items: center; }
        .alloc-cell .form-input { width: 110px; min-height: 30px; padding: 4px 8px; text-align: right; }
        a.level-pill { text-decoration: none; cursor: pointer; }
        a.level-pill:hover { border-color: var(--gb-amber-edge); }
        .tier-grid { display: grid; grid-template-columns: minmax(120px, 2fr) minmax(100px, 1fr) minmax(80px, 1fr) 36px; gap: 8px; align-items: center; margin-bottom: 6px; }
        .tier-grid .form-input { min-height: 32px; padding: 4px 8px; }
        .tier-head { font-size: 11px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--gb-muted); }

        .subsection-title {
            margin: 20px 0 10px; font-size: 11px; font-weight: 700;
            letter-spacing: 0.06em; text-transform: uppercase; color: var(--gb-muted);
        }

        /* ── Forms ────────────────────────────────────────────────── */
        .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px 18px; }
        .form-row { margin-bottom: 4px; min-width: 0; }
        .form-row.wide { grid-column: 1 / -1; }
        .form-row label { display: block; font-size: 12px; font-weight: 700; color: var(--gb-strong); margin-bottom: 4px; }
        .form-row label small { font-weight: 500; color: var(--gb-muted); }
        .form-row .form-input, .form-row .form-select { width: 100%; }
        .form-row .hint { margin: 4px 0 0; }
        .check-inline { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 500; color: var(--gb-strong); min-height: 36px; cursor: pointer; }
        .check-inline input { margin: 0; }
        textarea.form-input { resize: vertical; font-family: inherit; }
        .inline-form { margin: 8px 0 16px; padding: 14px 16px; border-radius: 10px; background: var(--gb-surface-2); border: 1px solid var(--gb-line); }
        .inline-form-title { margin: 0 0 10px; font-size: 14px; font-weight: 700; color: var(--gb-strong); }
        .dropdown { position: absolute; z-index: 20; left: 0; right: 0; top: 100%; margin-top: 2px; background: var(--gb-surface); border: 1px solid var(--gb-line); border-radius: 8px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.15); max-height: 260px; overflow: auto; }
        .dropdown-item { display: block; width: 100%; text-align: left; padding: 8px 12px; border: 0; background: none; cursor: pointer; font-size: 13px; color: var(--gb-strong); }
        .dropdown-item:hover:not(:disabled) { background: var(--gb-surface-2); }
        .dropdown-item:disabled { opacity: 0.5; cursor: not-allowed; }
        .gb-switch-group { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; }
        .gb-switch { position: relative; width: 44px; height: 24px; border-radius: 999px; border: 1px solid transparent; padding: 0; background: var(--gb-ui-border); cursor: pointer; flex: 0 0 auto; }
        .gb-switch.on { background: var(--gb-amber); border-color: var(--gb-amber-edge); }
        .gb-switch-knob { position: absolute; top: 2px; left: 2px; width: 18px; height: 18px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.35); transition: transform 0.15s; }
        .gb-switch.on .gb-switch-knob { transform: translateX(20px); }
        .gb-switch-label { font-size: 13px; font-weight: 600; }

        /* ── Account detail ───────────────────────────────────────── */
        .detail-head { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 8px; }
        .gauge-wrap { margin-top: 12px; }
        .gauge-labels { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; font-size: 13px; margin: 4px 0; }
        .gauge { height: 12px; border-radius: 999px; background: var(--gb-surface-2); border: 1px solid var(--gb-line-soft); overflow: hidden; }
        .gauge-fill { height: 100%; background: var(--gb-ok); border-radius: 999px; transition: width 0.2s ease; }
        .gauge-fill.gauge-warn { background: var(--gb-amber); }
        .gauge-fill.gauge-bad { background: var(--gb-bad); }
        .stmt-frame, .mail-frame { width: 100%; min-height: 480px; border: 1px solid var(--gb-line); border-radius: 10px; background: #fff; }
        .mail-frame { min-height: 360px; }
        .tpl-preview { margin-top: 4px; padding: 12px 14px; border-radius: 10px; border: 1px dashed var(--gb-ui-border); background: var(--gb-surface-2); color: var(--gb-strong); font-size: 13px; }
        .tpl-preview-subject { font-weight: 700; margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px solid var(--gb-line); }
        .mail-text { margin: 0; white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px; line-height: 1.5; color: var(--gb-strong); }

        /* ── Banners ──────────────────────────────────────────────── */
        .update-banner {
            display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap;
            padding: 12px 16px; border-radius: 10px; font-size: 13px; color: var(--gb-strong);
            background: var(--gb-tint-info); border: 1px solid var(--gb-line-info);
        }
        .update-banner.major { background: var(--gb-tint-warn); border-color: var(--gb-line-warn); }
        .update-banner .actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
        .update-banner a { color: var(--gb-blue); overflow-wrap: anywhere; }
        .eval-actions { align-items: center; }
        .eval-email { padding: 5px 9px; border: 1px solid var(--gb-ui-border); border-radius: 7px; font-size: 12.5px; min-width: 190px; background: #fff; color: #0f172a; }
        .banner-line { margin-top: 6px; font-size: 12.5px; color: var(--gb-strong); }
        .notice-strip { margin-top: 8px; padding: 10px 14px; border-radius: 10px; font-size: 13px; background: #fffbeb; border: 1px solid #fcd34d; color: #92400e; }
        .setup-list { margin-top: 10px; }

        @media (prefers-reduced-motion: reduce) {
            .gbtn, .tab, .seg, .gauge-fill, .gb-switch-knob { transition: none; }
        }
        @media (max-width: 640px) {
            .hulo-hero { flex-wrap: wrap; }
            .hulo-hero-actions { width: 100%; justify-content: flex-end; }
            .form-select { min-width: 0; flex: 1; }
            .two-col { grid-template-columns: 1fr; }
        }
    `],
})
export class BusinessCreditComponent implements OnInit, OnDestroy {
    loading = true;
    helpOpen = false;
    tab: Tab = 'overview';

    meta: any = null;
    premiumLocked = false;
    serverSettings: any = null;

    channels: ChannelOpt[] = [];
    /** null = no channel filter (server scopes to the request context / all). */
    channelId: number | string | null = null;

    dashboard: any = null;
    dashLoading = false;

    // Accounts list
    accounts: any[] = [];
    accountsLoading = false;
    accountSearch = '';
    accountStatus = '';
    accountOverdueOnly = false;
    accountReviewDueOnly = false;
    accountPage = 1;
    accountPageSize = 25;
    accountsTotal = 0;
    accountStatuses = ACCOUNT_STATUSES;

    // New account
    newAccountOpen = false;
    custQuery = '';
    custResults: any[] = [];
    private custTimer: any = null;
    newAccount: any = this.blankNewAccount();

    // Account detail
    selectedId: number | string | null = null;
    detail: any = null;
    detailLoading = false;
    pane: Pane = 'summary';
    panes: Array<{ key: Pane; label: string }> = [
        { key: 'summary', label: 'Summary' },
        { key: 'team', label: 'Team' },
        { key: 'invoices', label: 'Invoices' },
        { key: 'ledger', label: 'Ledger' },
        { key: 'settle', label: 'Record settlement' },
        { key: 'funds', label: 'Funds' },
        { key: 'statement', label: 'Statement' },
        { key: 'events', label: 'Events' },
    ];
    editForm: any = {};
    statusReason = '';
    limitForm: any = { newLimit: '', kind: 'permanent', expiresAt: '', reason: '' };
    limitHistory: any[] = [];
    acctInvoices: any[] = [];
    // Invoices raised by hand (0.5.0)
    raiseOpen = false;
    raiseForm: { lines: Array<{ description: string; quantity: any; unitPrice: any }>; purchaseOrder: string; termsDays: any; notes: string; sendEmail: boolean; overrideLimit: boolean } = BusinessCreditComponent.blankRaiseForm();
    acctInvoicesLoading = false;
    ledger: any[] = [];
    ledgerLoading = false;
    ledgerPage = 1;
    ledgerTotal = 0;
    settlementMethods = SETTLEMENT_METHODS;
    settleForm: any = this.blankSettleForm();
    settleAlloc: Record<string, string> = {};
    // Prepaid funds
    fundsHeldMinor: number | null = null;
    fundsLoading = false;
    depositMethods = SETTLEMENT_METHODS.filter(m => m.key !== 'credit_note' && m.key !== 'write_off');
    depositForm: any = this.blankDepositForm();
    withdrawForm: any = { amount: '', note: '' };
    topUpAmount = '';
    lastTopUpLink: { url: string; amountMinor: number } | null = null;
    statementMonth = this.currentMonth();
    statement: any = null;
    statementHtml: SafeHtml | null = null;
    statementLoading = false;
    acctEvents: any[] = [];
    eventsLoading = false;
    // Review + team (0.3)
    reviewNote = '';
    members: any[] = [];
    membersLoading = false;
    addMemberOpen = false;
    memberForm: any = { email: '', role: 'buyer' };
    memberRoles = MEMBER_ROLES;

    // Applications
    applications: any[] = [];
    appsLoading = false;
    appStatus = 'pending';
    approveTarget: any = null;
    approveForm: any = { limit: '', termsDays: 30, note: '' };
    rejectTarget: any = null;
    rejectNote = '';
    private pendingCount = 0;

    // Invoices
    invoices: any[] = [];
    invoicesLoading = false;
    invStatus = '';
    invOverdueOnly = false;
    invPage = 1;
    invoicesTotal = 0;
    invoiceStatuses = INVOICE_STATUSES;
    invAction: { inv: any; kind: InvActionKind; note: string; amount: string; instalments: any; startAt: string; intervalDays: any } | null = null;
    lastPayLink: { invoiceNumber: string; url: string } | null = null;
    // Payment plans (0.3)
    invView: 'invoices' | 'plans' = 'invoices';
    plans: any[] = [];
    plansLoading = false;
    planStatus = 'active';
    planStatuses = PLAN_STATUSES;
    expandedPlanId: number | string | null = null;
    /** invoiceId → active plan, from `GET plans?status=active`, so invoice rows can show a badge even when the row itself carries no `plan`. */
    plansByInvoice: Record<string, any> = {};
    activePlansCount: number | null = null;
    planView: { inv: any; plan: any } | null = null;
    planViewLoading = false;
    planCancelNote = '';

    // Invitations (0.3)
    invitations: any[] = [];
    invitationsLoading = false;
    invitationStatus = 'pending';
    invitationStatuses = INVITATION_STATUSES;
    inviteOpen = false;
    inviteForm: any = this.blankInviteForm();
    lastInviteLink: { email: string; url: string } | null = null;
    pendingInvitationsCount: number | null = null;

    // Loyalty (0.3)
    loyaltyCfg: any = null;
    loyaltyCfgLoading = false;
    loyaltyCfgSaving = false;
    loyaltyCfgError = '';
    loyaltyStats: any = null;
    loyaltyStatsLoading = false;
    loyaltyMembers: any[] = [];
    loyaltyMembersLoading = false;
    loyaltySearch = '';
    loyaltyPage = 1;
    loyaltyTotal = 0;
    loyaltyDetail: any = null;
    loyaltyDetailLoading = false;
    loyaltyTx: any[] = [];
    loyaltyTxLoading = false;
    loyaltyTxPage = 1;
    loyaltyTxTotal = 0;
    adjustForm: any = { points: '', note: '' };

    // Settlements
    settlements: any[] = [];
    settlementsLoading = false;
    setMethod = '';
    setPage = 1;
    settlementsTotal = 0;
    refundTarget: any = null;
    refundForm: any = { amount: '', note: '' };

    // Settings
    cfg: any = null;
    cfgLoading = false;
    cfgSaving = false;
    cfgError = '';
    cfgDefaultLimit = '';
    cfgAutoApproveMaxLimit = '';
    cfgAutoApproveMinSpend = '';
    reminderScheduleText = '';
    settingsChannelId: number | string | null = null;
    emailKinds = EMAIL_KINDS;
    previewKind = 'reminder_overdue';
    preview: any = null;
    previewHtml: SafeHtml | null = null;
    previewLoading = false;
    testTo = '';
    testSending = false;
    dunningRunning = false;
    dunningReport: any = null;
    private dunningPoll: any = null;

    /** When each list was last fetched; `go()` skips a refetch younger than LIST_TTL_MS unless forced (Refresh, channel change, a mutation). */
    private loadedAt: Record<string, number> = {};

    // Update banner
    updating = false;
    updateMessage = '';

    // Set-up checklist (0.4.0)
    setup: { items: Array<{ key: string; label: string; done: boolean; hint: string; tab?: string; url?: string }>; complete: boolean } | null = null;
    // Weekly report (0.4.0)
    digest: any = null;
    digestLoading = false;
    digestSaving = false;
    digestSending = false;
    digestRecipient = '';
    // Trial reminder (0.4.0)
    remindEmail = '';
    reminding = false;
    remindDone = false;

    /** `<scope>:<id>` of the action in flight (one at a time, like checkout-guard). */
    busyKey = '';

    constructor(
        private http: HttpClient,
        private notification: NotificationService,
        private modal: ModalService,
        private cdr: ChangeDetectorRef,
        private sanitizer: DomSanitizer,
        private dataService: DataService,
    ) {}

    ngOnInit() {
        this.checkClaim(false);
        this.loadChannels();
        this.reloadAll();
    }

    ngOnDestroy() {
        this.stopClaimPoll();
        this.stopDunningPoll();
        if (this.custTimer) clearTimeout(this.custTimer);
    }

    /** One identity function for every table (`*ngFor … trackBy: trackById`). */
    trackById(index: number, row: any): any {
        return row && row.id != null ? row.id : index;
    }

    // ── Loading ──────────────────────────────────────────────────────

    /** Refresh button, channel change, first load: everything again, ignoring the freshness window. */
    reloadAll() {
        this.loading = true;
        this.loadedAt = {};
        this.loadMeta();
        this.loadServerSettings();
        this.loadSetup();
        // The dashboard carries the Overview counts (pending applications and
        // invitations, active plans) and the loyalty stats — one call, no fan-out.
        this.loadDashboard();
        this.loadTab(this.tab, true);
    }

    goReviewsDue() {
        this.accountReviewDueOnly = true;
        this.accountStatus = '';
        this.selectedId = null;
        this.go('accounts');
    }

    goPlans() {
        this.invView = 'plans';
        this.planStatus = 'active';
        this.go('invoices');
    }

    go(tab: Tab) {
        this.tab = tab;
        this.loadTab(tab, false);
        this.cdr.markForCheck();
    }

    /** True when `key` was fetched less than LIST_TTL_MS ago; marks it fetched otherwise. */
    private fresh(key: string, force: boolean): boolean {
        const at = this.loadedAt[key] || 0;
        if (!force && Date.now() - at < LIST_TTL_MS) return true;
        this.loadedAt[key] = Date.now();
        return false;
    }

    /** A mutation changed what a list shows: forget its fetch time so the next visit refetches. */
    private stale(...keys: string[]) {
        for (const k of keys) delete this.loadedAt[k];
    }

    goOverdue() {
        this.invStatus = '';
        this.invOverdueOnly = true;
        this.go('invoices');
    }

    setChannel() {
        this.accountPage = 1; this.invPage = 1; this.setPage = 1;
        if (this.channelId != null) this.settingsChannelId = this.channelId;
        this.reloadAll();
    }

    private loadTab(tab: Tab, force: boolean) {
        if (tab === 'accounts') {
            if (this.selectedId) { if (!this.fresh('detail:' + this.selectedId, force)) this.loadDetail(); }
            else if (!this.fresh('accounts', force)) this.loadAccounts(false);
        }
        else if (tab === 'applications') { if (!this.fresh('applications', force)) this.loadApplications(); }
        else if (tab === 'invoices') {
            if (this.invView === 'plans') { if (!this.fresh('plans', force)) this.loadPlans(); }
            else if (!this.fresh('invoices', force)) this.loadInvoices(false);
        }
        else if (tab === 'invitations') { if (!this.fresh('invitations', force)) this.loadInvitations(); }
        else if (tab === 'settlements') { if (!this.fresh('settlements', force)) this.loadSettlements(false); }
        else if (tab === 'loyalty') { if (!this.fresh('loyalty', force)) this.loadLoyalty(); }
        else if (tab === 'settings') { if (!this.fresh('config', force)) this.loadConfig(); if (!this.fresh('digest', force)) this.loadDigest(); }
        // The config also feeds hints elsewhere (review months, invitation days, self-service flags).
        if (!this.cfg && !this.cfgLoading && tab !== 'settings') this.loadConfig();
    }

    /** Query params shared by the list endpoints; the channel filter only when one is chosen. */
    private chanParams(extra: Record<string, any> = {}): Record<string, string> {
        const p: Record<string, string> = {};
        if (this.channelId != null) p.channelId = String(this.channelId);
        for (const k of Object.keys(extra)) {
            const v = extra[k];
            if (v !== undefined && v !== null && v !== '' && v !== false) p[k] = String(v);
        }
        return p;
    }

    private loadChannels() {
        try {
            this.dataService.settings.getChannels().mapSingle((r: any) => r?.channels?.items || []).subscribe({
                next: (items: any[]) => {
                    this.channels = (items || []).map(c => ({ id: c.id, code: c.code }));
                    if (this.settingsChannelId == null && this.channels.length) {
                        // Prefer the admin's active channel for the settings form; fall back to the first.
                        this.dataService.settings.getActiveChannel().mapSingle((r: any) => r?.activeChannel).subscribe({
                            next: (ac: any) => { this.settingsChannelId = ac?.id ?? this.channels[0].id; if (this.tab === 'settings') this.loadConfig(); this.cdr.markForCheck(); },
                            error: () => { this.settingsChannelId = this.channels[0].id; this.cdr.markForCheck(); },
                        });
                    }
                    this.cdr.markForCheck();
                },
                error: () => undefined,
            });
        } catch { /* GraphQL layer unavailable — the server scopes by request context instead */ }
    }

    private loadMeta() {
        this.http.get<any>(`${API}/meta`).subscribe({
            next: m => { this.meta = m; this.premiumLocked = !!m && m.tier === 'free'; this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }

    private loadServerSettings() {
        this.http.get<any>(`${API}/settings`).subscribe({
            next: s => { this.serverSettings = s || null; this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }

    // ── Set-up checklist (0.4.0) ───────────────────────────────────────

    private static readonly SETUP_HIDDEN_KEY = 'hulo-vendure-plugin-business-credit-setup-hidden';

    private loadSetup() {
        this.http.get<any>(`${API}/setup`).subscribe({
            next: s => { this.setup = s && Array.isArray(s.items) ? s : null; this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }

    /** Hidden once complete, or after "Hide" — unless an item that was done then is undone now. */
    setupVisible(): boolean {
        if (this.premiumLocked) return false; // the checklist is part of the licensed tier (0.5.0)
        if (!this.setup || !this.setup.items.length || this.setup.complete) return false;
        let hidden: string | null = null;
        try { hidden = localStorage.getItem(BusinessCreditComponent.SETUP_HIDDEN_KEY); } catch { hidden = null; }
        if (!hidden) return true;
        const undoneThen = new Set(hidden.split(',').filter(k => k && k !== '1'));
        return this.setup.items.some(i => !i.done && !undoneThen.has(i.key));
    }

    setupDoneCount(): number { return (this.setup?.items || []).filter(i => i.done).length; }

    hideSetup() {
        const undone = (this.setup?.items || []).filter(i => !i.done).map(i => i.key);
        try { localStorage.setItem(BusinessCreditComponent.SETUP_HIDDEN_KEY, ['1', ...undone].join(',')); } catch { /* private mode */ }
        this.cdr.markForCheck();
    }

    setupGo(it: { tab?: string; url?: string }) {
        if (it.tab) { this.go(it.tab as Tab); return; }
        if (it.url) window.open(`${location.origin}${location.pathname.replace(/\/extensions\/.*$/, '')}${it.url}`, '_blank', 'noopener');
    }

    // ── Weekly report (0.4.0) ──────────────────────────────────────────

    loadDigest() {
        this.digestLoading = true;
        this.http.get<any>(`${API}/digest/settings`).subscribe({
            next: d => { this.digest = d || null; this.digestRecipient = d?.recipient || ''; this.digestLoading = false; this.cdr.markForCheck(); },
            error: () => { this.digestLoading = false; this.cdr.markForCheck(); },
        });
    }

    toggleDigest() {
        if (!this.digest) return;
        this.saveDigest({ enabled: !this.digest.enabled });
    }

    saveDigestRecipient() {
        if (!this.digest) return;
        const r = (this.digestRecipient || '').trim();
        if (r === (this.digest.recipient || '')) return;
        this.saveDigest({ recipient: r || null });
    }

    private saveDigest(patch: { enabled?: boolean; recipient?: string | null }) {
        this.digestSaving = true;
        this.http.post<any>(`${API}/digest/settings`, patch).subscribe({
            next: d => { this.digest = d; this.digestRecipient = d?.recipient || ''; this.digestSaving = false; this.notification.success('Weekly report settings saved'); this.cdr.markForCheck(); },
            error: e => { this.digestSaving = false; this.notification.error(this.errMsg(e, 'Could not save the weekly report settings')); this.cdr.markForCheck(); },
        });
    }

    sendDigestTest() {
        this.digestSending = true;
        this.http.post<any>(`${API}/digest/send-test`, { to: (this.digestRecipient || '').trim() || undefined }).subscribe({
            next: r => {
                this.digestSending = false;
                if (r?.sent) this.notification.success(`Test report sent to ${r.to}`);
                else this.notification.error(r?.reason === 'no-recipient' ? 'No recipient — enter an address or set the channel\'s notification email.' : `Could not send: ${r?.reason || 'unknown error'}`);
                this.cdr.markForCheck();
            },
            error: e => { this.digestSending = false; this.notification.error(this.errMsg(e, 'Could not send the test report')); this.cdr.markForCheck(); },
        });
    }

    /** Fetches through HttpClient (so bearer sessions work) and opens the report in a new tab. */
    previewDigest() {
        this.busyKey = 'digest:preview';
        this.http.get(`${API}/digest/preview`, { responseType: 'text' }).subscribe({
            next: html => {
                this.busyKey = '';
                const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
                window.open(url, '_blank', 'noopener');
                setTimeout(() => URL.revokeObjectURL(url), 60_000);
                this.cdr.markForCheck();
            },
            error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Could not open the preview')); this.cdr.markForCheck(); },
        });
    }

    // ── Trial reminder + banner figures (0.4.0) ────────────────────────

    remindMe() {
        const email = (this.remindEmail || '').trim();
        if (!email) return;
        this.reminding = true;
        this.http.post<any>(`${API}/eval/remind-me`, { email }).subscribe({
            next: () => { this.reminding = false; this.remindDone = true; this.notification.success('We will email you before the evaluation ends'); this.cdr.markForCheck(); },
            error: e => { this.reminding = false; this.notification.error(this.errMsg(e, 'Could not save the reminder — try again shortly')); this.cdr.markForCheck(); },
        });
    }

    recentStatsLine(): string {
        return (this.meta?.recentStats || []).map((s: any) => `${s.value} ${s.label}`).join(' · ');
    }

    stat30(key: string): number {
        const v = Number(this.meta?.stats30?.[key]);
        return Number.isFinite(v) ? v : 0;
    }

    loadDashboard() {
        this.dashLoading = true;
        this.http.get<any>(`${API}/dashboard`, { params: this.chanParams() }).subscribe({
            next: d => {
                this.dashboard = d || {};
                // 0.3.3 servers embed the channel's loyalty stats; older ones leave the tile to the Loyalty tab's own load.
                if (d && d.loyalty && typeof d.loyalty === 'object') this.loyaltyStats = d.loyalty;
                this.dashLoading = false; this.loading = false; this.cdr.markForCheck();
            },
            error: e => { this.dashLoading = false; this.loading = false; this.notification.error(this.errMsg(e, 'Could not load the dashboard')); this.cdr.markForCheck(); },
        });
    }

    // ── Accounts list ────────────────────────────────────────────────

    loadAccounts(resetPage: boolean) {
        if (resetPage) this.accountPage = 1;
        this.accountsLoading = true;
        const params = this.chanParams({
            status: this.accountStatus, search: this.accountSearch.trim(), overdueOnly: this.accountOverdueOnly ? '1' : '',
            reviewDue: this.accountReviewDueOnly ? '1' : '',
            page: this.accountPage, pageSize: this.accountPageSize,
        });
        this.http.get<any>(`${API}/accounts`, { params }).subscribe({
            next: r => { this.accounts = this.asList<any>(r, 'items', 'accounts', 'rows'); this.accountsTotal = this.num(r?.total ?? r?.totalItems); this.accountsLoading = false; this.cdr.markForCheck(); },
            error: e => { this.accountsLoading = false; this.notification.error(this.errMsg(e, 'Could not load accounts')); this.cdr.markForCheck(); },
        });
    }

    searchCustomers() {
        if (this.custTimer) clearTimeout(this.custTimer);
        const q = this.custQuery.trim();
        if (q.length < 2) { this.custResults = []; return; }
        this.custTimer = setTimeout(() => {
            this.http.get<any>(`${API}/customers/search`, { params: this.chanParams({ q }) }).subscribe({
                next: r => { this.custResults = this.asList<any>(r, 'items', 'customers', 'rows').slice(0, 10); this.cdr.markForCheck(); },
                error: () => { this.custResults = []; this.cdr.markForCheck(); },
            });
        }, 250);
    }

    pickCustomer(c: any) {
        this.newAccount.customerId = c.id;
        this.newAccount.customerLabel = `${c.name || ((c.firstName || '') + ' ' + (c.lastName || '')).trim()} <${c.email || c.emailAddress || ''}>`;
        if (!this.newAccount.companyName && c.company) this.newAccount.companyName = c.company;
        this.custResults = [];
        this.custQuery = '';
        this.cdr.markForCheck();
    }

    createAccount() {
        if (!this.newAccount.customerId) return;
        const body: any = {
            customerId: this.newAccount.customerId,
            creditLimitMinor: this.toMinor(this.newAccount.creditLimit),
            termsDays: this.num(this.newAccount.termsDays) || 30,
            companyName: this.newAccount.companyName || null,
            billingEmail: this.newAccount.billingEmail || null,
            requirePurchaseOrder: !!this.newAccount.requirePurchaseOrder,
        };
        if (this.channelId != null) body.channelId = this.channelId;
        this.post(`${API}/accounts`, body, 'account:create', 'Account created', r => {
            this.newAccountOpen = false;
            this.newAccount = this.blankNewAccount();
            this.loadDashboard();
            const id = r?.id ?? r?.account?.id ?? r?.accountId;
            if (id) this.openAccount(id); else this.loadAccounts(true);
        });
    }

    // ── Account detail ───────────────────────────────────────────────

    acct(): any { return this.detail?.account || null; }
    avail(): any { return this.detail?.availability || {}; }

    openAccount(id: number | string | null | undefined) {
        if (id == null) return;
        this.selectedId = id;
        this.pane = 'summary';
        this.detail = null;
        this.limitHistory = [];
        this.acctInvoices = [];
        this.ledger = []; this.ledgerPage = 1; this.ledgerTotal = 0;
        this.statement = null; this.statementHtml = null;
        this.acctEvents = [];
        this.settleForm = this.blankSettleForm();
        this.settleAlloc = {};
        this.fundsHeldMinor = null;
        this.depositForm = this.blankDepositForm();
        this.withdrawForm = { amount: '', note: '' };
        this.topUpAmount = '';
        this.lastTopUpLink = null;
        this.statusReason = '';
        this.limitForm = { newLimit: '', kind: 'permanent', expiresAt: '', reason: '' };
        this.invAction = null;
        this.lastPayLink = null;
        this.planView = null;
        this.reviewNote = '';
        this.members = [];
        this.addMemberOpen = false;
        this.memberForm = { email: '', role: 'buyer' };
        if (this.tab !== 'accounts') this.tab = 'accounts';
        this.loadDetail();
    }

    /** The list, filtered client-side for "review due" in case the server ignores the `reviewDue` query param. */
    visibleAccounts(): any[] {
        return this.accountReviewDueOnly ? this.accounts.filter(a => !!a.reviewDue) : this.accounts;
    }

    closeDetail() {
        this.selectedId = null;
        this.detail = null;
        this.loadAccounts(false);
        this.cdr.markForCheck();
    }

    setPane(p: Pane) {
        this.pane = p;
        if (p === 'team') this.loadMembers();
        else if (p === 'invoices' && !this.acctInvoices.length) this.loadAcctInvoices();
        else if (p === 'ledger' && !this.ledger.length) this.loadLedger();
        else if (p === 'settle') this.loadAcctInvoices();
        else if (p === 'funds') this.loadFunds();
        else if (p === 'statement' && !this.statement) this.loadStatement();
        else if (p === 'events') this.loadAcctEvents();
        this.cdr.markForCheck();
    }

    loadDetail() {
        if (this.selectedId == null) return;
        this.detailLoading = true;
        this.http.get<any>(`${API}/accounts/${this.selectedId}`).subscribe({
            next: r => {
                // Tolerate `{ account, availability, events, limitHistory }` or a flat account row.
                const account = r?.account || r || null;
                this.detail = { account, availability: r?.availability || this.availabilityFrom(account), events: this.asList<any>(r, 'events'), limitHistory: this.asList<any>(r, 'limitHistory', 'limitChanges') };
                this.limitHistory = this.detail.limitHistory;
                this.acctEvents = this.detail.events;
                this.editForm = {
                    companyName: account?.companyName || '', companyNumber: account?.companyNumber || '', vatNumber: account?.vatNumber || '',
                    billingEmail: account?.billingEmail || '', termsDays: this.num(account?.termsDays), graceDays: this.num(account?.graceDays),
                    requirePurchaseOrder: !!account?.requirePurchaseOrder, notes: account?.notes || '',
                };
                if (this.limitForm.newLimit === '' && account) this.limitForm.newLimit = this.major(account.creditLimitMinor);
                this.detailLoading = false;
                if (!this.limitHistory.length) this.loadLimitHistory();
                this.cdr.markForCheck();
            },
            error: e => { this.detailLoading = false; this.notification.error(this.errMsg(e, 'Could not load the account')); this.cdr.markForCheck(); },
        });
    }

    private availabilityFrom(a: any): any {
        if (!a) return {};
        const effective = this.tempActive(a) ? this.num(a.tempLimitMinor) : this.num(a.creditLimitMinor);
        return {
            creditLimitMinor: this.num(a.creditLimitMinor), effectiveLimitMinor: effective, exposureMinor: this.num(a.exposureMinor),
            creditBalanceMinor: this.num(a.creditBalanceMinor), availableMinor: a.availableMinor != null ? this.num(a.availableMinor) : Math.max(0, effective - this.num(a.exposureMinor) + this.num(a.creditBalanceMinor)),
            overdueMinor: this.num(a.overdueMinor), oldestOverdueDays: this.num(a.oldestOverdueDays), status: a.status, termsDays: a.termsDays,
            noLimit: !!a.noLimit,
        };
    }

    private loadLimitHistory() {
        if (this.selectedId == null) return;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/limit-history`).subscribe({
            next: r => { this.limitHistory = this.asList<any>(r, 'items', 'history', 'rows'); this.cdr.markForCheck(); },
            error: () => undefined,
        });
    }

    saveAccount() {
        if (this.selectedId == null) return;
        const body = {
            companyName: this.editForm.companyName || null, companyNumber: this.editForm.companyNumber || null, vatNumber: this.editForm.vatNumber || null,
            billingEmail: this.editForm.billingEmail || null, termsDays: this.num(this.editForm.termsDays), graceDays: this.num(this.editForm.graceDays),
            requirePurchaseOrder: !!this.editForm.requirePurchaseOrder, notes: this.editForm.notes || null,
        };
        this.post(`${API}/accounts/${this.selectedId}`, body, 'account:save', 'Account updated', () => this.loadDetail());
    }

    setStatus(status: 'active' | 'suspended' | 'closed') {
        const a = this.acct();
        if (!a) return;
        const label = status === 'suspended' ? 'Suspend' : status === 'closed' ? 'Close' : (a.status === 'suspended' ? 'Reactivate' : 'Activate');
        const body = status === 'suspended'
            ? 'The customer can no longer pay on account until reactivated. Open invoices stay due.'
            : status === 'closed' ? 'The account is closed permanently for new orders. It can be reactivated later if needed.' : 'Pay on Account becomes available again for this customer.';
        this.confirm(`${label} this account?`, body, label, status === 'active' ? 'primary' : 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/accounts/${this.selectedId}/status`, { status, reason: this.statusReason || null }, 'account:status', `Account ${status}`, () => { this.statusReason = ''; this.loadDetail(); this.loadDashboard(); });
        });
    }

    submitLimit() {
        if (this.selectedId == null || this.limitForm.newLimit === '') return;
        const body: any = { newLimitMinor: this.toMinor(this.limitForm.newLimit), kind: this.limitForm.kind, reason: this.limitForm.reason || null };
        if (this.limitForm.kind === 'temporary') body.expiresAt = this.endOfDayIso(this.limitForm.expiresAt);
        this.post(`${API}/accounts/${this.selectedId}/limit`, body, 'account:limit', 'Credit limit updated', () => { this.limitForm.reason = ''; this.limitHistory = []; this.loadDetail(); this.loadDashboard(); });
    }

    loadAcctInvoices() {
        if (this.selectedId == null) return;
        this.acctInvoicesLoading = true;
        this.http.get<any>(`${API}/invoices`, { params: { accountId: String(this.selectedId), page: '1', pageSize: '200' } }).subscribe({
            next: r => { this.acctInvoices = this.asList<any>(r, 'items', 'invoices', 'rows'); this.acctInvoicesLoading = false; this.cdr.markForCheck(); this.loadActivePlans(); },
            error: e => { this.acctInvoicesLoading = false; this.notification.error(this.errMsg(e, 'Could not load invoices')); this.cdr.markForCheck(); },
        });
    }

    // ── Periodic review (0.3) ────────────────────────────────────────

    reviewText(): string {
        const a = this.acct();
        if (!a) return '';
        const at = a.reviewAt ? new Date(a.reviewAt) : null;
        const when = at && !isNaN(at.getTime()) ? at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
        let s = !when ? 'No review is scheduled yet — marking the account reviewed schedules the next one.'
            : (a.reviewDue || at!.getTime() <= Date.now()) ? `Review was due on ${when}. Check the limit, terms and trading history, then mark it reviewed.`
            : `Next review on ${when}.`;
        if (a.reviewNote) s += ` Last note: “${a.reviewNote}”`;
        return s;
    }

    markReviewed() {
        if (this.selectedId == null) return;
        this.post(`${API}/accounts/${this.selectedId}/review`, { note: this.reviewNote || null }, 'account:review', 'Account marked as reviewed', () => {
            this.reviewNote = '';
            this.loadDetail();
            this.loadDashboard();
        });
    }

    // ── Team members (0.3) ───────────────────────────────────────────

    loadMembers() {
        if (this.selectedId == null) return;
        this.membersLoading = true;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/members`).subscribe({
            next: r => { this.members = this.asList<any>(r, 'items', 'members', 'rows'); this.membersLoading = false; this.cdr.markForCheck(); },
            error: e => { this.membersLoading = false; this.notification.error(this.errMsg(e, 'Could not load the team')); this.cdr.markForCheck(); },
        });
    }

    memberName(m: any): string {
        if (!m) return '';
        const c = m.customer || {};
        return m.customerName || m.name || [m.firstName || c.firstName, m.lastName || c.lastName].filter(Boolean).join(' ') || '';
    }

    memberEmail(m: any): string {
        if (!m) return '';
        return m.emailAddress || m.email || m.customerEmail || m.customer?.emailAddress || '';
    }

    submitMember() {
        if (this.selectedId == null) return;
        const email = (this.memberForm.email || '').trim();
        if (!email) return;
        this.post(`${API}/accounts/${this.selectedId}/members`, { email, role: this.memberForm.role || 'buyer' }, 'member:add', `${email} added to the team`, () => {
            this.memberForm = { email: '', role: 'buyer' };
            this.addMemberOpen = false;
            this.loadMembers();
        }, e => this.memberError(e, email));
    }

    private memberError(e: any, email: string): boolean {
        const code = e?.error?.error;
        if (e?.status === 404 && code === 'no_customer') { this.notification.error(`No customer with the email ${email} exists in this channel — ask them to register on the storefront first.`); return true; }
        if (e?.status === 409 && code === 'already_member') { this.notification.error(`${email} is already on this team.`); return true; }
        if (e?.status === 409 && code === 'owns_account') { this.notification.error(`${email} owns their own credit account in this channel and cannot join another.`); return true; }
        return false;
    }

    changeRole(m: any, role: string) {
        if (this.selectedId == null || !m || !role || role === m.role) return;
        const previous = m.role;
        m.role = role;
        this.post(`${API}/accounts/${this.selectedId}/members/${m.id}`, { role }, 'member:' + m.id, `${this.memberName(m) || this.memberEmail(m)} is now a ${role}`, () => this.loadMembers(), () => { m.role = previous; return false; });
    }

    removeMember(m: any) {
        if (this.selectedId == null || !m || this.busyKey) return;
        const who = this.memberName(m) || this.memberEmail(m) || 'this member';
        this.confirm('Remove from the team?', `${who} will no longer be able to use this credit account. Their own customer record is untouched.`, 'Remove', 'danger').then(ok => {
            if (!ok) return;
            this.busyKey = 'member:' + m.id;
            this.cdr.markForCheck();
            this.http.delete<any>(`${API}/accounts/${this.selectedId}/members/${m.id}`).subscribe({
                next: () => { this.busyKey = ''; this.notification.success(`${who} removed`); this.loadMembers(); this.cdr.markForCheck(); },
                error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Could not remove the member')); this.cdr.markForCheck(); },
            });
        });
    }

    loadLedger() {
        if (this.selectedId == null) return;
        this.ledgerLoading = true;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/ledger`, { params: { page: String(this.ledgerPage), pageSize: '50' } }).subscribe({
            next: r => { this.ledger = this.asList<any>(r, 'items', 'rows', 'ledger'); this.ledgerTotal = this.num(r?.total ?? r?.totalItems); this.ledgerLoading = false; this.cdr.markForCheck(); },
            error: e => { this.ledgerLoading = false; this.notification.error(this.errMsg(e, 'Could not load the ledger')); this.cdr.markForCheck(); },
        });
    }

    openInvoices(): any[] { return this.acctInvoices.filter(i => this.isOpenInvoice(i)); }

    allocTotalMinor(): number {
        let total = 0;
        for (const inv of this.openInvoices()) total += this.toMinor(this.settleAlloc[inv.id]);
        return total;
    }

    submitSettlement() {
        if (this.selectedId == null) return;
        const amountMinor = this.toMinor(this.settleForm.amount);
        if (amountMinor <= 0) return;
        let allocations: any = 'auto';
        if (this.settleForm.mode === 'explicit') {
            allocations = this.openInvoices()
                .map(inv => ({ invoiceId: inv.id, amountMinor: this.toMinor(this.settleAlloc[inv.id]) }))
                .filter(x => x.amountMinor > 0);
        }
        const body: any = {
            accountId: this.selectedId, method: this.settleForm.method, amountMinor, reference: this.settleForm.reference || null,
            receivedAt: this.settleForm.receivedAt ? new Date(this.settleForm.receivedAt + 'T12:00:00').toISOString() : undefined,
            allocations, note: this.settleForm.note || null,
        };
        const a = this.acct();
        this.confirm('Record this settlement?', `${this.fmt(amountMinor, a?.currencyCode)} by ${this.methodLabel(this.settleForm.method)}${this.settleForm.reference ? ' (' + this.settleForm.reference + ')' : ''} will be applied to the account.`, 'Record', 'primary').then(ok => {
            if (!ok) return;
            this.post(`${API}/settlements`, body, 'settlement:create', 'Settlement recorded', () => {
                this.settleForm = this.blankSettleForm();
                this.settleAlloc = {};
                this.acctInvoices = [];
                this.ledger = [];
                this.loadDetail();
                this.loadDashboard();
                this.setPane('invoices');
            });
        });
    }

    // ── Prepaid funds ────────────────────────────────────────────────

    /** Funds held = unallocated settlement money. The detail's availability carries it; `GET accounts/:id/funds` is the fresh figure once the pane is open. */
    fundsHeld(): number {
        return this.fundsHeldMinor != null ? this.fundsHeldMinor : this.num(this.avail().creditBalanceMinor);
    }

    loadFunds() {
        if (this.selectedId == null) return;
        this.fundsLoading = true;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/funds`).subscribe({
            next: r => { this.fundsHeldMinor = this.num(r?.fundsHeldMinor); this.fundsLoading = false; this.cdr.markForCheck(); },
            error: e => { this.fundsLoading = false; this.notification.error(this.errMsg(e, 'Could not load the funds balance')); this.cdr.markForCheck(); },
        });
    }

    submitDeposit() {
        if (this.selectedId == null) return;
        const amountMinor = this.toMinor(this.depositForm.amount);
        if (amountMinor <= 0) return;
        const body: any = {
            method: this.depositForm.method, amountMinor, reference: this.depositForm.reference || null,
            receivedAt: this.depositForm.receivedAt ? new Date(this.depositForm.receivedAt + 'T12:00:00').toISOString() : undefined,
            note: this.depositForm.note || null,
        };
        const a = this.acct();
        this.confirm('Record this deposit?', `${this.fmt(amountMinor, a?.currencyCode)} by ${this.methodLabel(this.depositForm.method)}${this.depositForm.reference ? ' (' + this.depositForm.reference + ')' : ''} pays any open invoice first; the rest is held as funds on the account.`, 'Record deposit', 'primary').then(ok => {
            if (!ok) return;
            this.post(`${API}/accounts/${this.selectedId}/deposit`, body, 'funds:deposit', 'Deposit recorded', () => {
                this.depositForm = this.blankDepositForm();
                this.afterFundsChange();
            });
        });
    }

    submitWithdraw() {
        if (this.selectedId == null) return;
        const amountMinor = this.toMinor(this.withdrawForm.amount);
        if (amountMinor <= 0) return;
        const a = this.acct();
        this.confirm('Withdraw these funds?', `${this.fmt(amountMinor, a?.currencyCode)} of held funds is booked as refunded on the ledger and no longer settles invoices. Send the money back to the customer yourself — this does not move it.`, 'Withdraw', 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/accounts/${this.selectedId}/withdraw`, { amountMinor, note: this.withdrawForm.note || null }, 'funds:withdraw', 'Funds withdrawn', () => {
                this.withdrawForm = { amount: '', note: '' };
                this.afterFundsChange();
            }, e => {
                if (e?.status === 409 && e?.error?.error === 'insufficient_funds') {
                    this.notification.error(`Only ${this.fmt(e.error.availableMinor, a?.currencyCode)} is held on this account.`);
                    this.loadFunds();
                    return true;
                }
                return false;
            });
        });
    }

    /** Stripe Checkout link that adds funds to the account — same flow as an invoice pay link (premium). */
    topUpLink() {
        if (this.selectedId == null || this.busyKey) return;
        const amountMinor = this.toMinor(this.topUpAmount);
        if (amountMinor <= 0) return;
        this.busyKey = 'topup:link';
        this.cdr.markForCheck();
        this.http.post<any>(`${API}/accounts/${this.selectedId}/top-up-link`, { amountMinor }).subscribe({
            next: r => {
                this.busyKey = '';
                if (r?.url) {
                    this.lastTopUpLink = { url: r.url, amountMinor: this.num(r.amountMinor) || amountMinor };
                    this.copyText(r.url, 'Top-up link created and copied to the clipboard');
                } else this.notification.error(r?.message || 'No link was returned');
                this.cdr.markForCheck();
            },
            error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Could not create the top-up link — is the channel\'s Stripe payment method configured?')); this.cdr.markForCheck(); },
        });
    }

    private afterFundsChange() {
        this.acctInvoices = [];
        this.ledger = [];
        this.loadDetail();
        this.loadFunds();
        this.loadDashboard();
    }

    /** A settlement with no invoice allocations and money left over is a deposit or top-up held as funds. */
    isFundsRow(s: any): boolean {
        return !!s && this.allocationCount(s) === 0 && this.num(s.unallocatedMinor) > 0;
    }

    loadStatement() {
        if (this.selectedId == null || !this.statementMonth) return;
        const { from, to } = this.monthRange(this.statementMonth);
        this.statementLoading = true;
        this.statementHtml = null;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/statement`, { params: { from, to } }).subscribe({
            next: s => { this.statement = s || null; this.statementLoading = false; this.cdr.markForCheck(); this.loadStatementHtml(from, to); },
            error: e => { this.statementLoading = false; this.statement = null; this.notification.error(this.errMsg(e, 'Could not build the statement')); this.cdr.markForCheck(); },
        });
    }

    private loadStatementHtml(from: string, to: string) {
        this.http.get(`${API}/accounts/${this.selectedId}/statement.html`, { params: { from, to }, responseType: 'text' }).subscribe({
            next: html => { this.statementHtml = html ? this.sanitizer.bypassSecurityTrustHtml(html) : null; this.cdr.markForCheck(); },
            error: () => { this.statementHtml = null; this.cdr.markForCheck(); },
        });
    }

    /** Fetches through HttpClient (so bearer sessions work) and opens the HTML in a new tab. */
    openStatementTab() {
        if (this.selectedId == null) return;
        const { from, to } = this.monthRange(this.statementMonth);
        this.busyKey = 'statement:open';
        this.http.get(`${API}/accounts/${this.selectedId}/statement.html`, { params: { from, to }, responseType: 'text' }).subscribe({
            next: html => {
                this.busyKey = '';
                const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
                window.open(url, '_blank', 'noopener');
                setTimeout(() => URL.revokeObjectURL(url), 60_000);
                this.cdr.markForCheck();
            },
            error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Could not open the statement')); this.cdr.markForCheck(); },
        });
    }

    loadAcctEvents() {
        if (this.selectedId == null) return;
        this.eventsLoading = true;
        this.http.get<any>(`${API}/accounts/${this.selectedId}/events`, { params: { limit: '100' } }).subscribe({
            next: r => { this.acctEvents = this.asList<any>(r, 'items', 'events', 'rows'); this.eventsLoading = false; this.cdr.markForCheck(); },
            error: e => { this.eventsLoading = false; this.notification.error(this.errMsg(e, 'Could not load events')); this.cdr.markForCheck(); },
        });
    }

    // ── Applications ─────────────────────────────────────────────────

    setAppStatus(s: string) { this.appStatus = s; this.loadApplications(); }

    loadApplications() {
        this.appsLoading = true;
        this.http.get<any>(`${API}/applications`, { params: this.chanParams({ status: this.appStatus }) }).subscribe({
            next: r => {
                this.applications = this.asList<any>(r, 'items', 'applications', 'rows');
                if (this.appStatus === 'pending') this.pendingCount = this.applications.length;
                this.appsLoading = false; this.cdr.markForCheck();
            },
            error: e => { this.appsLoading = false; this.notification.error(this.errMsg(e, 'Could not load applications')); this.cdr.markForCheck(); },
        });
    }

    startApprove(a: any) {
        this.rejectTarget = null;
        this.approveTarget = a;
        this.approveForm = { limit: this.major(a.requestedLimitMinor), termsDays: this.num(a.requestedTermsDays) || 30, note: '' };
        // What a £0.00 limit means in the application's channel (Settings → Credit terms), for the hint under the form.
        this.approveZeroLimitNoLimit = null;
        const params: Record<string, string> = a?.channelId != null ? { channelId: String(a.channelId) } : {};
        this.http.get<any>(`${API}/config`, { params }).subscribe({
            next: c => { if (this.approveTarget === a) { this.approveZeroLimitNoLimit = !!this.num((c?.config || c || {}).zeroLimitNoLimit); this.cdr.markForCheck(); } },
            error: () => { /* no hint */ },
        });
        this.cdr.markForCheck();
    }

    /** What a £0.00 limit means in the channel of the application being approved; null until known. */
    approveZeroLimitNoLimit: boolean | null = null;

    /** A blank limit box is £0.00 too (toMinor('') = 0). */
    isZeroAmount(v: unknown): boolean {
        return v == null || String(v).trim() === '' || Number(v) === 0;
    }

    startReject(a: any) {
        this.approveTarget = null;
        this.rejectTarget = a;
        this.rejectNote = '';
        this.cdr.markForCheck();
    }

    cancelAppAction() { this.approveTarget = null; this.rejectTarget = null; this.cdr.markForCheck(); }

    submitApprove() {
        const a = this.approveTarget;
        if (!a || this.approveForm.limit === '') return;
        const body = { creditLimitMinor: this.toMinor(this.approveForm.limit), termsDays: this.num(this.approveForm.termsDays) || 30, note: this.approveForm.note || null };
        this.post(`${API}/applications/${a.id}/approve`, body, 'app:' + a.id, `Approved — account opened for ${a.companyName}`, r => {
            this.approveTarget = null;
            this.loadApplications();
            this.loadDashboard();
            const id = r?.accountId ?? r?.account?.id;
            if (r?.customerCreated) this.notification.info(`A customer account was opened for ${a.email}; the approval email has a link to choose a password.`);
            else if (r?.needsPassword) this.notification.info(`${a.email} had no password yet; the approval email has a link to choose one.`);
            else if (id) this.notification.info('Open the Accounts tab to review the new account.');
        }, e => {
            const code = e?.error?.error;
            if (e?.status === 409 && (code === 'no_customer' || code === 'login_conflict' || code === 'login_failed')) {
                this.notification.error(e?.error?.message || `Could not open a customer account for ${a.email}.`);
                return true;
            }
            return false;
        });
    }

    submitReject() {
        const a = this.rejectTarget;
        if (!a) return;
        this.confirm('Reject this application?', `${a.companyName} will be emailed the decision${this.rejectNote ? ' with your note' : ''}.`, 'Reject', 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/applications/${a.id}/reject`, { note: this.rejectNote || null }, 'app:' + a.id, 'Application rejected', () => { this.rejectTarget = null; this.loadApplications(); });
        });
    }

    // ── Invoices ─────────────────────────────────────────────────────

    loadInvoices(resetPage: boolean) {
        if (resetPage) this.invPage = 1;
        this.invoicesLoading = true;
        const params = this.chanParams({ status: this.invStatus, overdueOnly: this.invOverdueOnly ? '1' : '', page: this.invPage, pageSize: 50 });
        this.http.get<any>(`${API}/invoices`, { params }).subscribe({
            next: r => { this.invoices = this.asList<any>(r, 'items', 'invoices', 'rows'); this.invoicesTotal = this.num(r?.total ?? r?.totalItems); this.invoicesLoading = false; this.cdr.markForCheck(); this.loadActivePlans(); },
            error: e => { this.invoicesLoading = false; this.notification.error(this.errMsg(e, 'Could not load invoices')); this.cdr.markForCheck(); },
        });
    }

    startInvAction(inv: any, kind: InvActionKind) {
        this.planView = null;
        this.invAction = { inv, kind, note: '', amount: '', instalments: 3, startAt: this.isoDay(new Date(Date.now() + 30 * 86_400_000)), intervalDays: 30 };
        this.cdr.markForCheck();
    }

    cancelInvAction() { this.invAction = null; this.cdr.markForCheck(); }

    submitInvAction() {
        const act = this.invAction;
        if (!act) return;
        if (act.kind === 'plan') { this.submitPlan(); return; }
        const inv = act.inv;
        const cur = inv.currencyCode;
        const path = act.kind === 'write_off' ? 'write-off' : act.kind;
        const body: any = { note: act.note || null };
        if (act.kind === 'fee') body.amountMinor = this.toMinor(act.amount);
        const title = act.kind === 'write_off' ? `Write off ${inv.invoiceNumber}?` : act.kind === 'void' ? `Void ${inv.invoiceNumber}?` : `Add a ${this.fmt(body.amountMinor, cur)} fee?`;
        const text = act.kind === 'write_off' ? `${this.fmt(this.balanceOf(inv), cur)} is written off as bad debt. This cannot be undone.`
            : act.kind === 'void' ? 'The invoice is cancelled and its charge reversed on the ledger.'
            : `The fee is added to ${inv.invoiceNumber} and shown on the customer's next statement.`;
        this.confirm(title, text, act.kind === 'fee' ? 'Add fee' : (act.kind === 'void' ? 'Void' : 'Write off'), act.kind === 'fee' ? 'primary' : 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/invoices/${inv.id}/${path}`, body, 'invoice:' + inv.id, act.kind === 'fee' ? 'Fee added' : (act.kind === 'void' ? 'Invoice voided' : 'Invoice written off'), () => {
                this.invAction = null;
                this.afterInvoiceChange();
            });
        });
    }

    // ── Invoices raised by hand + one-click reminder (0.5.0, free) ───

    static blankRaiseForm() {
        return { lines: [{ description: '', quantity: 1, unitPrice: '' }], purchaseOrder: '', termsDays: '', notes: '', sendEmail: true, overrideLimit: false };
    }

    toggleRaiseInvoice() {
        this.raiseOpen = !this.raiseOpen;
        if (this.raiseOpen) this.raiseForm = BusinessCreditComponent.blankRaiseForm();
    }

    addRaiseLine() { this.raiseForm.lines.push({ description: '', quantity: 1, unitPrice: '' }); }
    removeRaiseLine(i: number) { if (this.raiseForm.lines.length > 1) this.raiseForm.lines.splice(i, 1); }

    raiseLineTotal(l: { quantity: any; unitPrice: any }): number {
        const q = Number(l.quantity);
        const unit = this.toMinor(l.unitPrice);
        return Number.isFinite(q) && q > 0 && unit > 0 ? Math.round(Math.round(q * 1000) / 1000 * unit) : 0;
    }

    raiseTotal(): number { return this.raiseForm.lines.reduce((s, l) => s + this.raiseLineTotal(l), 0); }

    submitRaiseInvoice() {
        if (this.selectedId == null) return;
        const lines = this.raiseForm.lines
            .filter(l => (l.description || '').trim() || this.toMinor(l.unitPrice) > 0)
            .map(l => ({ description: (l.description || '').trim(), quantity: Number(l.quantity), unitPriceMinor: this.toMinor(l.unitPrice) }));
        const body: any = {
            lines, purchaseOrder: (this.raiseForm.purchaseOrder || '').trim() || null, notes: (this.raiseForm.notes || '').trim() || null,
            sendEmail: this.raiseForm.sendEmail, overrideLimit: this.raiseForm.overrideLimit,
        };
        if (this.raiseForm.termsDays !== '' && this.raiseForm.termsDays !== null && this.raiseForm.termsDays !== undefined) body.termsDays = Number(this.raiseForm.termsDays);
        this.post(`${API}/accounts/${this.selectedId}/invoices`, body, 'invoice:raise', 'Invoice raised', r => {
            this.raiseOpen = false;
            this.raiseForm = BusinessCreditComponent.blankRaiseForm();
            this.afterInvoiceChange();
        });
    }

    remind(inv: any) {
        this.post(`${API}/invoices/${inv.id}/remind`, {}, 'remind:' + inv.id, `Reminder for ${inv.invoiceNumber} sent`, r => {
            this.afterInvoiceChange();
        });
    }

    payLink(inv: any) {
        if (this.busyKey) return;
        this.busyKey = 'paylink:' + inv.id;
        this.cdr.markForCheck();
        this.http.post<any>(`${API}/invoices/${inv.id}/pay-link`, {}).subscribe({
            next: r => {
                this.busyKey = '';
                if (r?.url) {
                    this.lastPayLink = { invoiceNumber: inv.invoiceNumber, url: r.url };
                    this.copyText(r.url, 'Pay link created and copied to the clipboard');
                } else this.notification.error(r?.message || 'No link was returned');
                this.afterInvoiceChange();
                this.cdr.markForCheck();
            },
            error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Could not create the pay link — is the channel\'s Stripe payment method configured?')); this.cdr.markForCheck(); },
        });
    }

    private afterInvoiceChange() {
        if (this.tab === 'invoices') { if (this.invView === 'plans') this.loadPlans(); else this.loadInvoices(false); }
        if (this.selectedId != null) { this.acctInvoices = []; this.ledger = []; this.loadDetail(); if (this.pane === 'invoices' || this.pane === 'settle') this.loadAcctInvoices(); }
        this.loadDashboard();
        this.loadActivePlans();
    }

    // ── Payment plans (0.3) ──────────────────────────────────────────

    setInvView(v: 'invoices' | 'plans') {
        this.invView = v;
        this.invAction = null;
        this.planView = null;
        if (v === 'plans') this.loadPlans(); else this.loadInvoices(false);
        this.cdr.markForCheck();
    }

    loadPlans() {
        this.plansLoading = true;
        this.http.get<any>(`${API}/plans`, { params: this.chanParams({ status: this.planStatus }) }).subscribe({
            next: r => { this.plans = this.asList<any>(r, 'items', 'plans', 'rows').map(p => this.normalisePlan(p)); this.plansLoading = false; this.cdr.markForCheck(); },
            error: e => { this.plansLoading = false; this.notification.error(this.errMsg(e, 'Could not load payment plans')); this.cdr.markForCheck(); },
        });
    }

    /** Active plans indexed by invoice — feeds the badge in every invoice table and the Overview KPI. Silent on failure. */
    private loadActivePlans() {
        this.http.get<any>(`${API}/plans`, { params: this.chanParams({ status: 'active' }) }).subscribe({
            next: r => {
                const list = this.asList<any>(r, 'items', 'plans', 'rows').map(p => this.normalisePlan(p));
                const map: Record<string, any> = {};
                for (const p of list) if (p && p.invoiceId != null) map[String(p.invoiceId)] = p;
                this.plansByInvoice = map;
                this.activePlansCount = list.length;
                this.cdr.markForCheck();
            },
            error: () => { this.activePlansCount = null; },
        });
    }

    private normalisePlan(p: any): any {
        if (!p || typeof p !== 'object') return null;
        let inst: any = p.instalments;
        if (typeof inst === 'string') { try { inst = JSON.parse(inst); } catch { inst = []; } }
        if (!Array.isArray(inst)) inst = [];
        return { ...p, instalments: inst.map((i: any, idx: number) => ({ ...i, n: i?.n ?? idx + 1, status: i?.status || 'due' })) };
    }

    /** The invoice's active plan: the row's own `plan` when active, else the map from `GET plans?status=active`. */
    planOf(inv: any): any {
        if (!inv) return null;
        const own = inv.plan ? this.normalisePlan(inv.plan) : null;
        if (own && own.status === 'active') return own;
        return this.plansByInvoice[String(inv.id)] || null;
    }

    planPaidCount(p: any): number { return (p?.instalments || []).filter((i: any) => i.status === 'paid').length; }
    planOverdueCount(p: any): number { return (p?.instalments || []).filter((i: any) => i.status === 'overdue').length; }
    planLabel(p: any): string { return `Plan ${this.planPaidCount(p)}/${(p?.instalments || []).length}`; }
    planClass(p: any): string { return this.planOverdueCount(p) > 0 ? 'lvl-bad' : 'lvl-info'; }

    planNextDue(p: any): string | null {
        const next = (p?.instalments || []).find((i: any) => i.status !== 'paid');
        return next?.dueAt || null;
    }

    planRemainingMinor(p: any): number {
        let total = 0;
        for (const i of p?.instalments || []) total += Math.max(0, this.num(i.amountMinor) - this.num(i.paidMinor));
        return total;
    }

    /** Client-side preview of the equal split the server will make (last instalment takes the rounding). */
    planPreview(): Array<{ n: number; dueAt: string; amountMinor: number }> {
        const act = this.invAction;
        if (!act || act.kind !== 'plan') return [];
        const count = Math.floor(this.num(act.instalments));
        if (count < 1 || count > 60) return [];
        const balance = this.balanceOf(act.inv);
        const start = act.startAt ? new Date(act.startAt + 'T12:00:00') : new Date();
        const interval = Math.max(1, this.num(act.intervalDays) || 30);
        const each = Math.floor(balance / count);
        const rows: Array<{ n: number; dueAt: string; amountMinor: number }> = [];
        for (let i = 0; i < count; i++) {
            rows.push({ n: i + 1, dueAt: new Date(start.getTime() + i * interval * 86_400_000).toISOString(), amountMinor: i === count - 1 ? balance - each * (count - 1) : each });
        }
        return rows;
    }

    submitPlan() {
        const act = this.invAction;
        if (!act || act.kind !== 'plan') return;
        const inv = act.inv;
        const count = Math.floor(this.num(act.instalments));
        if (count < 1) return;
        const body: any = { instalments: count, intervalDays: Math.max(1, this.num(act.intervalDays) || 30), note: act.note || null };
        if (act.startAt) body.startAt = new Date(act.startAt + 'T12:00:00').toISOString();
        this.confirm(`Create a ${count}-instalment plan for ${inv.invoiceNumber}?`, `${this.fmt(this.balanceOf(inv), inv.currencyCode)} is split across ${count} instalment${count === 1 ? '' : 's'} every ${body.intervalDays} days. The customer is emailed the schedule.`, 'Create plan', 'primary').then(ok => {
            if (!ok) return;
            this.post(`${API}/invoices/${inv.id}/plan`, body, 'invoice:' + inv.id, 'Payment plan created', r => {
                this.invAction = null;
                const plan = this.normalisePlan(r?.plan || r);
                if (plan && plan.instalments.length) this.planView = { inv, plan };
                this.afterInvoiceChange();
            });
        });
    }

    viewPlan(inv: any) {
        if (!inv) return;
        this.invAction = null;
        this.planCancelNote = '';
        this.planView = { inv, plan: this.planOf(inv) };
        this.planViewLoading = true;
        this.cdr.markForCheck();
        this.http.get<any>(`${API}/invoices/${inv.id}/plan`).subscribe({
            next: r => {
                this.planViewLoading = false;
                const plan = this.normalisePlan(r?.plan || (r && r.instalments ? r : null));
                if (this.planView && this.planView.inv === inv) this.planView = { inv, plan: plan || this.planView.plan };
                this.cdr.markForCheck();
            },
            error: e => { this.planViewLoading = false; if (e?.status !== 404) this.notification.error(this.errMsg(e, 'Could not load the plan')); this.cdr.markForCheck(); },
        });
    }

    cancelPlan(plan: any, inv?: any) {
        if (!plan || this.busyKey) return;
        const invoiceId = inv?.id ?? plan.invoiceId;
        const label = inv?.invoiceNumber || plan.invoiceNumber || ('invoice #' + invoiceId);
        this.confirm('Cancel this payment plan?', `${label} returns to its original due date — if that has passed it becomes overdue again and late fees resume. The instalments already paid stay allocated.`, 'Cancel plan', 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/invoices/${invoiceId}/plan/cancel`, { note: this.planCancelNote || null }, 'plan:' + plan.id, 'Payment plan cancelled', () => {
                this.planCancelNote = '';
                if (this.planView && String(this.planView.inv?.id) === String(invoiceId)) this.planView = null;
                this.afterInvoiceChange();
            });
        });
    }

    // ── Invitations (0.3) ────────────────────────────────────────────

    setInvitationStatus(s: string) { this.invitationStatus = s; this.loadInvitations(); }

    loadInvitations() {
        this.invitationsLoading = true;
        this.http.get<any>(`${API}/invitations`, { params: this.chanParams({ status: this.invitationStatus }) }).subscribe({
            next: r => {
                this.invitations = this.asList<any>(r, 'items', 'invitations', 'rows');
                if (this.invitationStatus === 'pending') this.pendingInvitationsCount = this.invitations.length;
                this.invitationsLoading = false; this.cdr.markForCheck();
            },
            error: e => { this.invitationsLoading = false; this.notification.error(this.errMsg(e, 'Could not load invitations')); this.cdr.markForCheck(); },
        });
    }

    submitInvite() {
        const email = (this.inviteForm.email || '').trim();
        if (!email || this.inviteForm.creditLimit === '') return;
        const body: any = {
            email, companyName: this.inviteForm.companyName || null, creditLimitMinor: this.toMinor(this.inviteForm.creditLimit),
            termsDays: this.num(this.inviteForm.termsDays) || this.num(this.cfg?.defaultTermsDays) || 30, message: this.inviteForm.message || null,
        };
        const ch = this.channelId ?? this.settingsChannelId;
        if (ch != null) body.channelId = ch;
        this.post(`${API}/invitations`, body, 'invitation:create', `Invitation sent to ${email}`, r => {
            const inv = r?.invitation || r || {};
            this.lastInviteLink = { email, url: r?.acceptUrl || inv.acceptUrl || this.inviteLink(inv) };
            this.inviteForm = this.blankInviteForm();
            this.inviteOpen = false;
            this.invitationStatus = 'pending';
            this.loadInvitations();
        });
    }

    resendInvitation(i: any) {
        if (!i) return;
        this.post(`${API}/invitations/${i.id}/resend`, {}, 'invitation:' + i.id, `Invitation re-sent to ${i.email}`, () => this.loadInvitations());
    }

    revokeInvitation(i: any) {
        if (!i || this.busyKey) return;
        this.confirm('Revoke this invitation?', `The link sent to ${i.email} stops working immediately. You can send a new invitation later.`, 'Revoke', 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/invitations/${i.id}/revoke`, {}, 'invitation:' + i.id, 'Invitation revoked', () => this.loadInvitations());
        });
    }

    /** The accept URL: as returned by the server, else rebuilt from the storefront URL and token when the list carries the token. */
    inviteLink(i: any): string {
        if (!i) return '';
        if (i.acceptUrl) return i.acceptUrl;
        const base = (this.cfg?.storefrontBaseUrl || this.serverSettings?.storefrontBaseUrl || '').replace(/\/+$/, '');
        return base && i.token ? `${base}/account/credit/accept?token=${encodeURIComponent(i.token)}` : '';
    }

    invitationExpired(i: any): boolean {
        if (!i) return false;
        if (i.status === 'expired') return true;
        return i.status === 'pending' && !!i.expiresAt && new Date(i.expiresAt).getTime() < Date.now();
    }

    invitationStatusLabel(i: any): string {
        if (this.invitationExpired(i)) return 'expired';
        return i?.status || '—';
    }

    invitationClass(i: any): string {
        if (this.invitationExpired(i)) return 'lvl-warn';
        return this.statusClass(i?.status);
    }

    // ── Loyalty (0.3) ────────────────────────────────────────────────

    /** Loyalty is configured per channel: the settings picker's channel, else the list filter's. */
    private loyaltyParams(extra: Record<string, any> = {}): Record<string, string> {
        const p: Record<string, string> = {};
        const ch = this.settingsChannelId ?? this.channelId;
        if (ch != null) p.channelId = String(ch);
        for (const k of Object.keys(extra)) {
            const v = extra[k];
            if (v !== undefined && v !== null && v !== '' && v !== false) p[k] = String(v);
        }
        return p;
    }

    loadLoyalty() {
        this.loadLoyaltyConfig();
        this.loadLoyaltyStats(false);
        this.loadLoyaltyMembers(true);
        if (this.loyaltyDetail) this.openLoyaltyAccount(this.loyaltyDetail);
    }

    loadLoyaltyConfig() {
        this.loyaltyCfgLoading = true;
        this.loyaltyCfgError = '';
        this.http.get<any>(`${API}/loyalty/config`, { params: this.loyaltyParams() }).subscribe({
            next: c => {
                const cfg = c?.config || c || {};
                let tiers: any = cfg.tiers;
                if (typeof tiers === 'string') { try { tiers = JSON.parse(tiers); } catch { tiers = []; } }
                if (!Array.isArray(tiers)) tiers = [];
                this.loyaltyCfg = {
                    ...cfg,
                    enabled: !!this.num(cfg.enabled),
                    earnOnAccountOrders: cfg.earnOnAccountOrders == null ? true : !!this.num(cfg.earnOnAccountOrders),
                    programmeName: cfg.programmeName || 'Reward points',
                    earnPointsPer100Minor: cfg.earnPointsPer100Minor == null ? 1 : Number(cfg.earnPointsPer100Minor),
                    redeemValueMinorPerPoint: cfg.redeemValueMinorPerPoint == null ? 1 : Number(cfg.redeemValueMinorPerPoint),
                    minRedeemPoints: cfg.minRedeemPoints == null ? 100 : this.num(cfg.minRedeemPoints),
                    maxRedeemPercent: cfg.maxRedeemPercent == null ? 50 : this.num(cfg.maxRedeemPercent),
                    expiryMonths: cfg.expiryMonths == null ? null : this.num(cfg.expiryMonths),
                    signupBonusPoints: this.num(cfg.signupBonusPoints),
                    tiers: tiers.map((t: any) => ({ name: t?.name || '', minLifetimePoints: this.num(t?.minLifetimePoints), multiplier: t?.multiplier == null ? 1 : Number(t.multiplier) })),
                };
                this.loyaltyCfgLoading = false;
                this.cdr.markForCheck();
            },
            error: e => { this.loyaltyCfgLoading = false; this.loyaltyCfg = null; this.loyaltyCfgError = this.errMsg(e, 'Could not load the programme settings'); this.cdr.markForCheck(); },
        });
    }

    addTier() {
        if (!this.loyaltyCfg) return;
        const last = this.loyaltyCfg.tiers[this.loyaltyCfg.tiers.length - 1];
        this.loyaltyCfg.tiers.push({ name: '', minLifetimePoints: last ? this.num(last.minLifetimePoints) * 2 || 1000 : 0, multiplier: last ? Number(last.multiplier) + 0.25 : 1 });
        this.cdr.markForCheck();
    }

    removeTier(i: number) {
        if (!this.loyaltyCfg) return;
        this.loyaltyCfg.tiers.splice(i, 1);
        this.cdr.markForCheck();
    }

    saveLoyaltyConfig() {
        const c = this.loyaltyCfg;
        if (!c) return;
        const tiers = (c.tiers || [])
            .filter((t: any) => (t.name || '').trim())
            .map((t: any) => ({ name: t.name.trim(), minLifetimePoints: Math.max(0, this.num(t.minLifetimePoints)), multiplier: Math.max(0, Number(t.multiplier) || 1) }))
            .sort((a: any, b: any) => a.minLifetimePoints - b.minLifetimePoints);
        const body: any = {
            enabled: !!c.enabled, programmeName: (c.programmeName || 'Reward points').trim(),
            earnPointsPer100Minor: Math.max(0, Number(c.earnPointsPer100Minor) || 0), redeemValueMinorPerPoint: Math.max(0, Number(c.redeemValueMinorPerPoint) || 0),
            minRedeemPoints: Math.max(0, this.num(c.minRedeemPoints)), maxRedeemPercent: Math.min(100, Math.max(0, this.num(c.maxRedeemPercent))),
            expiryMonths: c.expiryMonths === '' || c.expiryMonths == null ? null : Math.max(1, this.num(c.expiryMonths)),
            signupBonusPoints: Math.max(0, this.num(c.signupBonusPoints)), earnOnAccountOrders: !!c.earnOnAccountOrders, tiers,
        };
        const ch = this.settingsChannelId ?? this.channelId;
        if (ch != null) body.channelId = ch;
        this.loyaltyCfgSaving = true;
        this.cdr.markForCheck();
        this.http.post<any>(`${API}/loyalty/config`, body, { params: this.loyaltyParams() }).subscribe({
            next: () => { this.loyaltyCfgSaving = false; this.notification.success('Programme saved'); this.loadLoyaltyConfig(); this.loadLoyaltyStats(false); this.cdr.markForCheck(); },
            error: e => { this.loyaltyCfgSaving = false; this.notification.error(this.errMsg(e, 'Could not save the programme')); this.cdr.markForCheck(); },
        });
    }

    /** `quiet` = Overview use: no toast when the endpoint is missing or locked. */
    loadLoyaltyStats(quiet: boolean) {
        this.loyaltyStatsLoading = true;
        this.http.get<any>(`${API}/loyalty/stats`, { params: this.loyaltyParams() }).subscribe({
            next: s => { this.loyaltyStats = s?.stats || s || null; this.loyaltyStatsLoading = false; this.cdr.markForCheck(); },
            error: e => { this.loyaltyStatsLoading = false; if (!quiet) this.notification.error(this.errMsg(e, 'Could not load loyalty statistics')); this.cdr.markForCheck(); },
        });
    }

    statNum(key: string): number {
        const s = this.loyaltyStats;
        if (!s) return 0;
        const aliases: Record<string, string[]> = {
            members: ['members', 'memberCount', 'accounts', 'accountCount'],
            pointsOutstanding: ['pointsOutstanding', 'outstandingPoints', 'balancePoints', 'totalBalancePoints'],
            valueOutstandingMinor: ['valueOutstandingMinor', 'outstandingValueMinor', 'balanceValueMinor'],
            earnedLast30: ['earnedLast30Days', 'earnedLast30', 'earned30d', 'pointsEarnedLast30Days', 'last30.earned', 'last30Days.earned'],
            redeemedLast30: ['redeemedLast30Days', 'redeemedLast30', 'redeemed30d', 'pointsRedeemedLast30Days', 'last30.redeemed', 'last30Days.redeemed'],
        };
        for (const path of aliases[key] || [key]) {
            const v = this.dig(s, path);
            if (typeof v === 'number') return v;
            if (typeof v === 'string' && v !== '' && !isNaN(Number(v))) return Number(v);
        }
        return 0;
    }

    pointsOutstanding(): number { return this.hasKpi('pointsOutstanding') ? this.kpiNum('pointsOutstanding') : this.statNum('pointsOutstanding'); }

    /** Points → minor units at the configured redemption value (the summary's own figure wins when present). */
    pointsValueMinor(points: any): number {
        const rate = this.loyaltyCfg ? Number(this.loyaltyCfg.redeemValueMinorPerPoint) : (this.loyaltyDetail?.redeem?.valueMinorPerPoint ?? 1);
        return Math.floor(this.num(points) * (isNaN(rate) ? 1 : rate));
    }

    examplePoints(): number { return Math.max(1, this.num(this.loyaltyCfg?.minRedeemPoints) || 100); }

    loadLoyaltyMembers(resetPage: boolean) {
        if (resetPage) this.loyaltyPage = 1;
        this.loyaltyMembersLoading = true;
        this.http.get<any>(`${API}/loyalty/accounts`, { params: this.loyaltyParams({ search: this.loyaltySearch.trim(), page: this.loyaltyPage, pageSize: 25 }) }).subscribe({
            next: r => { this.loyaltyMembers = this.asList<any>(r, 'items', 'accounts', 'rows'); this.loyaltyTotal = this.num(r?.total ?? r?.totalItems); this.loyaltyMembersLoading = false; this.cdr.markForCheck(); },
            error: e => { this.loyaltyMembersLoading = false; this.notification.error(this.errMsg(e, 'Could not load loyalty members')); this.cdr.markForCheck(); },
        });
    }

    openLoyaltyAccount(row: any) {
        if (!row || row.customerId == null) return;
        const wasSame = this.loyaltyDetail && String(this.loyaltyDetail.customerId) === String(row.customerId);
        this.loyaltyDetail = wasSame ? this.loyaltyDetail : { ...row };
        if (!wasSame) { this.loyaltyTx = []; this.loyaltyTxPage = 1; this.loyaltyTxTotal = 0; this.adjustForm = { points: '', note: '' }; }
        this.loyaltyDetailLoading = true;
        this.cdr.markForCheck();
        this.http.get<any>(`${API}/loyalty/accounts/${row.customerId}`, { params: this.loyaltyParams() }).subscribe({
            next: r => {
                const s = r?.summary || r?.account || r || {};
                this.loyaltyDetail = { ...row, ...this.loyaltyDetail, ...s, customerId: row.customerId };
                this.loyaltyDetailLoading = false;
                this.cdr.markForCheck();
            },
            error: e => { this.loyaltyDetailLoading = false; this.notification.error(this.errMsg(e, 'Could not load the loyalty account')); this.cdr.markForCheck(); },
        });
        this.loadLoyaltyTx();
    }

    closeLoyaltyAccount() {
        this.loyaltyDetail = null;
        this.loyaltyTx = [];
        this.loadLoyaltyMembers(false);
        this.cdr.markForCheck();
    }

    loadLoyaltyTx() {
        const d = this.loyaltyDetail;
        if (!d || d.customerId == null) return;
        this.loyaltyTxLoading = true;
        this.http.get<any>(`${API}/loyalty/transactions`, { params: this.loyaltyParams({ customerId: d.customerId, page: this.loyaltyTxPage, pageSize: 25 }) }).subscribe({
            next: r => { this.loyaltyTx = this.asList<any>(r, 'items', 'transactions', 'rows'); this.loyaltyTxTotal = this.num(r?.total ?? r?.totalItems); this.loyaltyTxLoading = false; this.cdr.markForCheck(); },
            error: e => { this.loyaltyTxLoading = false; this.notification.error(this.errMsg(e, 'Could not load transactions')); this.cdr.markForCheck(); },
        });
    }

    submitAdjust() {
        const d = this.loyaltyDetail;
        const points = Math.trunc(this.num(this.adjustForm.points));
        if (!d || d.customerId == null || !points || !this.adjustForm.note) return;
        const body: any = { points, note: this.adjustForm.note };
        const ch = this.settingsChannelId ?? this.channelId;
        if (ch != null) body.channelId = ch;
        this.confirm(points > 0 ? `Add ${points} points?` : `Deduct ${Math.abs(points)} points?`, `${this.memberName(d) || this.memberEmail(d) || 'The customer'} will see “${this.adjustForm.note}” on their points history.`, 'Apply', points > 0 ? 'primary' : 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/loyalty/accounts/${d.customerId}/adjust`, body, 'loyalty:adjust', 'Points adjusted', () => {
                this.adjustForm = { points: '', note: '' };
                this.loyaltyTxPage = 1;
                this.openLoyaltyAccount(d);
                this.loadLoyaltyStats(true);
            });
        });
    }

    exportLoyaltyCsv() {
        this.downloadCsv(`${API}/loyalty/export.csv`, this.loyaltyParams(), 'business-credit-loyalty', 'export:loyalty');
    }

    txLabel(kind: string): string { return LOYALTY_TX_KINDS.find(k => k.key === kind)?.label || kind || '—'; }

    txClass(kind: string): string {
        switch (kind) {
            case 'earn': case 'bonus': case 'release': return 'lvl-ok';
            case 'redeem': return 'lvl-info';
            case 'adjust': return 'lvl-warn';
            case 'expire': case 'reversal': return 'lvl-bad';
            default: return '';
        }
    }

    // ── Settlements ──────────────────────────────────────────────────

    loadSettlements(resetPage: boolean) {
        if (resetPage) this.setPage = 1;
        this.settlementsLoading = true;
        const params = this.chanParams({ method: this.setMethod, page: this.setPage, pageSize: 50 });
        this.http.get<any>(`${API}/settlements`, { params }).subscribe({
            next: r => { this.settlements = this.asList<any>(r, 'items', 'settlements', 'rows'); this.settlementsTotal = this.num(r?.total ?? r?.totalItems); this.settlementsLoading = false; this.cdr.markForCheck(); },
            error: e => { this.settlementsLoading = false; this.notification.error(this.errMsg(e, 'Could not load settlements')); this.cdr.markForCheck(); },
        });
    }

    startRefund(s: any) {
        this.refundTarget = s;
        this.refundForm = { amount: this.major(s.amountMinor), note: '' };
        this.cdr.markForCheck();
    }

    cancelRefund() { this.refundTarget = null; this.cdr.markForCheck(); }

    submitRefund() {
        const s = this.refundTarget;
        if (!s) return;
        const amountMinor = this.toMinor(this.refundForm.amount);
        if (amountMinor <= 0) return;
        this.confirm('Record this refund?', `${this.fmt(amountMinor, s.currencyCode)} of settlement #${s.id} is reversed and the invoices it paid reopen. Refund the money through the original channel yourself.`, 'Record refund', 'danger').then(ok => {
            if (!ok) return;
            this.post(`${API}/settlements/${s.id}/refund`, { amountMinor, note: this.refundForm.note || null }, 'settlement:' + s.id, 'Refund recorded', () => {
                this.refundTarget = null;
                this.loadSettlements(false);
                this.loadDashboard();
            });
        });
    }

    allocationCount(s: any): number {
        const a = s?.allocations;
        if (Array.isArray(a)) return a.length;
        if (typeof a === 'string') { try { const p = JSON.parse(a); return Array.isArray(p) ? p.length : 0; } catch { return 0; } }
        return 0;
    }

    // ── CSV export (premium) ─────────────────────────────────────────

    exportCsv(kind: 'invoices' | 'settlements' | 'ledger', extra: Record<string, any>) {
        const params = this.chanParams({ ...extra, status: kind === 'invoices' ? this.invStatus : '', method: kind === 'settlements' ? this.setMethod : '' });
        this.downloadCsv(`${API}/export/${kind}.csv`, params, `business-credit-${kind}`, 'export:' + kind);
    }

    /** Fetches a CSV through HttpClient (bearer sessions work) and triggers a browser download. 402 → licence toast. */
    private downloadCsv(url: string, params: Record<string, string>, baseName: string, busyKey: string) {
        if (this.busyKey) return;
        this.busyKey = busyKey;
        this.cdr.markForCheck();
        this.http.get(url, { params, responseType: 'text' }).subscribe({
            next: csv => {
                this.busyKey = '';
                const objectUrl = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
                const a = document.createElement('a');
                a.href = objectUrl; a.download = `${baseName}-${this.isoDay(new Date())}.csv`;
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
                this.cdr.markForCheck();
            },
            error: e => { this.busyKey = ''; this.notification.error(this.errMsg(e, 'Export failed')); this.cdr.markForCheck(); },
        });
    }

    // ── Settings ─────────────────────────────────────────────────────

    private settingsParams(): Record<string, string> {
        return this.settingsChannelId != null ? { channelId: String(this.settingsChannelId) } : {};
    }

    loadConfig() {
        this.cfgLoading = true;
        this.cfgError = '';
        this.http.get<any>(`${API}/config`, { params: this.settingsParams() }).subscribe({
            next: c => {
                const cfg = c?.config || c || {};
                this.cfg = {
                    ...cfg,
                    requirePurchaseOrder: !!this.num(cfg.requirePurchaseOrder),
                    allowStorefrontApplications: !!this.num(cfg.allowStorefrontApplications),
                    cardSettlements: !!this.num(cfg.cardSettlements),
                    statementEmails: !!this.num(cfg.statementEmails),
                    autoSuspendAfterDays: cfg.autoSuspendAfterDays == null ? null : this.num(cfg.autoSuspendAfterDays),
                    lateFeePercentMonthly: cfg.lateFeePercentMonthly == null ? null : Number(cfg.lateFeePercentMonthly),
                    // 0.3: auto-approval, reviews, invitations, self-service
                    autoApproveEnabled: !!this.num(cfg.autoApproveEnabled),
                    autoApproveMinOrders: cfg.autoApproveMinOrders == null ? 1 : this.num(cfg.autoApproveMinOrders),
                    autoApproveRequireCompanyNumber: cfg.autoApproveRequireCompanyNumber == null ? true : !!this.num(cfg.autoApproveRequireCompanyNumber),
                    reviewEveryMonths: cfg.reviewEveryMonths == null ? 12 : this.num(cfg.reviewEveryMonths),
                    invitationDays: cfg.invitationDays == null ? 14 : this.num(cfg.invitationDays),
                    allowCustomerPlanRequests: cfg.allowCustomerPlanRequests == null ? true : !!this.num(cfg.allowCustomerPlanRequests),
                    allowMemberManagement: cfg.allowMemberManagement == null ? true : !!this.num(cfg.allowMemberManagement),
                    zeroLimitNoLimit: !!this.num(cfg.zeroLimitNoLimit),
                };
                this.cfgDefaultLimit = this.major(cfg.defaultLimitMinor);
                this.cfgAutoApproveMaxLimit = this.major(cfg.autoApproveMaxLimitMinor);
                this.cfgAutoApproveMinSpend = this.major(cfg.autoApproveMinSpendMinor);
                const sched = Array.isArray(cfg.reminderSchedule) ? cfg.reminderSchedule : this.parseSchedule(String(cfg.reminderSchedule || '')) || [];
                this.reminderScheduleText = sched.join(', ');
                this.cfgLoading = false;
                this.cdr.markForCheck();
            },
            error: e => { this.cfgLoading = false; this.cfg = null; this.cfgError = this.errMsg(e, 'Could not load the settings'); this.cdr.markForCheck(); },
        });
    }

    scheduleInvalid(): boolean { return this.parseSchedule(this.reminderScheduleText) === null; }

    /** "-3, 0, 7" → [-3, 0, 7]; null when a token is not a whole number. Empty text = empty schedule. */
    private parseSchedule(text: string): number[] | null {
        const t = (text || '').replace(/^\[|\]$/g, '').trim();
        if (!t) return [];
        const out: number[] = [];
        for (const tok of t.split(/[,\s]+/).filter(Boolean)) {
            if (!/^-?\d+$/.test(tok)) return null;
            out.push(Number(tok));
        }
        return Array.from(new Set(out)).sort((a, b) => a - b);
    }

    saveConfig() {
        if (!this.cfg) return;
        const sched = this.parseSchedule(this.reminderScheduleText);
        if (sched === null) return;
        const c = this.cfg;
        const body: any = {
            currencyCode: (c.currencyCode || 'GBP').toUpperCase(), defaultTermsDays: this.num(c.defaultTermsDays), defaultLimitMinor: this.toMinor(this.cfgDefaultLimit),
            graceDays: this.num(c.graceDays), invoicePrefix: c.invoicePrefix || 'INV-', statementDay: Math.min(28, Math.max(1, this.num(c.statementDay) || 1)),
            statementEmails: !!c.statementEmails, reminderSchedule: sched,
            autoSuspendAfterDays: c.autoSuspendAfterDays === '' || c.autoSuspendAfterDays == null ? null : this.num(c.autoSuspendAfterDays),
            lateFeePercentMonthly: c.lateFeePercentMonthly === '' || c.lateFeePercentMonthly == null ? null : Number(c.lateFeePercentMonthly),
            lateFeeGraceDays: this.num(c.lateFeeGraceDays), requirePurchaseOrder: !!c.requirePurchaseOrder,
            allowStorefrontApplications: !!c.allowStorefrontApplications, cardSettlements: !!c.cardSettlements,
            remittanceText: c.remittanceText || null, businessName: c.businessName || null, notifyEmail: c.notifyEmail || null,
            replyTo: c.replyTo || null, storefrontBaseUrl: c.storefrontBaseUrl || null, emailFooter: c.emailFooter || null,
            autoApproveEnabled: !!c.autoApproveEnabled, autoApproveMaxLimitMinor: this.toMinor(this.cfgAutoApproveMaxLimit),
            autoApproveMinOrders: Math.max(0, this.num(c.autoApproveMinOrders)), autoApproveMinSpendMinor: this.toMinor(this.cfgAutoApproveMinSpend),
            autoApproveRequireCompanyNumber: !!c.autoApproveRequireCompanyNumber,
            reviewEveryMonths: Math.max(1, this.num(c.reviewEveryMonths) || 12), invitationDays: Math.max(1, this.num(c.invitationDays) || 14),
            allowCustomerPlanRequests: !!c.allowCustomerPlanRequests, allowMemberManagement: !!c.allowMemberManagement,
            zeroLimitNoLimit: !!c.zeroLimitNoLimit,
        };
        if (this.settingsChannelId != null) body.channelId = this.settingsChannelId;
        this.cfgSaving = true;
        this.http.post<any>(`${API}/config`, body, { params: this.settingsParams() }).subscribe({
            next: () => { this.cfgSaving = false; this.notification.success('Settings saved'); this.loadConfig(); this.cdr.markForCheck(); },
            error: e => { this.cfgSaving = false; this.notification.error(this.errMsg(e, 'Could not save settings')); this.cdr.markForCheck(); },
        });
    }

    loadPreview() {
        this.previewLoading = true;
        this.http.get<any>(`${API}/dunning/preview`, { params: { kind: this.previewKind, ...this.settingsParams() } }).subscribe({
            next: p => {
                this.preview = p || null;
                this.previewHtml = p?.html ? this.sanitizer.bypassSecurityTrustHtml(p.html) : null;
                this.previewLoading = false; this.cdr.markForCheck();
            },
            error: e => { this.previewLoading = false; this.preview = null; this.previewHtml = null; this.notification.error(this.errMsg(e, 'Could not render the preview')); this.cdr.markForCheck(); },
        });
    }

    sendTest() {
        const to = (this.testTo || '').trim();
        if (!to) return;
        this.testSending = true;
        const body: any = { kind: this.previewKind, to };
        if (this.settingsChannelId != null) body.channelId = this.settingsChannelId;
        this.http.post<any>(`${API}/dunning/test-email`, body).subscribe({
            next: r => {
                this.testSending = false;
                if (r && r.ok === false) this.notification.error(r.reason || r.message || 'The mailer refused the message');
                else this.notification.success(`Test email sent to ${to}`);
                this.cdr.markForCheck();
            },
            error: e => { this.testSending = false; this.notification.error(this.errMsg(e, 'Could not send the test email')); this.cdr.markForCheck(); },
        });
    }

    runDunning() {
        this.confirm('Run the daily process now?', 'Overdue invoices are marked, reminders and statements are emailed to customers, late fees applied and accounts suspended according to the settings. This is the same job the worker runs every morning.', 'Run now', 'primary').then(ok => {
            if (!ok) return;
            this.dunningRunning = true;
            this.cdr.markForCheck();
            // 0.3.3: the server answers 202 { started } at once and works in the
            // background; poll the status every 3 s until the run is over. An older
            // server still returns the report itself.
            this.http.post<any>(`${API}/dunning/run`, {}).subscribe({
                next: r => {
                    if (r && r.started === true) { this.startDunningPoll(); return; }
                    this.finishDunning(r?.report || r || {});
                },
                error: e => { this.dunningRunning = false; this.notification.error(this.errMsg(e, 'The run failed')); this.cdr.markForCheck(); },
            });
        });
    }

    private startDunningPoll() {
        this.stopDunningPoll();
        const tick = () => {
            this.http.get<any>(`${API}/dunning/status`).subscribe({
                next: st => {
                    if (st && st.running) return;
                    this.stopDunningPoll();
                    const last = st?.lastRun;
                    if (last && last.outcome === 'locked') {
                        this.dunningRunning = false;
                        this.notification.warning('Skipped: another process is running the daily pass');
                        this.cdr.markForCheck();
                        return;
                    }
                    if (last && last.outcome === 'failed') {
                        this.dunningRunning = false;
                        this.notification.error(last.error || 'The run failed');
                        this.cdr.markForCheck();
                        return;
                    }
                    this.finishDunning(st?.lastReport || {});
                },
                error: () => undefined, // transient; the next tick tries again
            });
        };
        this.dunningPoll = setInterval(tick, 3000);
        tick();
    }

    private stopDunningPoll() {
        if (this.dunningPoll) clearInterval(this.dunningPoll);
        this.dunningPoll = null;
    }

    private finishDunning(report: any) {
        this.dunningRunning = false;
        this.dunningReport = report;
        this.notification.success('Daily run finished');
        this.loadDashboard();
        this.stale('accounts', 'invoices', 'plans', 'settlements');
        this.cdr.markForCheck();
    }

    reportRows(): Array<{ key: string; value: string }> {
        const r = this.dunningReport;
        if (!r || typeof r !== 'object') return [];
        const labels: Record<string, string> = {
            scanned: 'Invoices scanned', markedOverdue: 'Marked overdue', remindersSent: 'Reminders sent', feesApplied: 'Late fees applied',
            suspended: 'Accounts suspended', tempLimitsExpired: 'Temporary limits expired', statementsSent: 'Statements sent', creditApplied: 'Held credit applied',
            invitationsExpired: 'Invitations expired', reviewsDue: 'Review reminders sent', planInstalmentsOverdue: 'Plan instalments overdue', errors: 'Errors',
        };
        return Object.keys(r).map(k => {
            const v = r[k];
            const value = Array.isArray(v) ? (v.length ? v.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('; ') : 'none') : (v && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '—'));
            return { key: labels[k] || k, value };
        });
    }

    // ── Licence & billing (same flow as every HULO plugin) ───────────

    licenceKeyInput = '';
    activating = false;
    buyPlan: 'monthly' | 'annual' | 'lifetime' = 'monthly';
    buying = false;
    claim: any = null;
    portalOpening = false;
    private claimTimer: any = null;

    buyLicence() {
        this.buying = true;
        this.http.post<any>(`${API}/licence/purchase-link`, { plan: this.buyPlan }).subscribe({
            next: r => {
                this.buying = false;
                if (r?.url) {
                    window.open(r.url, '_blank', 'noopener');
                    this.claim = { state: 'pending' };
                    this.startClaimPoll();
                }
                this.cdr.markForCheck();
            },
            error: e => { this.buying = false; this.notification.error(this.errMsg(e, 'Could not start checkout — try again shortly')); this.cdr.markForCheck(); },
        });
    }

    buyLifetime() { this.buyPlan = 'lifetime'; this.buyLicence(); }

    checkClaim(force = false) {
        this.http.get<any>(`${API}/licence/claim-status` + (force ? '?check=1' : '')).subscribe({
            next: r => {
                const wasPending = this.claim?.state === 'pending';
                this.claim = r;
                if (r?.state === 'pending') { if (!this.claimTimer) this.startClaimPoll(); }
                else this.stopClaimPoll();
                if (r?.licensed && (wasPending || r?.state === 'installed') && !this.meta?.licensed) {
                    this.notification.success('Licence installed — all features enabled');
                    this.loadMeta();
                }
                this.cdr.markForCheck();
            },
            error: () => undefined,
        });
    }

    private startClaimPoll() { this.stopClaimPoll(); this.claimTimer = setInterval(() => this.checkClaim(false), 15000); }
    private stopClaimPoll() { if (this.claimTimer) { clearInterval(this.claimTimer); this.claimTimer = null; } }

    licenceLabel(): string {
        const l: any = this.meta?.licence;
        if (!l) return 'active licence';
        const d = (s: string) => new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
        if (l.master) return 'master licence — covers every HULO plugin on this server';
        if (l.plan === 'lifetime') return 'lifetime licence — never expires, every update included';
        if (l.trialEndsAt && new Date(l.trialEndsAt).getTime() > Date.now()) {
            return `free trial on the ${l.plan} plan — first charge on ${d(l.trialEndsAt)}; cancel any time before then via Manage billing`;
        }
        return `${l.plan} subscription — renews automatically${l.expiresAt ? ' (current key valid until ' + d(l.expiresAt) + ')' : ''}`;
    }

    openPortal() {
        this.portalOpening = true;
        this.http.post<any>(`${API}/licence/portal-link`, {}).subscribe({
            next: r => { this.portalOpening = false; if (r?.url) window.open(r.url, '_blank', 'noopener'); this.cdr.markForCheck(); },
            error: e => { this.portalOpening = false; this.notification.error(this.errMsg(e, 'Could not open the billing portal')); this.cdr.markForCheck(); },
        });
    }

    activateLicence() {
        const key = (this.licenceKeyInput || '').trim();
        if (!key) return;
        this.activating = true;
        this.http.post<any>(`${API}/licence/activate`, { key }).subscribe({
            next: r => {
                this.activating = false;
                this.licenceKeyInput = '';
                this.notification.success(r?.message || 'Licence activated — all features enabled');
                this.loadMeta();
                this.cdr.markForCheck();
            },
            error: e => {
                this.activating = false;
                this.notification.error(this.errMsg(e, 'That key did not validate — check it was copied completely'));
                this.cdr.markForCheck();
            },
        });
    }

    updateAvailable(): boolean {
        const u = this.meta?.update;
        return !!(u && u.latest && u.updateAvailable !== false && u.latest !== this.meta?.version);
    }

    runUpdate() {
        const target = this.meta?.update?.latest;
        this.confirm('Update the plugin now?', `Installs ${this.meta?.name} ${target} through the host's package manager and restarts the server. The admin UI will be unavailable for a minute.`, 'Update', 'primary').then(ok => {
            if (!ok) return;
            this.updating = true;
            this.updateMessage = '';
            this.cdr.markForCheck();
            this.http.post<any>(`${API}/update/run`, { version: target }).subscribe({
                next: r => { this.updating = false; this.updateMessage = r?.message || 'Update started — the server is restarting.'; this.notification.success(this.updateMessage); this.cdr.markForCheck(); },
                error: e => { this.updating = false; this.updateMessage = this.errMsg(e, 'The update could not be started — run the install command on the server instead.'); this.notification.error(this.updateMessage); this.cdr.markForCheck(); },
            });
        });
    }

    // ── Shared HTTP + dialog helpers ─────────────────────────────────

    /**
     * POST with the single-flight `busyKey` guard. A 402 from a premium
     * endpoint is turned into a licence notification; `onError` may claim
     * an error (return true) to suppress the generic toast.
     */
    private post(url: string, body: any, busyKey: string, okMessage: string, after: (r: any) => void, onError?: (e: any) => boolean) {
        if (this.busyKey) return;
        this.busyKey = busyKey;
        this.cdr.markForCheck();
        this.http.post<any>(url, body).subscribe({
            next: r => {
                this.busyKey = '';
                if (r && r.ok === false) this.notification.error(r.message || r.error || 'The action was refused');
                else this.notification.success(r?.message || okMessage);
                this.loadedAt = {}; // data changed: every list refetches on its next visit
                after(r);
                this.cdr.markForCheck();
            },
            error: e => {
                this.busyKey = '';
                if (!(onError && onError(e))) this.notification.error(this.errMsg(e, 'The action failed'));
                this.cdr.markForCheck();
            },
        });
    }

    private confirm(title: string, body: string, okLabel: string, style: 'primary' | 'danger'): Promise<boolean> {
        return new Promise(resolve => {
            this.modal.dialog<boolean>({
                title,
                body,
                buttons: [
                    { type: 'secondary', label: 'Back' },
                    { type: style, label: okLabel, returnValue: true },
                ],
            }).subscribe({ next: v => resolve(!!v), error: () => resolve(false) });
        });
    }

    copyText(text: string, okMessage = 'Copied to the clipboard') {
        const clip = navigator.clipboard;
        if (!clip) { this.notification.info(text); return; }
        clip.writeText(text).then(() => this.notification.success(okMessage), () => this.notification.info(text));
    }

    // ── Derived values for the template ──────────────────────────────

    /** Reads a number from the dashboard, tolerating a few plausible key shapes. */
    kpiNum(key: string): number {
        const d = this.dashboard;
        if (!d) return 0;
        const aliases: Record<string, string[]> = {
            totalExposureMinor: ['totalExposureMinor', 'exposureMinor', 'totals.exposureMinor', 'totals.totalExposureMinor'],
            totalOverdueMinor: ['totalOverdueMinor', 'overdueMinor', 'totals.overdueMinor', 'totals.totalOverdueMinor'],
            creditBalanceMinor: ['creditBalanceHeldMinor', 'creditBalanceMinor', 'creditHeldMinor', 'totals.creditBalanceMinor'],
            dueIn7DaysMinor: ['dueIn7DaysMinor', 'dueIn7Days.amountMinor', 'dueIn7Days.minor', 'totals.dueIn7DaysMinor'],
            dueIn7DaysCount: ['dueIn7DaysCount', 'dueIn7Days.count', 'dueIn7Days'],
            accountsActive: ['accountsByStatus.active', 'accounts.active', 'accountsActive'],
            invoicesOverdue: ['overdueInvoiceCount', 'invoicesOverdue', 'overdueInvoices', 'overdueCount', 'invoices.overdue'],
            applicationsPending: ['pendingApplications', 'applicationsPending', 'applications.pending'],
            reviewsDue: ['reviewsDue', 'accountsReviewDue', 'reviewsDueCount', 'reviewDue'],
            pendingInvitations: ['pendingInvitations', 'invitationsPending', 'invitations.pending'],
            activePlans: ['activePlans', 'plansActive', 'plans.active', 'activePlanCount'],
            pointsOutstanding: ['loyalty.pointsOutstanding', 'pointsOutstanding', 'loyaltyPointsOutstanding'],
        };
        const paths = aliases[key] || (key.startsWith('accounts.') ? ['accountsByStatus.' + key.slice(9), key] : [key]);
        for (const path of paths) {
            const v = this.dig(d, path);
            if (typeof v === 'number') return v;
            if (typeof v === 'string' && v !== '' && !isNaN(Number(v))) return Number(v);
        }
        return 0;
    }

    /** Whether the dashboard carries a figure for the key at all (so optional 0.3 tiles can hide on an older server). */
    hasKpi(key: string): boolean {
        const d = this.dashboard;
        if (!d) return false;
        const probe: Record<string, string[]> = {
            reviewsDue: ['reviewsDue', 'accountsReviewDue', 'reviewsDueCount', 'reviewDue'],
            pendingInvitations: ['pendingInvitations', 'invitationsPending', 'invitations.pending'],
            activePlans: ['activePlans', 'plansActive', 'plans.active', 'activePlanCount'],
            pointsOutstanding: ['loyalty.pointsOutstanding', 'pointsOutstanding', 'loyaltyPointsOutstanding'],
        };
        for (const path of probe[key] || [key]) {
            const v = this.dig(d, path);
            if (typeof v === 'number' || (typeof v === 'string' && v !== '' && !isNaN(Number(v)))) return true;
        }
        return false;
    }

    pendingApplications(): number { return this.kpiNum('applicationsPending') || this.pendingCount; }
    reviewsDueCount(): number { return this.kpiNum('reviewsDue'); }
    pendingInvitations(): number { return this.hasKpi('pendingInvitations') ? this.kpiNum('pendingInvitations') : (this.pendingInvitationsCount || 0); }
    activePlans(): number { return this.hasKpi('activePlans') ? this.kpiNum('activePlans') : (this.activePlansCount || 0); }

    dashCurrency(): string { return this.dashboard?.currencyCode || this.cfg?.currencyCode || 'GBP'; }
    cfgCurrency(): string { return this.cfg?.currencyCode || this.dashboard?.currencyCode || 'GBP'; }

    agingRows(): Array<{ key: string; label: string; minor: number; pct: number }> {
        const aging = this.dashboard?.aging;
        if (!aging || typeof aging !== 'object') return [];
        const rows = AGING_BUCKETS.map(b => ({ key: b.key, label: b.label, minor: this.num(aging[b.key]?.minor ?? aging[b.key]?.amountMinor ?? aging[b.key]), pct: 0 }));
        const max = Math.max(0, ...rows.map(r => r.minor));
        if (max <= 0) return rows.some(r => r.minor !== 0) ? rows : [];
        for (const r of rows) r.pct = Math.max(0, Math.min(100, (r.minor / max) * 100));
        return rows;
    }

    topExposures(): any[] { return this.asList<any>(this.dashboard, 'topExposures', 'top'); }

    attentionCount(): number { return (this.kpiNum('totalOverdueMinor') > 0 ? 1 : 0) + this.pendingApplications(); }

    statusSentence(): string {
        if (!this.dashboard) return this.loading ? 'Loading…' : 'Dashboard unavailable.';
        const parts: string[] = [];
        const od = this.kpiNum('totalOverdueMinor'); if (od > 0) parts.push(`${this.fmt(od, this.dashCurrency())} overdue across accounts`);
        const p = this.pendingApplications(); if (p) parts.push(`${p} credit application${p === 1 ? '' : 's'} waiting for a decision`);
        const tier = this.premiumLocked
            ? 'Free tier: accounts, Pay-on-Account, invoices, settlements and statements are active; pay links, reminders, late fees, auto-suspend and exports are waiting for a licence.'
            : 'All features active.';
        return parts.length ? `${parts.join(' · ')}. ${tier}` : `Nothing needs attention. ${tier}`;
    }

    usedPct(): number {
        const a = this.avail();
        if (a.noLimit) return 0;
        const limit = this.num(a.effectiveLimitMinor) || this.num(a.creditLimitMinor);
        if (limit <= 0) return this.num(a.exposureMinor) > 0 ? 100 : 0;
        return Math.max(0, Math.min(100, (this.num(a.exposureMinor) / limit) * 100));
    }

    tempActive(a: any): boolean {
        return !!a && a.tempLimitMinor != null && !!a.tempLimitExpiresAt && new Date(a.tempLimitExpiresAt).getTime() > Date.now();
    }

    accountLabel(a: any): string {
        if (!a) return '—';
        return a.companyName || this.customerName(a) || a.accountRef || (a.accountId != null ? '#' + a.accountId : (a.id != null ? '#' + a.id : '—'));
    }

    customerName(a: any): string {
        if (!a) return '';
        return a.customerName || [a.firstName, a.lastName].filter(Boolean).join(' ') || a.emailAddress || '';
    }

    balanceOf(inv: any): number {
        if (!inv) return 0;
        if (inv.balanceMinor != null) return this.num(inv.balanceMinor);
        return Math.max(0, this.num(inv.amountMinor) + this.num(inv.lateFeeMinor) - this.num(inv.paidMinor));
    }

    isOpenInvoice(inv: any): boolean { return inv && (inv.status === 'open' || inv.status === 'part_paid' || inv.status === 'overdue'); }

    invStatusLabel(s: string): string { return INVOICE_STATUSES.find(x => x.key === s)?.label || s || '—'; }
    methodLabel(m: string): string { return SETTLEMENT_METHODS.find(x => x.key === m)?.label || m || '—'; }

    statusClass(s: string): string {
        switch (s) {
            case 'active': case 'paid': case 'approved': case 'completed': case 'accepted': return 'lvl-ok';
            case 'pending': case 'open': case 'part_paid': return 'lvl-info';
            case 'suspended': case 'overdue': case 'rejected': case 'failed': case 'defaulted': return 'lvl-bad';
            case 'closed': case 'written_off': case 'void': case 'withdrawn': case 'refunded': case 'expired': case 'revoked': case 'cancelled': return 'lvl-warn';
            default: return '';
        }
    }

    ledgerClass(kind: string): string {
        switch (kind) {
            case 'charge': case 'fee': return 'lvl-warn';
            case 'payment': case 'credit_note': return 'lvl-ok';
            case 'write_off': case 'refund': return 'lvl-bad';
            case 'adjustment': return 'lvl-info';
            default: return '';
        }
    }

    eventClass(type: string): string {
        if (!type) return '';
        if (/suspended|overdue|rejected|written_off|void|fee/.test(type)) return 'lvl-bad';
        if (/approved|paid|settlement|reactivated|created/.test(type)) return 'lvl-ok';
        if (/reminder|statement|limit/.test(type)) return 'lvl-info';
        return '';
    }

    payloadText(p: any): string {
        if (p == null || p === '') return '—';
        let obj: any = p;
        if (typeof p === 'string') { try { obj = JSON.parse(p); } catch { return p; } }
        if (obj && typeof obj === 'object') {
            return Object.keys(obj).map(k => `${k}: ${typeof obj[k] === 'object' ? JSON.stringify(obj[k]) : obj[k]}`).join(' · ');
        }
        return String(obj);
    }

    /** Template-safe rendering of a `{{var}}` placeholder (a literal in the template would be parsed as ICU). */
    tv(name: string): string { return '{{' + name + '}}'; }

    padSeq(n: any): string { return String(this.num(n) || 1).padStart(6, '0'); }

    hasMore(count: number, page: number, total: number): boolean {
        if (total > 0) return page * (count || 1) < total && count > 0;
        return count >= 25;
    }

    /** Minor units → localised currency string via Intl; falls back to a plain decimal for unknown codes. */
    fmt(minor: number | string | null | undefined, currency?: string | null): string {
        if (minor == null || minor === '' || isNaN(Number(minor))) return '—';
        const major = Number(minor) / 100;
        const cur = currency || this.dashCurrency();
        try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(major); } catch { /* unknown code */ }
        return major.toFixed(2) + ' ' + cur;
    }

    /** "12.34" → 1234; tolerant of blanks and thousands separators. */
    toMinor(v: any): number {
        if (v == null || v === '') return 0;
        const n = Number(String(v).replace(/[,\s]/g, ''));
        return isNaN(n) ? 0 : Math.round(n * 100);
    }

    /** Minor → "12.34" for form inputs. */
    major(minor: any): string {
        const n = Number(minor);
        return minor == null || isNaN(n) ? '' : (n / 100).toFixed(2);
    }

    isNeg(v: any): boolean { return this.num(v) < 0; }

    webhookUrl(): string { return `${this.serverSettings?.publicBaseUrl || 'https://<publicBaseUrl>'}/business-credit/stripe-webhook`; }

    num(v: any): number {
        if (v === true) return 1;
        const n = Number(v);
        return v == null || v === '' || isNaN(n) ? 0 : n;
    }

    // ── Normalisers ──────────────────────────────────────────────────

    private blankNewAccount(): any {
        return { customerId: null, customerLabel: '', creditLimit: '', termsDays: 30, companyName: '', billingEmail: '', requirePurchaseOrder: false };
    }

    private blankSettleForm(): any {
        return { method: 'bank_transfer', amount: '', reference: '', receivedAt: this.isoDay(new Date()), note: '', mode: 'auto' };
    }

    private blankDepositForm(): any {
        return { method: 'bank_transfer', amount: '', reference: '', receivedAt: this.isoDay(new Date()), note: '' };
    }

    private blankInviteForm(): any {
        return { email: '', companyName: '', creditLimit: '', termsDays: this.num(this.cfg?.defaultTermsDays) || 30, message: '' };
    }

    private currentMonth(): string {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }

    private monthRange(ym: string): { from: string; to: string } {
        const [y, m] = ym.split('-').map(Number);
        const from = `${y}-${String(m).padStart(2, '0')}-01`;
        const last = new Date(y, m, 0).getDate();
        const to = `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
        return { from, to };
    }

    private isoDay(d: Date): string {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    private endOfDayIso(day: string): string | null {
        if (!day) return null;
        const d = new Date(day + 'T23:59:59');
        return isNaN(d.getTime()) ? null : d.toISOString();
    }

    private asList<T>(r: any, ...keys: string[]): T[] {
        if (Array.isArray(r)) return r as T[];
        if (r && typeof r === 'object') {
            for (const k of keys) if (Array.isArray(r[k])) return r[k] as T[];
        }
        return [];
    }

    private dig(obj: any, path: string): any {
        return path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);
    }

    /** Error → message. HTTP 402 from a premium endpoint gets a licence-specific line. */
    private errMsg(e: any, fallback: string): string {
        let body: any = e?.error;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = { message: body }; } }
        if (e?.status === 402 || body?.error === 'licence_required' || body?.error === 'licence-required' || body?.error === 'premium-feature') {
            const f = body?.feature ? String(body.feature).replace(/_/g, ' ') : fallback.replace(/^could not /i, '').replace(/\s*[—-].*$/, '') || 'this feature';
            return `${f[0].toUpperCase() + f.slice(1)} needs a licence — start the free trial or activate a key at the top of this page.`;
        }
        if (e?.status === 403) return 'You do not have permission for this action.';
        return body?.message || (typeof body?.error === 'string' && body.error !== 'forbidden' ? body.error : '') || e?.message || fallback;
    }
}
