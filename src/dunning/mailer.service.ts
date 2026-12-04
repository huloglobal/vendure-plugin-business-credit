// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Logger } from '@vendure/core';
import * as nodemailer from 'nodemailer';

import { getPluginOptions, SmtpOptions } from '../runtime';
import { SendMailInput, SendMailResult } from './types';

const loggerCtx = 'BusinessCredit';

/** Test hook: replaces SMTP delivery (e2e asserts on what would be sent). */
export type MailSender = (message: {
    from: string;
    to: string;
    cc?: string;
    replyTo?: string;
    subject: string;
    text: string;
    html?: string;
}) => Promise<void>;

/**
 * Thin nodemailer wrapper. SMTP comes from the plugin option `smtp`, else
 * the `SMTP_SERVER / SMTP_PORT / SMTP_USER / SMTP_PASSWORD / SMTP_FROM`
 * env vars (same fallback as the quotations plugin). `send` never throws:
 * a missing configuration or a transport error comes back as `{ok:false,
 * reason}` so a failed email can never break a settlement or a cron run.
 * Passwords are never returned or logged.
 *
 * @docsCategory Services
 * @category Services
 */
@Injectable()
export class MailerService implements OnModuleDestroy {
    private sender: MailSender | null = null;
    /** One pooled SMTP transport per settings tuple (a statement day used to open a TLS+AUTH session per email). */
    private transport: { key: string; t: nodemailer.Transporter } | null = null;

    onModuleDestroy() {
        try { this.transport?.t.close(); } catch { /* already closed */ }
        this.transport = null;
    }

    private transportFor(smtp: SmtpOptions): nodemailer.Transporter {
        const key = [smtp.host, smtp.port, smtp.user || '', smtp.pass || ''].join('|');
        if (this.transport?.key === key) return this.transport.t;
        try { this.transport?.t.close(); } catch { /* ignore */ }
        const t = nodemailer.createTransport({
            host: smtp.host,
            port: smtp.port,
            secure: smtp.port === 465,
            auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
            pool: true,
            maxConnections: 3,
            maxMessages: 100,
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 30_000,
        } as any);
        this.transport = { key, t };
        return t;
    }

    /** Plugin option → env fallback. Null when neither is configured. */
    smtpSettings(): SmtpOptions | null {
        const opt = getPluginOptions().smtp;
        if (opt && opt.host) {
            return {
                host: opt.host,
                port: Number(opt.port || 587),
                user: opt.user || '',
                pass: opt.pass || '',
                from: opt.from || opt.user || '',
            };
        }
        if (process.env.SMTP_SERVER && process.env.SMTP_USER) {
            return {
                host: process.env.SMTP_SERVER,
                port: Number(process.env.SMTP_PORT || 587),
                user: process.env.SMTP_USER,
                pass: process.env.SMTP_PASSWORD || '',
                from: process.env.SMTP_FROM || process.env.SMTP_USER,
            };
        }
        return null;
    }

    /** True when emails can go out (SMTP configured or a test sender installed). */
    isConfigured(): boolean {
        return !!this.sender || !!this.smtpSettings();
    }

    /** Safe-to-expose summary for the admin UI (no password). */
    describe(): { configured: boolean; host: string | null; from: string | null; source: 'options' | 'env' | 'stub' | null } {
        if (this.sender) return { configured: true, host: null, from: null, source: 'stub' };
        const smtp = this.smtpSettings();
        if (!smtp) return { configured: false, host: null, from: null, source: null };
        return { configured: true, host: smtp.host, from: smtp.from, source: getPluginOptions().smtp?.host ? 'options' : 'env' };
    }

    /** Install (or clear, with null) a replacement sender — used by the e2e suite. */
    setSender(sender: MailSender | null): void {
        this.sender = sender;
    }

    async send(input: SendMailInput): Promise<SendMailResult> {
        const to = String(input.to || '').trim();
        if (!to || !/@/.test(to)) return { ok: false, reason: 'no_recipient' };
        const subject = String(input.subject || '').trim();
        if (!subject) return { ok: false, reason: 'no_subject' };
        try {
            if (this.sender) {
                await this.sender({
                    from: this.fromHeader(this.smtpSettings()?.from || 'noreply@localhost', input.fromName),
                    to,
                    cc: input.cc || undefined,
                    replyTo: input.replyTo || undefined,
                    subject,
                    text: input.text,
                    html: input.html,
                });
                return { ok: true };
            }
            const smtp = this.smtpSettings();
            if (!smtp) return { ok: false, reason: 'smtp_not_configured' };
            const transporter = this.transportFor(smtp);
            await transporter.sendMail({
                from: this.fromHeader(smtp.from, input.fromName),
                to,
                cc: input.cc || undefined,
                replyTo: input.replyTo || undefined,
                subject,
                text: input.text,
                html: input.html,
            });
            return { ok: true };
        } catch (e: any) {
            // A broken pooled connection is dropped so the next email reconnects.
            try { this.transport?.t.close(); } catch { /* ignore */ }
            this.transport = null;
            const reason = String(e?.message || e || 'send_failed');
            Logger.warn(`email to ${to} ("${subject}") failed: ${reason}`, loggerCtx);
            return { ok: false, reason };
        }
    }

    private fromHeader(address: string, name?: string | null): string {
        const n = (name || '').replace(/"/g, "'").trim();
        return n ? `"${n}" <${address}>` : address;
    }
}
