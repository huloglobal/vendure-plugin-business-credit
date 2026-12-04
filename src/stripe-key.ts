// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { ID, PaymentMethod, RequestContext, TransactionalConnection } from '@vendure/core';

/**
 * Stripe credentials live on the channel's Vendure Stripe PaymentMethod
 * (handler `stripe`, arg `apiKey`) — the hold handler has no args of its
 * own, so a channel with one Stripe account needs one secret in one
 * place. Mirrors the AVS lookup in the fraud-prevention plugin.
 */

function argValue(method: PaymentMethod, name: string): string | undefined {
    const v = method.handler?.args?.find(a => a.name === name)?.value;
    return v ? String(v) : undefined;
}

function inChannel(method: PaymentMethod, channelId: ID | undefined): boolean {
    if (channelId === undefined || channelId === null) return true;
    return (method.channels || []).some(ch => String(ch.id) === String(channelId));
}

/** Every PaymentMethod (any channel) whose handler is `code`. Uses the raw
 *  connection so crons can list without a channel ctx. */
export async function findMethodsByHandler(connection: TransactionalConnection, handlerCode: string): Promise<PaymentMethod[]> {
    const all = await connection.rawConnection.getRepository(PaymentMethod).find({ relations: ['channels'] });
    return all.filter(m => m.handler?.code === handlerCode);
}

/** Stripe secret key for the ctx channel, or undefined when the channel
 *  has no enabled Stripe method. A disabled method is still honoured as a
 *  last resort so an admin toggling the card method off does not orphan
 *  holds that still need capturing. */
export async function getStripeKeyForChannel(ctx: RequestContext, connection: TransactionalConnection): Promise<string | undefined> {
    const methods = (await findMethodsByHandler(connection, 'stripe')).filter(m => inChannel(m, ctx.channelId));
    const pick = methods.find(m => m.enabled && argValue(m, 'apiKey')) || methods.find(m => argValue(m, 'apiKey'));
    return pick ? argValue(pick, 'apiKey') : undefined;
}

/** Stripe secret key for an explicit channel id (cron / webhook paths). */
export async function getStripeKeyForChannelId(connection: TransactionalConnection, channelId: ID): Promise<string | undefined> {
    const methods = (await findMethodsByHandler(connection, 'stripe')).filter(m => inChannel(m, channelId));
    const pick = methods.find(m => m.enabled && argValue(m, 'apiKey')) || methods.find(m => argValue(m, 'apiKey'));
    return pick ? argValue(pick, 'apiKey') : undefined;
}
