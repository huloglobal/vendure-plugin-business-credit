// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AdministratorService, Ctx, Permission, RequestContext } from '@vendure/core';

import { BusinessCreditError } from '../accounts/types';
import { hasPremium } from '../runtime';
import { DunningCron } from './dunning.cron';
import { DunningService } from './dunning.service';
import { MailerService } from './mailer.service';
import { EMAIL_KINDS, isEmailKind } from './types';
import { isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { mayUseChannel, scopedChannel, unrestricted } from '../channel-scope';

/** Customer-level permissions: reads need ReadCustomer, actions need UpdateCustomer. */
function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCustomer] : [Permission.ReadCustomer];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/** The requested channel (else the active one); null when the administrator's roles do not cover it. */
function channelIdOf(raw: unknown, ctx: RequestContext, write = false): number | null {
    const scoped = scopedChannel(ctx as any, raw, write ? Permission.UpdateCustomer : Permission.ReadCustomer, false);
    return scoped.ok && scoped.channelId !== undefined ? scoped.channelId : null;
}

/**
 * Admin surface for the dunning module under the plugin's shared
 * `/business-credit` prefix:
 *
 *   GET  /business-credit/dunning/status                    → premium, SMTP summary, kinds, next/last run
 *   POST /business-credit/dunning/run       { now?, wait? } → start the daily pass: 202 { started } (poll status), or the report with wait: true
 *   GET  /business-credit/dunning/preview?kind=&channelId=  → rendered sample email
 *   POST /business-credit/dunning/test-email   { kind, to, channelId? }
 *   POST /business-credit/invoices/:id/remind               → one-click reminder for one invoice (free; 409 when it cannot be sent)
 */
@Controller('business-credit')
export class DunningController {
    constructor(
        private service: DunningService,
        private cron: DunningCron,
        private mailer: MailerService,
        private administratorService: AdministratorService,
    ) {}

    private async actor(ctx: RequestContext): Promise<string> {
        try {
            if (!ctx.activeUserId) return 'admin';
            const admin = await this.administratorService.findOneByUserId(ctx, ctx.activeUserId);
            const name = admin ? [admin.firstName, admin.lastName].filter(Boolean).join(' ').trim() : '';
            return name || admin?.emailAddress || 'admin';
        } catch {
            return 'admin';
        }
    }

    /** One-click payment reminder for one invoice (free; the automatic schedule is premium `dunning`). */
    @Post('invoices/:id/remind')
    async remind(@Ctx() ctx: RequestContext, @Res() res: Response, @Param('id') id: string) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const invoiceId = Number(id);
        if (!Number.isInteger(invoiceId) || invoiceId <= 0) return res.status(400).json({ error: 'bad_id' });
        try {
            if (!unrestricted(ctx as any, Permission.UpdateCustomer)) {
                const channelId = await this.service.channelOfInvoice(invoiceId);
                if (channelId !== null && !mayUseChannel(ctx as any, channelId, Permission.UpdateCustomer)) {
                    return res.status(404).json({ error: 'invoice_not_found', message: 'Invoice not found' });
                }
            }
            return res.status(200).json(await this.service.sendManualReminder(invoiceId, await this.actor(ctx)));
        } catch (e: any) {
            if (e instanceof BusinessCreditError) return res.status(e.status).json(e.toJSON());
            return res.status(500).json({ error: 'internal', message: e?.message || String(e) });
        }
    }

    @Get('dunning/status')
    async status(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        return res.status(200).json({
            premium: hasPremium(),
            smtp: this.mailer.describe(),
            kinds: EMAIL_KINDS,
            running: this.cron.isRunning(),
            runsOnThisProcess: this.cron.shouldRun(),
            nextRunAt: this.cron.nextRunAt(),
            lastRun: this.cron.lastRun(),
            lastReport: this.service.getLastReport(),
        });
    }

    /**
     * Starts the daily pass and answers `202 { started: true }` straight
     * away — a full pass on a large install can outlive a proxy's request
     * timeout, so the admin UI polls `dunning/status` until `running` is
     * false and reads `lastReport`. `wait: true` keeps the synchronous form
     * (scripts, tests): the report, or 409 when a run is already going.
     */
    @Post('dunning/run')
    async run(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { now?: string; wait?: boolean }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        // The pass covers every channel (and `now` can move the clock): channel-restricted administrators may not start it.
        if (!unrestricted(ctx as any, Permission.UpdateCustomer)) return res.status(403).json({ error: 'forbidden_channel' });
        let now = new Date();
        if (body?.now) {
            const d = new Date(body.now);
            if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'bad_now' });
            now = d;
        }
        if (body?.wait === true) {
            try {
                const report = await this.cron.runNow(now);
                if (!report) return res.status(409).json({ error: 'already_running' });
                return res.status(200).json(report);
            } catch (e: any) {
                return res.status(500).json({ error: 'run_failed', message: e?.message || String(e) });
            }
        }
        if (!this.cron.startNow(now)) return res.status(409).json({ error: 'already_running' });
        return res.status(202).json({ started: true, now: now.toISOString() });
    }

    @Get('dunning/preview')
    async preview(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('kind') kind?: string, @Query('channelId') channelId?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!isEmailKind(kind)) return res.status(400).json({ error: 'bad_kind', kinds: EMAIL_KINDS });
        const chId = channelIdOf(channelId, ctx);
        if (chId === null) return res.status(403).json({ error: 'forbidden_channel' });
        try {
            return res.status(200).json(await this.service.previewEmail(kind, chId));
        } catch (e: any) {
            return res.status(500).json({ error: 'preview_failed', message: e?.message || String(e) });
        }
    }

    @Post('dunning/test-email')
    async testEmail(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Body() body?: { kind?: string; to?: string; channelId?: number | string },
    ) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const kind = body?.kind;
        const to = String(body?.to || '').trim();
        if (!isEmailKind(kind)) return res.status(400).json({ error: 'bad_kind', kinds: EMAIL_KINDS });
        if (!to || !/@/.test(to)) return res.status(400).json({ error: 'bad_recipient' });
        const chId = channelIdOf(body?.channelId, ctx, true);
        if (chId === null) return res.status(403).json({ error: 'forbidden_channel' });
        const result = await this.service.sendTest(kind, to, chId);
        return res.status(result.ok ? 200 : 400).json(result);
    }
}
