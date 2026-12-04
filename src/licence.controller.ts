// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { Ctx, Permission, RequestContext } from '@vendure/core';
import { Response } from 'express';
import { describeLicence, evalInstanceId, performSelfUpdate, selfUpdateEnv, isAdminApiSession } from '@huloglobal/vendure-licence-sdk';
import { BusinessCreditPlugin, getOptions } from './plugin';
import { BusinessCreditService } from './business-credit.service';
import { BUY_URL, hasPremium, noteLocked, premiumFeatureLabels } from './runtime';

/** 402 for the premium engagement pieces (weekly report, setup checklist) on the free tier. */
function denyUnlessPremium(res: Response, feature: 'weekly_report' | 'setup_checklist'): boolean {
    if (hasPremium()) return false;
    noteLocked(feature);
    res.status(402).json({ error: 'licence_required', feature, buyUrl: BUY_URL, message: feature === 'weekly_report' ? 'The weekly e-mail report needs a licence' : 'The setup checklist needs a licence' });
    return true;
}

function denyUnlessAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateOrder] : [Permission.ReadOrder];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/** The page's own permissions (what the nav item and the feature controllers use): reads ReadCustomer, settings writes UpdateCustomer. */
function denyUnlessCustomerAdmin(ctx: RequestContext, res: Response, write: boolean): boolean {
    const needed = write ? [Permission.UpdateCustomer] : [Permission.ReadCustomer];
    if (!isAdminApiSession(ctx) || !ctx.userHasPermissions(needed)) {
        res.status(403).json({ error: 'forbidden' });
        return true;
    }
    return false;
}

/**
 * Plugin-level admin endpoints: version + update banner, effective
 * settings, and the licence lifecycle (activate / deactivate /
 * buy-from-admin / billing portal). Feature endpoints live in the
 * module controllers under the same `/business-credit` prefix.
 */
@Controller('business-credit')
export class BusinessCreditLicenceController {
    constructor(private service: BusinessCreditService) {}

    @Get('meta')
    async meta(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const updater = BusinessCreditPlugin.getUpdateChecker();
        const licence = BusinessCreditPlugin.getLicenceStatus();
        // 30-day usage figures for the banner ("So far: …") and the Overview tiles — never fatal.
        let stats30: Record<string, number> | null = null;
        try { stats30 = await this.service.evalStats(); } catch { stats30 = null; }
        return res.json({
            name: BusinessCreditPlugin.getPackageName(),
            version: BusinessCreditPlugin.getPackageVersion(),
            update: updater ? updater.getStatus() : null,
            selfUpdate: selfUpdateEnv(),
            licensed: !!licence?.valid,
            licence: describeLicence(licence),
            licenceMessage: licence?.valid ? '' : (licence?.message || 'No licence key configured'),
            tier: licence?.valid ? 'paid' : (BusinessCreditPlugin.getEvalState()?.active ? 'trial' : 'free'),
            eval: BusinessCreditPlugin.getEvalState(),
            notice: this.service.notice(),
            premiumFeatures: premiumFeatureLabels(5),
            recentStats: stats30 ? BusinessCreditService.headline(stats30 as any, 3) : [],
            stats30,
            buyUrl: BUY_URL,
        });
    }

    // ── Set-up checklist, dashboard widget, weekly report (0.4.0) ────────

    @Get('setup')
    async setup(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessCustomerAdmin(ctx, res, false)) return;
        if (denyUnlessPremium(res, 'setup_checklist')) return;
        try { return res.json(await this.service.setup()); }
        catch (e: any) { return res.status(500).json({ error: 'internal', message: String(e?.message || e) }); }
    }

    @Get('widget')
    async widget(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessCustomerAdmin(ctx, res, false)) return;
        try { return res.json(await this.service.widget()); }
        catch (e: any) { return res.status(500).json({ error: 'internal', message: String(e?.message || e) }); }
    }

    @Get('digest/settings')
    async digestSettings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessCustomerAdmin(ctx, res, false)) return;
        // Readable on the free tier (so the admin sees what a licence switches back on), marked locked.
        return res.json({ ...(await this.service.digestSettings()), premium: hasPremium(), locked: !hasPremium() });
    }

    @Post('digest/settings')
    async digestUpdate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessCustomerAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res, 'weekly_report')) return;
        const patch: { enabled?: boolean; recipient?: string | null } = {};
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
        if (body && 'recipient' in body) patch.recipient = body.recipient == null ? null : String(body.recipient);
        try { return res.json(await this.service.weeklyDigest().updateSettings(patch)); }
        catch (e: any) { return res.status(400).json({ error: 'bad-request', message: e?.message || 'Invalid settings' }); }
    }

    @Post('digest/send-test')
    async digestSendTest(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessCustomerAdmin(ctx, res, true)) return;
        if (denyUnlessPremium(res, 'weekly_report')) return;
        const to = String(body?.to || '').trim();
        if (to && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'bad-request', message: 'Enter a valid email address' });
        const r = await this.service.weeklyDigest().sendNow(to || null);
        return res.json({ sent: r.sent, to: r.to, reason: r.reason, subject: r.preview.subject });
    }

    /** This week's report as HTML (what the Monday email will look like). */
    @Get('digest/preview')
    async digestPreview(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessCustomerAdmin(ctx, res, false)) return;
        if (denyUnlessPremium(res, 'weekly_report')) return;
        const mail = await this.service.previewDigest();
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        return res.send(mail.html);
    }

    /** Effective options as the plugin sees them (secrets redacted). */
    @Get('settings')
    async settings(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const o = getOptions();
        return res.json({
            premium: BusinessCreditPlugin.hasPremiumAccess(),
            publicBaseUrl: o.publicBaseUrl,
            storefrontBaseUrl: o.storefrontBaseUrl || null,
            smtpConfigured: !!(o.smtp?.host || process.env.SMTP_SERVER),
            stripeWebhookSecretConfigured: !!(o.stripeWebhookSecret || '').trim(),
            stripeWebhookRoute: '/business-credit/stripe-webhook',
            crons: { enabled: o.crons?.enabled === true, dailyAt: o.crons?.dailyAt || '07:00' },
        });
    }

    /** One-click in-app update: registry-verified install of THIS plugin
     *  via the host's package manager + supervisor restart. */
    @Post('update/run')
    async updateRun(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const updater = BusinessCreditPlugin.getUpdateChecker();
        const target = String(body?.version || updater?.getStatus()?.latest || '').trim();
        if (!target) return res.status(400).json({ ok: false, message: 'No target version known yet — the registry check runs daily; try again shortly.' });
        const result = await performSelfUpdate({ packageName: BusinessCreditPlugin.getPackageName(), targetVersion: target });
        return res.status(result.ok ? 200 : 400).json(result);
    }

    @Post('licence/activate')
    async licenceActivate(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const key = String(body?.key || '').trim();
        if (!key) return res.status(400).json({ licensed: false, message: 'Paste your licence key first.' });
        const status = BusinessCreditPlugin.activateRuntimeLicence(key);
        if (!status.valid) return res.status(400).json({ licensed: false, message: status.message || 'Invalid licence key.' });
        await this.service.saveStoredLicenceKey(key);
        return res.json({ licensed: true, message: status.message });
    }

    @Post('licence/deactivate')
    async licenceDeactivate(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        await this.service.clearStoredLicenceKey();
        BusinessCreditPlugin.deactivateRuntimeLicence();
        return res.json({ licensed: false });
    }

    @Post('licence/purchase-link')
    async licencePurchaseLink(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const plan = (['monthly', 'annual', 'lifetime'].includes(String(body?.plan)) ? String(body.plan) : 'annual') as 'monthly' | 'annual' | 'lifetime';
        try {
            const r = await this.purchaseClaimClient().createPurchaseLink(plan, String(body?.email || '').trim() || undefined);
            return res.json({ url: r.url, state: 'pending' });
        } catch (e: any) {
            return res.status(500).json({ message: e?.message || 'Could not start the purchase — try again shortly.' });
        }
    }

    @Get('licence/claim-status')
    async licenceClaimStatus(@Ctx() ctx: RequestContext, @Res() res: Response, @Query('check') check?: string) {
        if (denyUnlessAdmin(ctx, res, false)) return;
        const client = this.purchaseClaimClient();
        const st = check ? await client.checkNow() : await client.status();
        return res.json({ ...st, licensed: BusinessCreditPlugin.isLicensed() });
    }

    @Post('licence/portal-link')
    async licencePortalLink(@Ctx() ctx: RequestContext, @Res() res: Response) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        let storedKey: string | null = null;
        try { storedKey = await this.service.loadStoredLicenceKey(); } catch { storedKey = null; }
        const url = await this.purchaseClaimClient().billingPortalUrl(storedKey);
        if (!url) return res.status(404).json({ message: 'No billing portal is available for this licence (lifetime and master licences have nothing to manage; for a key set via the environment, reply to your receipt email for a portal link).' });
        return res.json({ url });
    }

    @Post('eval/remind-me')
    async evalRemindMe(@Ctx() ctx: RequestContext, @Res() res: Response, @Body() body: any) {
        if (denyUnlessAdmin(ctx, res, true)) return;
        const email = String(body?.email || '').trim();
        const instanceId = BusinessCreditPlugin.getEvalInstanceId();
        if (!email || !instanceId) return res.status(400).json({ error: 'bad-request' });
        try {
            const base = (process.env.HULO_LICENCE_EVAL_URL || 'https://elite.charity/licence/eval/register').replace(/\/register$/, '');
            const resp = await fetch(`${base}/lead`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ plugin: BusinessCreditPlugin.getPackageName(), instanceId, email }),
                signal: AbortSignal.timeout(10_000),
            });
            if (!resp.ok) return res.status(502).json({ error: 'upstream', status: resp.status });
            // Remembered as the weekly report's last-resort recipient.
            await this.service.prefs.set('eval.leadEmail', email.toLowerCase());
            return res.json({ ok: true });
        } catch {
            return res.status(502).json({ error: 'unreachable' });
        }
    }

    private purchaseClaimClient() {
        return this.service.initPurchaseClaim({
            packageName: BusinessCreditPlugin.getPackageName(),
            instanceId: () => evalInstanceId(),
            onLicence: async (key: string) => {
                const status = BusinessCreditPlugin.activateRuntimeLicence(key);
                if (!status.valid) return false;
                await this.service.saveStoredLicenceKey(key);
                return true;
            },
        });
    }

    async onApplicationBootstrap() {
        await this.purchaseClaimClient().resume().catch(() => undefined);
    }
}
