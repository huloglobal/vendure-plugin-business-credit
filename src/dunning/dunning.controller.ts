import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Ctx, Permission, RequestContext } from '@vendure/core';

import { hasPremium } from '../runtime';
import { DunningCron } from './dunning.cron';
import { DunningService } from './dunning.service';
import { MailerService } from './mailer.service';
import { EMAIL_KINDS, isEmailKind } from './types';

/** Customer-level permissions: reads need ReadCustomer, actions need UpdateCustomer. */
function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCustomer] : [Permission.ReadCustomer];
    if (!ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

function channelIdOf(raw: unknown, ctx: RequestContext): number {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : Number(ctx.channelId);
}

/**
 * Admin surface for the dunning module under the plugin's shared
 * `/business-credit` prefix:
 *
 *   GET  /business-credit/dunning/status                    → premium, SMTP summary, kinds, next/last run
 *   POST /business-credit/dunning/run          { now? }     → run the daily pass now, returns the report
 *   GET  /business-credit/dunning/preview?kind=&channelId=  → rendered sample email
 *   POST /business-credit/dunning/test-email   { kind, to, channelId? }
 */
@Controller('business-credit')
export class DunningController {
    constructor(
        private service: DunningService,
        private cron: DunningCron,
        private mailer: MailerService,
    ) {}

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
            lastReport: this.service.getLastReport(),
        });
    }

    @Post('dunning/run')
    async run(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body?: { now?: string }) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let now = new Date();
        if (body?.now) {
            const d = new Date(body.now);
            if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'bad_now' });
            now = d;
        }
        try {
            const report = await this.cron.runNow(now);
            if (!report) return res.status(409).json({ error: 'already_running' });
            return res.status(200).json(report);
        } catch (e: any) {
            return res.status(500).json({ error: 'run_failed', message: e?.message || String(e) });
        }
    }

    @Get('dunning/preview')
    async preview(
        @Ctx() ctx: RequestContext, @Res() res: Response,
        @Query('kind') kind?: string, @Query('channelId') channelId?: string,
    ) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        if (!isEmailKind(kind)) return res.status(400).json({ error: 'bad_kind', kinds: EMAIL_KINDS });
        try {
            return res.status(200).json(await this.service.previewEmail(kind, channelIdOf(channelId, ctx)));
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
        const result = await this.service.sendTest(kind, to, channelIdOf(body?.channelId, ctx));
        return res.status(result.ok ? 200 : 400).json(result);
    }
}
