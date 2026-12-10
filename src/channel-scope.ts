// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * Channel scoping for the admin REST routes.
 *
 * Vendure grants permissions per channel: an administrator whose roles cover
 * only channel B passes `ctx.userHasPermissions([ReadCustomer])` while the
 * active channel is B. Before this check the admin routes took `channelId`
 * from the query/body (or `all`) and loaded accounts, invoices, settlements,
 * applications, invitations and plans by id alone, so such an administrator
 * could read and change every channel's credit accounts.
 *
 * Rule (as in Vendure itself and the other HULO plugins): a user who holds
 * the permission, or SuperAdmin, on the default channel may use every
 * channel. Anyone else may use only the channels their roles grant the
 * permission on. Decorator-free so unit tests can import it.
 */

const DEFAULT_CHANNEL_CODE = '__default_channel__';
const SUPER_ADMIN = 'SuperAdmin';

interface ChannelPermissionsLike {
    id: string | number;
    code?: string;
    permissions?: string[];
}

export interface ScopeCtxLike {
    channelId?: string | number | null;
    session?: { user?: { channelPermissions?: ChannelPermissionsLike[] } | null } | null;
}

/** Numeric id of a Vendure ID (also accepts the `T_<n>` ids of the e2e strategy). */
function toId(raw: unknown): number | null {
    const n = Number(String(raw ?? '').replace(/^T_/, ''));
    return Number.isInteger(n) && n > 0 ? n : null;
}

/** `null` = every channel; otherwise the channel ids the user holds `perm` on. */
export function permittedChannels(ctx: ScopeCtxLike, perm: string): number[] | null {
    const entries = ctx?.session?.user?.channelPermissions || [];
    const grants = (e: ChannelPermissionsLike) =>
        (e.permissions || []).includes(perm) || (e.permissions || []).includes(SUPER_ADMIN);
    if (entries.some(e => e.code === DEFAULT_CHANNEL_CODE && grants(e))) return null;
    const ids: number[] = [];
    for (const e of entries) {
        const id = toId(e.id);
        if (id != null && grants(e) && !ids.includes(id)) ids.push(id);
    }
    return ids;
}

/** True when the user holds `perm` (or SuperAdmin) on the default channel, i.e. on every channel. */
export function unrestricted(ctx: ScopeCtxLike, perm: string): boolean {
    return permittedChannels(ctx, perm) === null;
}

/** Whether the user may act on records of `channelId` with `perm`. */
export function mayUseChannel(ctx: ScopeCtxLike, channelId: unknown, perm: string): boolean {
    const allowed = permittedChannels(ctx, perm);
    if (allowed === null) return true;
    const id = toId(channelId);
    return id != null && allowed.includes(id);
}

export type ScopedChannel = { ok: true; channelId: number | undefined } | { ok: false };

/**
 * The channel an admin route should use from a `channelId` query/body value:
 *   - `all` (when `allowAll`): every channel for an unrestricted user, the
 *     active channel for a channel-restricted one;
 *   - a number: that channel, if the user holds `perm` on it, else refused;
 *   - nothing: the active channel (the caller already holds `perm` there).
 */
export function scopedChannel(ctx: ScopeCtxLike, raw: unknown, perm: string, allowAll = true): ScopedChannel {
    const allowed = permittedChannels(ctx, perm);
    const active = toId(ctx?.channelId);
    if (raw === 'all' && allowAll) {
        if (allowed === null) return { ok: true, channelId: undefined };
        return active != null && allowed.includes(active) ? { ok: true, channelId: active } : { ok: false };
    }
    const requested = raw === undefined || raw === null || raw === '' ? null : toId(raw);
    const target = requested ?? active;
    if (target == null) return { ok: false };
    if (allowed !== null && !allowed.includes(target)) return { ok: false };
    return { ok: true, channelId: target };
}
