/** Integer-minor-unit money helpers shared by every module. */

export function formatMinor(amountMinor: number | null | undefined, currency: string = 'GBP', locale = 'en-GB'): string {
    const n = Number(amountMinor || 0) / 100;
    try {
        return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(n);
    } catch {
        return `${currency} ${n.toFixed(2)}`;
    }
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
