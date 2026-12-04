// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
/**
 * PostgreSQL corpus test — every SQL template literal in `src/**` is run,
 * through the licence-sdk dialect adapter, against a real PostgreSQL.
 *
 * Skipped unless `HULO_PG_URL` is set, e.g.
 *   HULO_PG_URL=postgres://hulo_pg:hulo_pg_local@localhost:5432/hulo_bc_pg npx vitest run src/pg-corpus.test.ts
 *
 * The database is scratch: the plugin's own tables are dropped and recreated
 * through `ensureBusinessCreditSchema` (so the DDL itself is exercised), and
 * quoted-camelCase stand-ins for the Vendure tables the plugin reads
 * (`customer`, `"order"`, `order_channels_channel`, `customer_channels_channel`,
 * `channel`) are created the way TypeORM creates them on Postgres — which is
 * exactly what catches an unquoted `c.firstName`.
 *
 * Statements are extracted from the source text: template literals whose
 * first word is a SQL verb. `${T.x}` and a few known fragments are
 * substituted; a statement with an expression this file cannot resolve is
 * listed as "unresolved" (that is a review prompt, not a failure). Every
 * `?` gets a stand-in parameter typed from the column it compares with, so
 * the statements really execute; a parameter-type slip in this heuristic is
 * reported as a warning, a translation or identifier error fails the test.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDbAdapter } from '@huloglobal/vendure-licence-sdk';

import { ensureBusinessCreditSchema, resetSchemaFlag, T } from './schema';

const PG_URL = process.env.HULO_PG_URL;
const run = PG_URL ? describe : describe.skip;

const SRC = path.resolve(__dirname);
const SQL_VERB = /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|WITH)\b/i;

interface Corpus { file: string; line: number; sql: string; conflictColumns?: string[] }
interface Unresolved { file: string; line: number; expr: string }

/** Stand-ins for the Vendure tables the plugin queries, quoted the way TypeORM creates them on Postgres. */
const VENDURE_DDL = [
    `CREATE TABLE customer (id BIGSERIAL PRIMARY KEY, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        "deletedAt" TIMESTAMP NULL, title VARCHAR(255) NULL, "firstName" VARCHAR(255) NOT NULL, "lastName" VARCHAR(255) NOT NULL,
        "phoneNumber" VARCHAR(255) NULL, "emailAddress" VARCHAR(255) NOT NULL, "userId" INT NULL)`,
    `CREATE TABLE "order" (id BIGSERIAL PRIMARY KEY, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        type VARCHAR(255) NOT NULL DEFAULT 'Regular', code VARCHAR(255) NOT NULL, state VARCHAR(255) NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
        "orderPlacedAt" TIMESTAMP NULL, "couponCodes" TEXT NOT NULL DEFAULT '', "shippingAddress" TEXT NULL, "billingAddress" TEXT NULL,
        "currencyCode" VARCHAR(255) NOT NULL, "subTotal" INT NOT NULL, "subTotalWithTax" INT NOT NULL, shipping INT NOT NULL DEFAULT 0,
        "shippingWithTax" INT NOT NULL DEFAULT 0, "customerId" INT NULL, "taxZoneId" INT NULL, "aggregateOrderId" INT NULL)`,
    `CREATE TABLE order_channels_channel ("orderId" INT NOT NULL, "channelId" INT NOT NULL, PRIMARY KEY ("orderId", "channelId"))`,
    `CREATE TABLE customer_channels_channel ("customerId" INT NOT NULL, "channelId" INT NOT NULL, PRIMARY KEY ("customerId", "channelId"))`,
    `CREATE TABLE channel (id BIGSERIAL PRIMARY KEY, "createdAt" TIMESTAMP NOT NULL DEFAULT NOW(), "updatedAt" TIMESTAMP NOT NULL DEFAULT NOW(),
        code VARCHAR(255) NOT NULL, token VARCHAR(255) NOT NULL, description VARCHAR(255) NULL, "defaultLanguageCode" VARCHAR(255) NOT NULL DEFAULT 'en',
        "availableLanguageCodes" TEXT NULL, "defaultCurrencyCode" VARCHAR(255) NOT NULL DEFAULT 'GBP', "availableCurrencyCodes" TEXT NULL,
        "trackInventory" BOOLEAN NOT NULL DEFAULT TRUE, "outOfStockThreshold" INT NOT NULL DEFAULT 0, "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT FALSE,
        "sellerId" INT NULL, "defaultTaxZoneId" INT NULL, "defaultShippingZoneId" INT NULL)`,
];

/** Everything the plugin's `${…}` interpolations can be replaced with for a representative statement. */
const FRAGMENTS: Array<[RegExp, string]> = [
    [/^T\.(\w+)$/, ''], // handled explicitly
    [/^UNPAID$/, `('open','part_paid','overdue')`],
    [/^ACCOUNT_SELECT$/, 'a.*, c."firstName", c."lastName", c."emailAddress"'],
    [/^MEMBER_SELECT$/, 'm.*, c."firstName", c."lastName", c."emailAddress"'],
    [/^MEMBER_FROM$/, `${T.member} m LEFT JOIN customer c ON c.id = m.customerId`],
    [/^this\.planSelect\(\)$/, `SELECT p.* FROM ${T.plan} p`],
    [/^\w*\.map\(\(\) => '\?'\)\.join\(',\s?'\)$/, '?'],
    [/^placeholders\([\w.]+\)$/, '?'],
    [/^states$/, '?'],
    [/^marks$/, '?'],
    [/^(sets|assignments|updates|fields)\.join\(',\s?'\)$/, 'updatedAt = NOW(3)'],
    [/^\w*[Ww]here\w*\.join\(' AND '\)$/, '1=1'],
    [/^\w+\.join\(',\s?'\)$/, '?'],
    [/^(safe|limit|offset|pageSize|page)$/, '10'],
    [/^Math\.max\(1, Math\.trunc\(limit\)\)$/, '10'],
    [/^(where|whereSql|w)$/, ''], // these carry their own WHERE keyword; a bare one is patched below
    [/^(chWhere|topWhere\(\)|invoiceWhere\(\))$/, ''],
    [/^(extra|byId|orderBy|sort|joins)$/, ''],
    [/^this\.dueWithGraceSql\('i\.dueAt', 'a\.graceDays'\)$/, '(i.dueAt + make_interval(days => a.graceDays))'],
    [/^this\.daysPastDueSql\('i\.dueAt'\)$/, 'FLOOR(EXTRACT(EPOCH FROM (CAST(? AS TIMESTAMP) - i.dueAt)) / 86400)'],
    [/^(overdue|dueIn7|days|topOverdue)\(\)$/, ''], // per-file fragments below
    [/^bal$/, '(i.amountMinor + i.lateFeeMinor - i.paidMinor)'],
    [/^invoiceFrom$/, `FROM ${T.invoice} i JOIN ${T.account} a ON a.id = i.accountId`],
    [/^expiredEarn$/, `SUM(CASE WHEN t.points > 0 AND t.expiresAt IS NOT NULL AND t.expiresAt <= ? THEN t.points ELSE 0 END)`],
    [/^consumed$/, `SUM(CASE WHEN t.points < 0 THEN -t.points ELSE 0 END)`],
    [/^releasedRedeem$/, `SUM(CASE WHEN t.points < 0 AND t.kind = 'redeem' AND t.status = 'released' THEN -t.points ELSE 0 END)`],
    [/^(table|tbl)$/, T.invoice],
    [/^column$/, 'accountId'],
    [/^index$/, 'idx_pg_corpus_probe'],
    [/^columns$/, '(accountId)'],
    [/^unique \? 'UNIQUE ' : ''$/, ''],
    [/^scope$/, 'table_catalog = current_database() AND table_schema = current_schema()'],
    [/^ddl$/, 'INT NULL'],
    [/^chunk\.map\(\(\) => '\(\?, \?, \?, \?, \?, NOW\(3\)\)'\)\.join\(', '\)$/, '(?, ?, ?, ?, ?, NOW(3))'],
];

/** Fragments keyed by expression, or by `file|expression` when the same name means different things in different files. */
const NAMED: Record<string, string> = {
    'ph': '?',
    'ACCOUNT_FROM': `${T.account} a LEFT JOIN customer c ON c.id = a.customerId`,
    'accounts/accounts.service.ts|paidAtSql': ', paidAt = NOW(3)',
    'settlements/settlements.service.ts|limitSql': 'LIMIT 10',
    'settlements/settlements.service.ts|p.pageSize': '10',
    'settlements/settlements.service.ts|p.offset': '10',
    'settlements/settlements.service.ts|guard': ' AND (lastFeeAppliedAt IS NULL OR lastFeeAppliedAt < ?)',
    'settlements/settlements.service.ts|from': `FROM ${T.invoice} i LEFT JOIN ${T.account} a ON a.id = i.accountId LEFT JOIN customer c ON c.id = i.customerId WHERE 1=1`,
    'loyalty/loyalty.service.ts|from': `FROM ${T.loyaltyAccount} a LEFT JOIN customer c ON c.id = a.customerId WHERE 1=1`,
    'overdue()': `(i.status = 'overdue' OR (i.dueAt + make_interval(days => a.graceDays)) < ?)`,
    'topOverdue()': `(i.status = 'overdue' OR (i.dueAt + make_interval(days => a.graceDays)) < ?)`,
    'dueIn7()': `(NOT (i.status = 'overdue' OR (i.dueAt + make_interval(days => a.graceDays)) < ?) AND i.dueAt >= ? AND i.dueAt <= ?)`,
    'days()': `FLOOR(EXTRACT(EPOCH FROM (CAST(? AS TIMESTAMP) - i.dueAt)) / 86400)`,
};

function listFiles(dir: string): string[] {
    const out: string[] = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) out.push(...listFiles(p));
        else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
    }
    return out;
}

/** Template literals in a source file (start offset + raw body), tolerant of nested `${…}` braces. */
function templateLiterals(src: string): Array<{ start: number; body: string; after: string }> {
    const out: Array<{ start: number; body: string; after: string }> = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
        if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i); if (i < 0) break; i += 2; continue; }
        if (ch === "'" || ch === '"') {
            let j = i + 1;
            while (j < src.length && src[j] !== ch && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
            i = j + 1; continue;
        }
        if (ch === '`') {
            const start = i;
            let j = i + 1;
            let depth = 0;
            while (j < src.length) {
                if (src[j] === '\\') { j += 2; continue; }
                if (depth === 0 && src[j] === '`') break;
                if (src[j] === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
                if (depth > 0 && src[j] === '}') { depth--; j++; continue; }
                if (depth > 0 && src[j] === '`') { // nested template literal inside an expression — skip it whole
                    const inner = templateLiterals(src.slice(j));
                    if (inner.length) { j += inner[0].body.length + 2; continue; }
                }
                j++;
            }
            out.push({ start, body: src.slice(i + 1, j).replace(/\\`/g, '`'), after: src.slice(j + 1, j + 400) });
            i = j + 1; continue;
        }
        i++;
    }
    return out;
}

/** `${…}` spans of a template body, brace- and quote-aware (a ternary with a nested template inside is one span). */
function interpolations(body: string): Array<{ start: number; end: number; expr: string }> {
    const out: Array<{ start: number; end: number; expr: string }> = [];
    let i = 0;
    while (i < body.length) {
        if (body[i] === '$' && body[i + 1] === '{') {
            let j = i + 2; let depth = 1; let quote: string | null = null;
            while (j < body.length && depth > 0) {
                const c = body[j];
                if (quote) { if (c === '\\') j++; else if (c === quote) quote = null; }
                else if (c === "'" || c === '"' || c === '`') quote = c;
                else if (c === '{') depth++;
                else if (c === '}') depth--;
                j++;
            }
            out.push({ start: i, end: j, expr: body.slice(i + 2, j - 1).trim() });
            i = j;
        } else i++;
    }
    return out;
}

/** Replace every `${expr}` with a representative fragment; returns the expression when one is unknown. */
function resolve(body: string, file: string): { sql: string } | { unresolved: string } {
    let unresolved: string | null = null;
    let sql = body;
    const sub = (expr: string): string => {
        const t = /^T\.(\w+)$/.exec(expr);
        if (t) return (T as any)[t[1]] ?? expr;
        if (NAMED[`${file}|${expr}`] !== undefined) return NAMED[`${file}|${expr}`];
        if (NAMED[expr] !== undefined) return NAMED[expr];
        // `cond ? 'a' : ''` → the truthy branch; `cond ? 'a' : 'b'` → a
        const tern = /^[^?]+\?\s*('(?:[^']|\\')*'|`[^`]*`)\s*:\s*('(?:[^']|\\')*'|`[^`]*`|"")\s*$/.exec(expr);
        if (tern) return tern[1].slice(1, -1);
        for (const [re, frag] of FRAGMENTS) if (re.test(expr)) return frag;
        unresolved = unresolved ?? expr;
        return '';
    };
    for (let pass = 0; pass < 4 && !unresolved; pass++) {
        const spans = interpolations(sql);
        if (!spans.length) break;
        let out = ''; let last = 0;
        for (const sp of spans) { out += sql.slice(last, sp.start) + sub(sp.expr); last = sp.end; }
        sql = out + sql.slice(last);
    }
    if (!unresolved && /\$\{/.test(sql)) unresolved = sql.slice(sql.indexOf('${'), sql.indexOf('${') + 60);
    // A where-fragment that stood in as '' can leave a bare WHERE keyword.
    sql = sql.replace(/\bWHERE\s*(?=(ORDER\b|LIMIT\b|GROUP\b|HAVING\b|\)|$))/gi, 'WHERE 1=1 ');
    return unresolved ? { unresolved } : { sql };
}

/** A parameter value typed from the identifier the `?` compares with (or the INSERT column at that position). */
function paramFor(name: string | null, position: number): any {
    const n = (name || '').replace(/^.*\./, '');
    if (/(At|Date)$/.test(n) || /^(from|to|since|cutoff|now|before|after)$/i.test(n)) return '2026-09-28 10:00:00.000';
    if (/(Id|Minor|Points|Days|Count|Sequence|Months|Percent|Orders|Limit|Threshold)$/i.test(n) || /^(id|n|page|limit|offset|amount|points|balance)$/i.test(n)) return 1;
    if (/^(status|kind|method|role|type|state)$/i.test(n)) return 'open';
    if (/^(payload|allocations|instalments|tiers|remindersSent)$/i.test(n)) return '[]';
    if (/^(enabled|premium|active|auto|requirePurchaseOrder|statementEmails|cardSettlements|allowStorefrontApplications)$/i.test(n)) return 1;
    if (/(Enabled|Requests|Management|Number)$/.test(n)) return 1;
    if (/^(email|emailAddress|billingEmail|notifyEmail|replyTo)$/i.test(n)) return 'x@example.com';
    if (/^(currencyCode|code|token)$/i.test(n)) return 'GBP';
    return `p${position}`;
}

/** The identifier that governs each `?`: the last identifier before it, or the INSERT column at its position. */
function paramsFor(sqlIn: string): any[] {
    const sql = sqlIn.replace(/`/g, '');
    const params: any[] = [];
    const insert = /INSERT\s+(?:IGNORE\s+)?INTO\s+[A-Za-z0-9_"]+\s*\(([^)]*)\)\s*VALUES/i.exec(sql);
    const insertCols = insert ? insert[1].split(',').map(c => c.trim().replace(/"/g, '')) : null;
    const valuesStart = insert ? sql.indexOf('VALUES', insert.index) : -1;
    let idx = 0;
    let inSingle = false;
    // VALUES tuple tracking: which column the next `?` belongs to
    let depth = 0; let tupleCol = 0; let inTuple = false;
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === "'") { inSingle = !inSingle; continue; }
        if (inSingle) continue;
        if (valuesStart >= 0 && i > valuesStart) {
            if (ch === '(') { depth++; if (depth === 1) { inTuple = true; tupleCol = 0; } }
            else if (ch === ')') { depth--; if (depth === 0) inTuple = false; }
            else if (ch === ',' && depth === 1) tupleCol++;
        }
        if (ch !== '?') continue;
        let name: string | null = null;
        if (insertCols && inTuple) {
            name = insertCols[tupleCol] ?? null;
        } else {
            const before = sql.slice(Math.max(0, i - 160), i);
            const m = /([A-Za-z_][A-Za-z0-9_."]*)\s*(?:=|<>|!=|<=|>=|<|>|IN\s*\(|LIKE|BETWEEN|AND|,|\+|-)\s*(?:\(\s*)?$/i.exec(before)
                || /([A-Za-z_][A-Za-z0-9_."]*)\s*$/i.exec(before);
            name = m ? m[1].replace(/"/g, '') : null;
            // `(expr) < ?` — take the first identifier of the parenthesised expression.
            const grp = /\)\s*(?:=|<>|!=|<=|>=|<|>)\s*$/.test(before) ? firstIdentifierOfLastGroup(before) : null;
            if (grp) name = grp;
            if (/\bLIMIT\s*$/i.test(before) || /\bOFFSET\s*$/i.test(before)) name = 'limit';
            if (/\bINTERVAL\s*$/i.test(before)) name = 'days';
            if (/\bmake_interval\(\w+ =>\s*$/i.test(before)) name = 'days';
            if (/\bSET\s+[A-Za-z_]+\s*=\s*$/i.test(before) && !name) name = 'p';
            if (/CAST\(\s*$/i.test(before)) name = 'createdAt';
        }
        params.push(paramFor(name, idx++));
    }
    return params;
}

/** For text ending in `(…) <op> `, the first identifier inside that last parenthesised group. */
function firstIdentifierOfLastGroup(before: string): string | null {
    const close = before.lastIndexOf(')');
    let depth = 0;
    for (let i = close; i >= 0; i--) {
        if (before[i] === ')') depth++;
        else if (before[i] === '(') { depth--; if (depth === 0) { const m = /[A-Za-z_][A-Za-z0-9_."]*/.exec(before.slice(i + 1, close)); return m ? m[0].replace(/"/g, '') : null; } }
    }
    return null;
}

run('PostgreSQL corpus (every raw SQL statement of the plugin, translated by the adapter)', () => {
    let client: any;
    let db: ReturnType<typeof createDbAdapter>;
    const corpus: Corpus[] = [];
    const unresolved: Unresolved[] = [];

    beforeAll(async () => {
        // `pg` is a dev-only, hoisted dependency without bundled types; a non-literal specifier keeps the import untyped.
        const pgModule = 'pg';
        const { Client } = await import(pgModule);
        client = new Client({ connectionString: PG_URL });
        await client.connect();
        const raw = { options: { type: 'postgres' }, query: (sql: string, params?: any[]) => client.query(sql, params).then((r: any) => r.rows) };
        db = createDbAdapter(raw);
        for (const t of [...Object.values(T), 'customer', '"order"', 'order_channels_channel', 'customer_channels_channel', 'channel']) {
            await client.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
        }
        for (const ddl of VENDURE_DDL) await client.query(ddl);
        resetSchemaFlag();
        await ensureBusinessCreditSchema(db);
        // A little data so joins and aggregates have rows to chew on.
        await client.query(`INSERT INTO channel (code, token) VALUES ('__default_channel__', 'tok')`);
        await client.query(`INSERT INTO customer ("firstName", "lastName", "emailAddress") VALUES ('Ada', 'Lovelace', 'ada@example.com')`);
        await client.query(`INSERT INTO customer_channels_channel ("customerId", "channelId") VALUES (1, 1)`);
        await client.query(`INSERT INTO "order" (code, state, "currencyCode", "subTotal", "subTotalWithTax", "customerId", "orderPlacedAt") VALUES ('O1', 'Delivered', 'GBP', 1000, 1200, 1, NOW())`);
        await client.query(`INSERT INTO order_channels_channel ("orderId", "channelId") VALUES (1, 1)`);
        await client.query(`INSERT INTO ${T.account} (channelId, customerId, status, creditLimitMinor, createdAt, updatedAt) VALUES (1, 1, 'active', 100000, NOW(), NOW())`);
        await client.query(`INSERT INTO ${T.invoice} (accountId, channelId, customerId, invoiceNumber, currencyCode, amountMinor, paidMinor, lateFeeMinor, status, issuedAt, dueAt, createdAt, updatedAt) VALUES (1, 1, 1, 'INV-1', 'GBP', 5000, 0, 0, 'open', NOW(), NOW(), NOW(), NOW())`);
        await client.query(`INSERT INTO customer ("firstName", "lastName", "emailAddress") VALUES ('Bob', 'Byte', 'bob@example.com')`);
        await client.query(`INSERT INTO ${T.loyaltyAccount} (channelId, customerId, balancePoints, lifetimePoints, createdAt, updatedAt) VALUES (1, 2, 100, 100, NOW(), NOW())`);
        await client.query(`INSERT INTO ${T.loyaltyTx} (loyaltyAccountId, channelId, customerId, kind, points, status, createdAt) VALUES (1, 1, 2, 'earn', 100, 'final', NOW())`);

        for (const file of listFiles(SRC)) {
            const src = fs.readFileSync(file, 'utf8');
            for (const lit of templateLiterals(src)) {
                if (!SQL_VERB.test(lit.body)) continue;
                const line = src.slice(0, lit.start).split('\n').length;
                const r = resolve(lit.body, path.relative(SRC, file));
                if ('unresolved' in r) { unresolved.push({ file: path.relative(SRC, file), line, expr: r.unresolved }); continue; }
                const cc = /conflictColumns:\s*\[([^\]]*)\]/.exec(lit.after);
                corpus.push({
                    file: path.relative(SRC, file), line, sql: r.sql,
                    conflictColumns: cc ? cc[1].split(',').map(x => x.trim().replace(/['"]/g, '')).filter(Boolean) : undefined,
                });
            }
        }
    }, 60_000);

    afterAll(async () => {
        if (client) await client.end();
    });

    it('extracts a meaningful corpus', () => {
        expect(corpus.length).toBeGreaterThan(150);
        if (unresolved.length) {
            // eslint-disable-next-line no-console
            console.warn(`pg-corpus: ${unresolved.length} statement(s) with an interpolation this test cannot stand in for:\n` +
                unresolved.map(u => `  ${u.file}:${u.line}  \${${u.expr}}`).join('\n'));
        }
    });

    it('every statement translates and executes on PostgreSQL', async () => {
        const failures: string[] = [];
        const paramWarnings: string[] = [];
        for (const c of corpus) {
            // Skip the schema-probe helpers: they already ran through ensureBusinessCreditSchema, and
            // information_schema lookups with stand-in names are meaningless.
            if (/information_schema|pg_indexes/i.test(c.sql)) continue;
            // DDL ran through ensureBusinessCreditSchema above; a second CREATE INDEX / ALTER on
            // stand-in names would only fail for the stand-in.
            if (/^\s*(CREATE|ALTER)\b/i.test(c.sql)) continue;
            const params = paramsFor(c.sql);
            await client.query('BEGIN');
            try {
                await db.query(c.sql, params, { conflictColumns: c.conflictColumns, needAffected: /^\s*(UPDATE|DELETE)/i.test(c.sql) ? true : undefined });
            } catch (e: any) {
                const code = String(e?.code || '');
                // 22xxx = data exception (a stand-in parameter of the wrong shape): the statement parsed,
                // planned and bound — that is what this corpus is for. Everything else is a real defect.
                if (code.startsWith('22') || code === '23502' || code === '23503' || code === '23505') {
                    paramWarnings.push(`${c.file}:${c.line} [${code}] ${e.message}`);
                } else {
                    failures.push(`${c.file}:${c.line} [${code}] ${e.message}\n    ${c.sql.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
                }
            } finally {
                await client.query('ROLLBACK');
            }
        }
        if (paramWarnings.length) {
            // eslint-disable-next-line no-console
            console.warn(`pg-corpus: ${paramWarnings.length} statement(s) ran but rejected a stand-in parameter:\n  ${paramWarnings.join('\n  ')}`);
        }
        expect(failures, failures.join('\n')).toEqual([]);
    }, 120_000);

    it('0.5.0: admin-raised invoice (no order, lines) — insert, exposure, manual-reminder claim, loyalty on the invoice', async () => {
        await client.query('BEGIN');
        try {
            const lines = JSON.stringify([{ description: 'Consulting day', quantity: 2, unitPriceMinor: 45000, totalMinor: 90000 }]);
            const ins = await db.query(
                `INSERT INTO ${T.invoice} (accountId, channelId, customerId, orderId, orderCode, invoiceNumber, currencyCode, amountMinor, paidMinor, lateFeeMinor,
                    status, issuedAt, dueAt, purchaseOrder, remindersSent, notes, lineItems, createdAt, updatedAt)
                 VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 0, 0, 'open', ?, ?, ?, '[]', ?, ?, NOW(3), NOW(3))`,
                [1, 1, 1, 'INV-PG-M1', 'GBP', 90000, '2026-11-13 10:00:00.000', '2026-12-13 10:00:00.000', 'PO-1', null, lines],
                { needInsertId: true },
            );
            const id = Number(ins.insertId);
            expect(id).toBeGreaterThan(0);
            const [row] = await db.query(`SELECT orderId, lineItems FROM ${T.invoice} WHERE id = ?`, [id]);
            expect(row.orderId).toBeNull();
            expect(JSON.parse(row.lineItems)[0].totalMinor).toBe(90000);
            // Exposure (the dunning availability sum) counts the order invoice and the manual one alike.
            const [exp] = await db.query(
                `SELECT COALESCE(SUM(i.amountMinor + i.lateFeeMinor - i.paidMinor), 0) AS exposure FROM ${T.invoice} i WHERE i.accountId = ? AND i.status IN ('open','part_paid','overdue')`, [1],
            );
            expect(Number(exp.exposure)).toBe(5000 + 90000);
            // The manual-reminder claim is a compare-and-set: the first wins, a second inside the cooldown does not.
            const claim = (at: string, cutoff: string) => db.query(
                `UPDATE ${T.invoice} SET lastReminderAt = ?, updatedAt = NOW(3) WHERE id = ? AND (lastReminderAt IS NULL OR lastReminderAt < ?)`,
                [at, id, cutoff], { needAffected: true },
            );
            const first: any = await claim('2026-11-13 10:00:00.000', '2026-11-13 09:59:00.000');
            const second: any = await claim('2026-11-13 10:00:30.000', '2026-11-13 09:59:30.000');
            expect(Number(first.affectedRows ?? first.rowCount)).toBe(1);
            expect(Number(second.affectedRows ?? second.rowCount)).toBe(0);
            // Loyalty rows can point at the invoice; the earn de-dup and the redeemed-value sum read them back.
            await db.query(
                `INSERT INTO ${T.loyaltyTx} (loyaltyAccountId, channelId, customerId, kind, points, orderId, orderCode, invoiceId, surchargeId, valueMinor, status, note, expiresAt, actorName, createdAt)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
                [1, 1, 2, 'redeem', -50, null, null, id, null, 500, 'final', 'Invoice INV-PG-M1', null, 'customer:2'],
            );
            const [sum] = await db.query(`SELECT COALESCE(SUM(valueMinor), 0) AS v FROM ${T.loyaltyTx} WHERE invoiceId = ? AND kind = 'redeem' AND status = 'final'`, [id]);
            expect(Number(sum.v)).toBe(500);
            const none = await db.query(`SELECT id FROM ${T.loyaltyTx} WHERE invoiceId = ? AND kind = 'earn' LIMIT 1`, [id]);
            expect(none.length).toBe(0);
        } finally {
            await client.query('ROLLBACK');
        }
    });
});
