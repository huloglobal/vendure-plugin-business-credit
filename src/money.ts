// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/** Integer-minor-unit money helpers shared by every module. */

const FORMATTERS = new Map<string, { fmt: Intl.NumberFormat; divisor: number }>();

/** A cached `Intl.NumberFormat` per locale|currency (a statement renders hundreds of amounts). */
function formatterFor(locale: string, currency: string): { fmt: Intl.NumberFormat; divisor: number } | null {
    const key = `${locale}|${currency}`;
    const hit = FORMATTERS.get(key);
    if (hit) return hit;
    try {
        const fmt = new Intl.NumberFormat(locale, { style: 'currency', currency });
        const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
        const entry = { fmt, divisor: 10 ** digits };
        if (FORMATTERS.size > 200) FORMATTERS.clear();
        FORMATTERS.set(key, entry);
        return entry;
    } catch {
        return null;
    }
}

/** Minor units → a localised amount, honouring zero- and three-decimal currencies (JPY, KWD). */
export function formatMinor(amountMinor: number | null | undefined, currency: string = 'GBP', locale = 'en-GB'): string {
    const minor = Number(amountMinor || 0);
    const f = formatterFor(locale, String(currency || 'GBP').toUpperCase());
    if (!f) return `${currency} ${(minor / 100).toFixed(2)}`;
    return f.fmt.format(minor / f.divisor);
}

export function toMinor(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n);
}

export function clampNonNegative(n: number): number {
    return n < 0 ? 0 : n;
}

export function daysBetween(a: Date, b: Date): number {
    return Math.floor((b.getTime() - a.getTime()) / 86_400_000);
}

export function addDays(d: Date, days: number): Date {
    return new Date(d.getTime() + days * 86_400_000);
}

export function isoDate(d: Date): string {
    return d.toISOString().slice(0, 10);
}
