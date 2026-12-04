// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { VendureEvent } from '@vendure/core';
import { DbAdapter } from '@huloglobal/vendure-licence-sdk';

import { T } from '../schema';

/**
 * Published on Vendure's `EventBus` for every state change another module
 * (or the host) may want to react to. The dunning module subscribes in its
 * `onModuleInit` and sends the matching transactional email — modules A/B
 * never import module C, so there is no import cycle.
 *
 * ```ts
 * eventBus.ofType(BusinessCreditEvent).subscribe(e => {
 *     if (e.type === 'invoice.issued') ...
 * });
 * ```
 *
 * `payload` carries everything an email needs (customer email/name,
 * invoice number, amounts, due date, …) so subscribers rarely have to
 * query again. Types published here (all also written to
 * `business_credit_event`):
 *   application.received · application.approved · application.rejected ·
 *   invoice.issued · account.suspended · account.reactivated ·
 *   account.limit_changed
 *
 * 0.3.0 additions (payloads documented on the publishing method):
 *   account.created      — every new account (manual, approval, invitation)
 *   invitation.created   — new or re-sent invitation; payload has `token` + `acceptUrl` (e-mail to the invitee)
 *   invitation.accepted  — the invitee has an account now (e-mail to `notifyEmail`)
 *   member.added / member.removed — multi-user account membership (e-mail the member)
 *   member.invited       — the account holder asked a colleague to join (pending until they accept; e-mail the invitee)
 *   member.declined      — the colleague declined (audit only)
 *   account.reviewed     — an admin completed a credit review
 *   account.review_due   — published by the dunning cron (module P) when `reviewAt` has passed
 *
 * @docsCategory Events
 * @category Events
 */
export class BusinessCreditEvent extends VendureEvent {
    constructor(
        public type: string,
        public channelId: number,
        public accountId: number | null,
        public payload: Record<string, unknown>,
        /** Who triggered it ('admin name', 'customer', 'system'). */
        public actorName: string | null = null,
    ) {
        super();
    }
}

/** Event types that are also published on the EventBus (the rest are audit-only). */
export const PUBLISHED_EVENT_TYPES = new Set<string>([
    'application.received',
    'application.approved',
    'application.rejected',
    'invoice.issued',
    'account.suspended',
    'account.reactivated',
    'account.limit_changed',
    // 0.3.0
    'account.created',
    'invitation.created',
    'invitation.accepted',
    'member.added',
    'member.removed',
    'member.invited',
    'account.reviewed',
    'account.review_due',
]);

/**
 * Single writer for the audit table so every module stores the same shape.
 * `AccountsService.logEvent` wraps this; `ConfigService` uses it directly
 * (it cannot depend on AccountsService without a DI cycle).
 */
export async function writeEventRow(
    db: DbAdapter,
    channelId: number,
    accountId: number | null,
    type: string,
    payload: Record<string, unknown> | null,
    actorName: string | null,
): Promise<number> {
    const res = await db.query(
        `INSERT INTO ${T.event} (channelId, accountId, type, payload, actorName, createdAt)
         VALUES (?, ?, ?, ?, ?, NOW(3))`,
        [Number(channelId), accountId == null ? null : Number(accountId), String(type).slice(0, 64),
         payload ? JSON.stringify(payload) : null, actorName ? String(actorName).slice(0, 191) : null],
        { needInsertId: true },
    );
    return Number(res?.insertId || 0);
}

export interface EventRowInput {
    accountId: number | null;
    type: string;
    payload: Record<string, unknown> | null;
    actorName: string | null;
}

/**
 * Several audit rows in one multi-row INSERT (chunks of 200). Used by the
 * daily run, which can mark hundreds of invoices overdue at once.
 */
export async function writeEventRows(db: DbAdapter, channelId: number, rows: EventRowInput[]): Promise<number> {
    let written = 0;
    for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        const params: any[] = [];
        for (const r of chunk) {
            params.push(
                Number(channelId), r.accountId == null ? null : Number(r.accountId), String(r.type).slice(0, 64),
                r.payload ? JSON.stringify(r.payload) : null, r.actorName ? String(r.actorName).slice(0, 191) : null,
            );
        }
        await db.query(
            `INSERT INTO ${T.event} (channelId, accountId, type, payload, actorName, createdAt)
             VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, NOW(3))').join(', ')}`,
            params,
        );
        written += chunk.length;
    }
    return written;
}
