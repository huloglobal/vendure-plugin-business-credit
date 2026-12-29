# Changelog

All notable changes to `@huloglobal/vendure-plugin-business-credit` are
documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project
adheres to [semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0] — 2026-12-29

### Added
- **A £0.00 credit limit can mean "no fixed limit".** New channel setting *Settings → Credit terms → "A £0.00 credit limit means"* (`zeroLimitNoLimit`, off by default).
  - Off: a £0.00 limit means prepaid funds only, as before.
  - On: an account whose effective limit is £0.00 pays on account on its agreed terms (net 30 or whatever was set) with no cap. The over-limit check is skipped. Overdue invoices, suspension, the purchase-order rule, viewer members and the currency check still stop orders.
  - A temporary limit above £0.00 caps the account until it expires.
- `noLimit` on availability (`GET my/account`, account detail, eligibility), on account rows (the storefront's account too) and on the public invitation lookup (`GET invitations/:token`).
- E-mails say "No fixed limit" instead of £0.00 for such accounts (approval, invitation, invoice, payment, statement and review e-mails), without the "(limit …)" tail. Statements say "no fixed limit".
- Admin UI: the setting, "No limit" in the account list, dashboard and account page, and a hint on the approve form that says what a £0.00 limit will mean in the application's channel.

### Changed
- The statement e-mail's credit line now reads "Available credit: £3,800.00 (limit £5,000.00)", like the invoice and payment e-mails.
- Auto-approval is unchanged: it never grants a £0.00 limit.

## [0.8.0] — 2026-12-27

### Added
- **Approve a business that has not registered.** Approving a credit application no longer needs the applicant to have a customer account. Before, it failed with 409 `no_customer` ("ask them to register first").
  - Nobody has registered with the application's e-mail address: the approval creates the customer in the application's channel. Names come from the contact name, the phone number from the application.
  - A guest-checkout customer without a login: the approval gives them one.
  - The approval e-mail then has a **Choose your password** link to the storefront's password-reset page, carrying Vendure's own one-time reset token. Completing it verifies the login.
  - The token is made when the e-mail is sent, works once, expires with `authOptions.verificationTokenDuration` and is never written to the event log.
  - No password is set for the customer and no `AccountRegistrationEvent` is published, so no "verify your e-mail" message goes out alongside the approval.
  - The new customer gets a history note in Vendure, and `CustomerEvent('created')` is published.
- The `passwordResetPath` plugin option (default `/password-reset`).
- `POST applications/:id/approve` also returns `customerCreated` and `needsPassword`.
- Admin UI: for an applicant without a customer account, the approve form explains what approving will do, and the result message says what was done.

### Changed
- The approval e-mail now says "Pay on account" works when the customer is signed in.
- Auto-approval is unchanged: it never runs for an application without a signed-in customer, so only an admin's approval creates customers.
- Tested on MariaDB 12 and PostgreSQL 17: the full end-to-end suite, including two new tests (a guest applicant, and a guest-checkout customer). No schema change.

## [0.7.3] — 2026-12-14

### Fixed
- **MySQL 8.** The loyalty settings table declared `tiers TEXT … DEFAULT '[]'`, a literal default MySQL 8 does not allow on a TEXT column, so on MySQL 8 the start-up schema check stopped there and the tables and columns after it were not created. The column now has the expression default `('[]')`, which MySQL 8, MariaDB and PostgreSQL all accept. Existing tables are not changed.
- The start-up schema check runs once per database connection instead of once per process, so a second Vendure app in the same process gets its tables too.
- Needs `@huloglobal/vendure-licence-sdk` 0.16.1 or later (MySQL 8 support; ids as numbers on PostgreSQL).

### Changed
- Checked on MySQL 8.4, MariaDB 12 and PostgreSQL 17: the full end-to-end suite passes on each, as a fresh install and as an upgrade from 0.7.2 and 0.4.6.

## [0.7.2] — 2026-12-10

### Security
- Admin REST routes are held to the administrator's channels: a single-channel admin can no longer read or change other channels' accounts, invoices, write-offs, refunds, credit limits, loyalty or settings; `dunning/run` and `loyalty/run` need an all-channel admin.
- Write-off and void run under the per-account lock (no double booking from concurrent requests).
- Customer, company and owner names put into e-mails are reduced to plain single-line text, so a typed name can no longer add paragraphs or links to an e-mail (for example a member invitation).
- Storefront and public routes answer a 500 without internal error detail; the member-invite answer no longer reveals another customer's account id.

## [0.7.1] — 2026-12-04

### Fixed
- E-mails no longer print a "Label:" line with nothing after it when an optional value is unknown. In particular the
  "application received" e-mail said "Requested credit limit: £0.00" when the applicant left the limit blank (or applied
  through a form without that field); the line is now left out, and the merchant notice says "Requested limit: not stated".

## [0.7.0] — 2026-12-04

### Changed
- Update and security notices now come from the HULO licence server and only for installs with a valid licence key or an active evaluation (the request sends the plugin name, its version and the key or evaluation token; nothing about the shop's customers). Installs without one see no update banner, and the one-click "Update now" says to use npm or yarn instead. Installing any version from npm is unaffected.
- The admin shows a security banner when the installed version is affected by a published HULO security advisory, naming the advisory and the fixed version.
- Licence notices: `LICENSE` now states plainly that the AGPL-3.0 applies to this package however it was obtained (GitHub or npm), with no separate licence for the npm build, and explains section 13 for modified versions used over a network; SPDX and copyright headers in every source file; README "Licence and source code" section.

### Added
- The admin page shows a "source code" link to this exact version on GitHub (AGPL section 13) and a support line: support is for licensed customers, quoting the licence key or order number.
- Requires @huloglobal/vendure-licence-sdk ^0.16.0.

## [0.6.1] — 2026-12-02

### Changed
- **The 14-day evaluation can no longer be reset.** It now belongs to the shop, not the machine: the
  plugin reports its `publicBaseUrl` host and the HULO licence server keeps one evaluation per site
  (localhost and private hosts are keyed on the install's public address network). A reinstall, a
  new database or a new container hostname picks up the original evaluation; once it has ended it
  stays ended. Days left come from a signed answer counted on a monotonic clock, so changing the
  system clock or blocking the licence server can't extend it. Licensed installs are unaffected.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.8.

## [0.6.0] — 2026-11-16

### Changed — e-mails
- **Every e-mail restyled** into one mail-client-safe layout: a 600px white card on a light grey background,
  your logo or the channel's business name over a 3px accent bar, a heading per kind, the body, a button,
  the sign-off (with your support address on customer e-mails) and a footer strip with the channel's e-mail
  footer. Label lines become an info box, the remittance text a "How to pay" box, an overdue invoice and a
  suspension reason an amber notice. Inline styles and tables only (no `<style>` block), every value
  escaped. Applies to: application received / approved / rejected, invoice issued, payment received,
  reminders (before due, due, overdue — late fees show in the amounts), suspension, statement, invitation,
  member added, member invited, payment plan, loyalty tier change; the merchant notices (new application,
  invitation accepted, plan requested, review due) use a compact version.
- **Statement e-mails** carry the statement as an inline-styled table (account activity, open invoices,
  aging). It used to be the web page's markup, whose styling mail clients stripped.
- The plain-text part is unchanged and still sent with every e-mail; customer e-mails add the support
  address under the sign-off when one is configured. Wording: "e-mail", "View and pay".

### Added
- Plugin option **`email`**: `{ accentColor?, logoUrl?, logoWidth?, supportEmail? }` (default accent
  `#155dfc`; the support address defaults to the channel's reply-to). Existing settings — business name,
  reply-to, footer, remittance text — keep working as before.
- Exports `renderLayout`, `emailBranding`, `HEADINGS`, `renderHeading`, `MERCHANT_KINDS`.

### Fixed
- **CSV exports** (invoices, settlements, ledger, loyalty) prefix text cells that start with `=`, `+`, `-`,
  `@`, tab or CR with an apostrophe, so a company name, purchase order or reference typed by a customer
  cannot run as a spreadsheet formula. Numbers are unchanged.
- **Storefront pay links and top-ups** are rate-limited (20 per 10 minutes per customer; each creates a
  Stripe Checkout Session), and **payment-plan requests** (each e-mails you) to 5 an hour per account;
  429 `rate_limited` with `retryAfterSeconds`.
- `POST /business-credit/my/invoices/pay-link` no longer needs `successUrl`/`cancelUrl` (it answered 400
  `missing_urls`); they default to the storefront's credit page, as the admin route does. Return URLs sent
  by the storefront must be absolute http(s) URLs (400 `invalid_url`).

### Dependencies
- `mysql2` (dev) ^3.24.6. Held back (majors): `typescript` 7, `vitest` 5 (the monorepo harness pins 2.1.9),
  `nodemailer` 10 / `@types/nodemailer` 8 (the peer range stays `>=6`), `@types/node` 26, `typeorm` 1.x
  (Vendure 3.x ships TypeORM 0.3). Peer `@vendure/core >=3.5.0 <4.0.0` unchanged.

## [0.5.0] — 2026-11-13

Parity with the WordPress editions (HULO Business Credit / Business Credit Pro): what is free on WordPress is
free here too, the weekly report and the setup checklist move to the licensed tier, and the WordPress-only
features are ported.

### Changed — tiers
- **Free now:** credit applications from the storefront (`POST /business-credit/my/apply`; the per-channel
  switch still turns them off, and auto-approval rules stay licensed), and **paying one invoice online** — a
  Stripe pay link for a single invoice from the admin or the storefront. A link covering several invoices at
  once and card top-ups stay licensed (`card_pay_links`). `GET my/invoices` and `GET my/invoices/:id` report
  `cardPayLinks: true` and a new `multiInvoicePayLinks`.
- **Licensed now:** the **weekly e-mail report** and the **setup checklist** (`weekly_report`,
  `setup_checklist`; also during the 14-day evaluation). On the free tier the report is not sent, and
  `setup`, `digest/preview`, `digest/send-test` and `POST digest/settings` answer 402; `GET digest/settings`
  still reads with `locked: true`. When a licence lapses both stop at the next hourly check; settings and
  history are kept and apply again with a licence.
- `PREMIUM_FEATURES` no longer lists `storefront_applications` and adds `weekly_report` and
  `setup_checklist`; the order (and so the first five shown in the banner) is now automatic reminders, late
  fees, auto-suspend, statement e-mails, payment plans.

### Added
- **Invoices raised by hand** (free): `POST /business-credit/accounts/:id/invoices` with typed lines
  (`description`, `quantity`, `unitPriceMinor`), PO, terms, an internal note, `overrideLimit` and `sendEmail`;
  *Raise invoice* on the account's Invoices pane. The invoice has no order (`orderId: null`, `source: 'manual'`,
  `lines`), is decided under the per-account lock with the same rules as Pay on Account and joins the
  account's exposure at once. The admin may override `over_limit`, `overdue_hold` and `po_required` (recorded
  on `invoice.issued`), never a suspended, pending or closed account. Held funds are applied to it, and the
  `invoice_issued` e-mail lists its lines. New column `business_credit_invoice.lineItems` (added on upgrade).
- **One-click reminder** (free): `POST /business-credit/invoices/:id/remind` and *Remind* on every open
  invoice e-mail a payment reminder now (before due / due today / overdue, or the next instalment of a plan)
  without touching the automatic schedule; a second one within a minute is refused (409 `recently_reminded`).
- **Points on invoices raised by hand** (licensed `loyalty`): earned once, when the invoice is paid in full,
  on its amount less any points redeemed against it.
- **Redeem points against an invoice** (licensed `loyalty`): `GET /business-credit/my/loyalty/invoices/:id`
  (what may be spent) and `POST /business-credit/my/loyalty/redeem-invoice { invoiceId, points }` — the value
  is booked as a `credit_note` settlement on the invoice; owners and buyers only. New column
  `business_credit_loyalty_tx.invoiceId` (added on upgrade).
- **Rate limits** (per server process): storefront applications 5 an hour per customer and 20 an hour per IP;
  colleague invitations 5 an hour and 20 a day per account; the public invitation-token lookup 30 a minute per
  IP; accepting an invitation 10 tries per 10 minutes. Over the limit: 429 `rate_limited` with `Retry-After`.

### Fixed
- The **review-due e-mail** to the merchant was sent on the free tier through the event path although the
  daily pass treats it as licensed. It is now licensed throughout, as in the WordPress edition; the review
  flag stays free.

### Documentation
- The README and the admin page now say that **company members added by an admin are free**; only the
  account holder inviting colleagues from the storefront is licensed (`members`). The README states that
  the plugin ships a storefront REST API, not storefront pages, and documents everything above. The
  `invoice_issued` e-mail now opens with `{{invoiceIntro}}` (the order thank-you, or "We have raised the
  invoice below" for an invoice raised by hand), lists `{{lineItems}}`, and says "Available credit now".

## [0.4.6] — 2026-11-13

### Security
- **Admin REST routes refuse a Shop-API session on Vendure 3.8+.** Vendure 3.8 binds every session to the
  API it was created on and refuses Shop-API sessions on the Admin API (GHSA-5fpx-9m35-w745), but it does not
  check REST routes added by plugins: an administrator's storefront session still carried their admin
  permissions into the Business Credit admin REST routes (accounts, settlements, dunning, loyalty, licence). Those routes now also require a session created on the Admin API
  (`isAdminApiSession` from the licence SDK 0.15.6, the same rule as Vendure's own AuthGuard). The admin UI
  is unaffected; administrators logged in before the 3.8 upgrade log in again once, as Vendure already
  requires. No change on Vendure 3.5 to 3.7.

### Compatibility
- **Tested with Vendure 3.8.2** (NestJS 12, `@nestjs/graphql` 14, Apollo Server 5), as well as 3.5 to 3.7.
  The peer range stays `@vendure/core >=3.5.0 <4.0.0`; nothing here needs 3.8.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.6.

## [0.4.5] — 2026-11-05

### Package metadata
- The `license` field is now `AGPL-3.0-only`, matching `LICENSE`, which grants the GNU Affero
  General Public License version 3 (it said `AGPL-3.0-or-later`). Published npm builds remain under the
  separate commercial licence described in `LICENSE`. No code changes.

## [0.4.4] — 2026-11-04

### Security
- **Admin downloads are no longer kept by CDNs.** The CSV exports (`GET /business-credit/export/:kind.csv`, `GET /business-credit/loyalty/export.csv`) and the printable statement (`GET /business-credit/accounts/:id/statement.html`) now send `Cache-Control: private, no-store`, on their refusals and errors too. They used to send no caching header, so a CDN that caches by file extension (Cloudflare caches `.csv` by default, even for a signed-in request) could store one admin's export and serve it to anyone who asked for the same URL. If your admin API is behind a CDN, purge any `/business-credit/` CSV files it may already hold.

### Fixed
- **PostgreSQL: the checks that stop double processing now hold.** With licence SDK 0.15.3 or older, every conditional `UPDATE` on Postgres reported 2 affected rows. The checks that stop two requests or two runs doing the same work at the same moment therefore always passed. On Postgres:
  - two redemptions at the same moment could spend the same loyalty points, and one redemption could be given back twice;
  - overlapping runs could allocate a settlement's money twice, book a period's late fee twice, or send the same statement twice;
  - two invoices created at the same moment could get the same number.

  The plugin now requires licence SDK `^0.15.4`, which reports the real count. The auto-suspend and invitation-expiry steps now ask for the count too, so overlapping dunning runs no longer send a second suspension e-mail. MySQL and MariaDB were not affected.
- PostgreSQL: the first weekly report is no longer skipped (it used to start a week late; fixed in licence SDK 0.15.4).
- **PostgreSQL: a licence key activated in the admin is now stored.** The plugin's licence store left out the conflict column that the Postgres upsert needs, so saving a key failed. Pasting a key into the admin applied it, answered with a server error and did not store it, so the plugin was unlicensed again after a restart. A key bought from the admin, which installs itself, was not stored either. MySQL and MariaDB were not affected.

### Package metadata
- `homepage` is now the product page, https://huloglobal.com/vendure-plugins/business-credit/. The `repository` and `bugs` links pointed at a private GitHub repository that visitors cannot open: `repository` is removed and `bugs` is support@huloglobal.com.
- A shorter `description` that npm shows in full (npm cuts descriptions at 255 characters).
- The npm package no longer includes the plugin's compiled unit tests.

## [0.4.3] — 2026-11-04

### Documentation
- The README now shows the plugin logo, hosted on huloglobal.com so it displays on npm and GitHub alike, linking to the product page. No code changes.

## [0.4.2] - 2026-11-03

### Security
- **Held funds could settle several invoices at once.** `applyCreditBalance` (run by the `invoice.issued` subscriber, deposits, top-up webhooks, the daily pass and *Apply credit*) read each settlement's unallocated money and wrote it back afterwards with no lock, so concurrent passes applied the same funds repeatedly — six simultaneous passes turned 80.00 of held funds into 480.00 of invoice payments. It now runs under the per-account database lock and claims each settlement's money with a conditional decrement (`unallocatedMinor >= ?`) before booking anything. `recordSettlement` and `refundSettlement` take the same lock, so a payment or refund cannot interleave with an application on the same account. A lock held elsewhere for more than 30 s answers 409 `account_busy` (Stripe retries the webhook).
- **Members were enrolled without their consent.** An account holder could add any registered customer of the channel by e-mail from the storefront; that customer was switched onto the holder's company account at once (losing their own storefront application path) and the response disclosed their name and customer id. A storefront addition is now an invitation: the member row is `pending`, gives no access and shows only the typed e-mail until that customer accepts it themselves (`POST my/memberships/:memberId/accept`, or `.../decline`; listed by `GET my/memberships` and in `GET my/account` as `memberInvitations`). New e-mail `member_invited`; `member_added` is sent on acceptance. Existing members stay active; admin additions are unchanged. **Storefronts that offer member management need an accept / decline control for invitees.**

### Added
- `business_credit_member.status` (`active` / `pending`, default `active`), added on boot. Events `member.invited` (published) and `member.declined` (audit only).

## [0.4.1] — 2026-10-28

### Changed
- Every install now gets a 14-day evaluation with all features on and no card (granted by the HULO licence server). The licence banner's buttons read **Subscribe**: during the evaluation the first charge falls on the day it ends, so there is no second free trial.

## [0.4.0] - 2026-10-11

Merchant engagement pass: a weekly report, a set-up checklist on the
Overview, a dashboard widget, usage figures on the licence banner and real
"collected / recovered / reminders sent" tiles. One new table
(`bc_dunning_run`), created on boot; the shared `hulo_plugin_prefs` table
from the licence SDK holds the report settings.

### Added
- **Weekly report** — every Monday at 08:00 (server local time) the worker emails what the plugin did last week against the week before: applications received, accounts approved, invoices issued and their value, money collected, reminders sent, money recovered on overdue invoices, reward points issued — plus the next set-up steps and, on the free tier or during the evaluation, what a licence switches on. Goes to the channel's notification email by default (then the licence holder, then the evaluation reminder address); *Settings → Weekly report* changes the recipient, turns it off, sends a test or opens a preview. Needs SMTP (the plugin's `smtp` option or the `SMTP_*` environment). Endpoints: `GET/POST /business-credit/digest/settings`, `POST digest/send-test`, `GET digest/preview`.
- **Set-up checklist** on the Overview (`GET /business-credit/setup`): Pay-on-Account payment method enabled, credit terms saved, notification email set, SMTP configured, Stripe webhook secret configured, first account approved or invited — real checks, each with a hint and a link to the right tab. *Hide* puts it away until a step comes undone again; it disappears by itself once everything is done. The Settings tab's static status dots moved here.
- **Dashboard widget** (Dashboard → Add widget → Business Credit): collected, invoiced and reminders sent over the last 7 days, the licence notice when one applies, and a link to the plugin page. `GET /business-credit/widget`.
- **Usage figures** — `GET meta` gains `notice` (trial ending / key expiring sentence), `premiumFeatures`, `recentStats` (the top three non-zero 30-day figures) and `stats30`; the Overview shows **Collected (30d)**, **Recovered after reminders (30d)** and **Reminders sent (30d)**; the trial and free banners show "So far: …" and the premium feature list; the trial banner has the "Email me before it ends" reminder (the existing `eval/remind-me`, which now also remembers the address for the weekly report). The same 30-day figures ride along with the daily evaluation ping and, after purchase, the heartbeat — numbers only, no personal data.
- **`bc_dunning_run`** — every daily pass is recorded (date, reminders sent, fees applied, suspended, statements sent, marked overdue, errors) so the reminders figure is real rather than inferred.

### Changed
- Every 402 `licence_required` body now carries `buyUrl`; the admin UI maps any 402 (and `licence-required` / `premium-feature` bodies) to "<what you tried> needs a licence — start the free trial or activate a key at the top of this page."
- Licence SDK `^0.15.1` (`PluginPrefs`, `WeeklyDigest`, `licenceLifecycleNotice`, `Heartbeat.setStatsProvider`, `licenceKeyProvider`).
- The heartbeat reports the jti of the key now in force — a key activated from the admin card or installed by the purchase claim no longer leaves it saying `unlicensed` (which made the licence server drop the usage figures for those installs); deactivation sets it back.

## [0.3.3] - 2026-09-28

Performance pass on the admin overview and the daily run — no new schema, no
migration.

### Changed
- **`POST /business-credit/dunning/run` answers `202 { started: true }` at once** and runs the pass in the background (a full pass on a large install outlived reverse-proxy timeouts). The admin *Run now* button polls `dunning/status` every 3 s and shows the report when `running` turns false; `dunning/status` gained `lastRun` (`completed` / `locked` / `failed`). `{ wait: true }` keeps the synchronous response for scripts and tests.
- **`GET /business-credit/dashboard`** now aggregates exposure, overdue (honouring each account's grace days), due-in-7-days, the aging buckets and the top-10 exposures **in SQL** instead of loading up to 20 000 invoice rows, and also returns `pendingInvitations`, `activePlans` and the channel's `loyalty` stats. The admin UI loads the Overview with one call instead of five, keeps a 30 s freshness window per list (Refresh, a channel change or any mutation bypasses it), tracks table rows by id and runs with `OnPush` change detection.
- **Loyalty monthly expiry** finds the accounts with something to expire in one aggregate query per batch of 500 (`GROUP BY … HAVING`) instead of one query per account.
- **Daily run fan-out**: the storefront base URL is resolved once per channel; exposure and held credit for every account with a reminder due come from one `GROUP BY accountId` query; newly-overdue invoices are marked with one bulk `UPDATE` and one multi-row event `INSERT` per channel (same event payloads); on the statement day only accounts with ledger activity in the month or a non-zero opening balance are considered, five at a time.
- Statement periods longer than 400 days are cut back to 400 days from `from` (`X-Statement-Clamped` header; the response's `to` says where it ends); statement emails use the run's clock.

### Fixed
- **Loyalty expiry maths**: a redeem that was later released (order abandoned) no longer counts as consumption, so the points it briefly held expire when their earnings expire instead of being sheltered.
- **PostgreSQL**: every column of Vendure's own tables the plugin reads (`customer.firstName` / `lastName` / `emailAddress` / `deletedAt`, `order.subTotalWithTax` / `shippingWithTax` / `customerId`, `order_channels_channel` and `customer_channels_channel` keys, `channel.defaultCurrencyCode`) is now quoted; TypeORM creates them camelCase on Postgres, so the unquoted reads failed there. Found by the new `src/pg-corpus.test.ts`, which runs every raw SQL statement of the package against a real PostgreSQL (skipped unless `HULO_PG_URL` is set).

### Documentation
- Calendar-day arithmetic (due dates, grace, reminder days, days overdue, late-fee days, statement day and period) is UTC — now said so in the README.

## [0.3.2] - 2026-09-25

Reliability and performance pass — no new features, no schema migration (two
indexes, one unique index and one column are added on boot).

### Fixed
- **Credit limit race.** The limit check and the invoice insert for an order paid on account now run under a per-account database lock with availability re-read inside it, so two orders placed at the same moment can no longer both squeeze through the last of a limit. A lock held for more than 10 s declines with `account_busy`.
- **Settlements on the same invoice.** `paidMinor` is now incremented in the database (`paidMinor = paidMinor + ?`) with the paid/part-paid status decided from the live row, instead of written back from a copy loaded earlier; two payments landing together can no longer overwrite each other.
- **Duplicate Stripe settlements.** `providerRef` has a unique index; a webhook delivered twice concurrently inserts once and returns the existing settlement as `duplicate`.
- **Crons across processes.** The daily dunning pass and the loyalty sweep take a cross-process lock (`GET_LOCK` on MariaDB/MySQL, `pg_try_advisory_lock` on Postgres). Late fees are additionally claimed with a conditional `UPDATE` on `lastFeeAppliedAt`, and monthly statements are claimed on a new `lastStatementPeriod` column before the email goes out — so an overlapping *Run now* or a second worker never charges or sends twice.
- **Loyalty double-spend.** Redemptions and negative adjustments debit with a compare-and-set (`balancePoints >= ?`); two simultaneous redemptions can no longer take a balance negative. Points are held before the surcharge is added and given back if the order update fails.
- **Tier downgrade email.** A downgrade after a cancellation is audited but no longer emails the customer "you have reached the … tier".
- **Viewers** can no longer create pay links, top-ups or plan requests from the storefront (`403`).
- **Closing an account** that still holds unallocated credit is refused (`credit_held`) until it is refunded.
- **Due dates** cover the whole due day (23:59:59 UTC), so an invoice issued at 09:00 is not one second from overdue on its due date.
- Licence settings report `crons.enabled` as it is resolved (`true` only when forced on this process); the evaluation lead request has a 10 s timeout.

### Changed
- **SMTP** uses one pooled transport (3 connections, 10 s connect/greeting and 30 s socket timeouts) instead of a fresh TLS+AUTH session per email; a failed send drops the pool so the next email reconnects.
- **Channel config** is cached for 15 s per channel (every order, reminder and storefront page reads it); writes invalidate the cache.
- `formatMinor` caches its `Intl.NumberFormat` and honours zero- and three-decimal currencies.
- Plugin email columns are compared without `LOWER()` (they are stored lower-case), so the indexes are used.
- New indexes: `idx_bci_channel_issued`, `idx_bce_channel_created`, `idx_bclt_channel_created` (the admin overview's loyalty stats no longer scan the whole transaction table).
- The loyalty sweep loads only an order's surcharges instead of every relation.

## [0.3.1] - 2026-09-18

### Changed
- **Vendure plugin directory readiness.** The plugin class, every service and the `BusinessCreditEvent` carry `@category` JSDoc tags (Plugin / Services / Events); the runtime `compatibility` declaration now matches the tested range `>=3.5.0 <4.0.0` instead of `^3.0.0`.
- **README:** npm, download, Vendure and database badges, a five-step *Quick start* at the top (including the admin-UI compile step and the payment-method setup) and a *Compatibility* section. No functional changes.

## [0.3.0] - 2026-09-16

The "credit customer platform" release: everything a trade customer needs
beyond a limit and an invoice — colleagues on the same account, an invitation
instead of an application, rules that approve good customers on the spot,
periodic reviews, instalment plans for a struggling invoice, and points for
every order.

### Added
- **Multi-user company accounts (members).** The account holder (`owner`) adds colleagues by e-mail as `buyer` (may order on account) or `viewer` (invoices and statements only). Every storefront route, the Pay-on-Account handler and the eligibility checker now resolve "my account" through `AccountsService.resolveAccountForCustomer` — the customer's own account, else the one they are a member of. A viewer at checkout is declined with `member_viewer` ("Your account role does not allow placing orders on account"). Admin: `GET/POST /business-credit/accounts/:id/members`, `POST accounts/:id/members/:memberId { role }`, `DELETE accounts/:id/members/:memberId`. Storefront: `GET /business-credit/my/members` (owner or buyer), `POST my/members { email, role }` and `DELETE my/members/:memberId` (owner only; per-channel switch `allowMemberManagement`); `GET my/account` gains `role`, `isOwner` and `memberManagement`. Refusals: 404 `no_customer`, 409 `is_owner` / `already_member` / `owns_account`, 400 `bad_role`. Events `member.added` (e-mails the new member), `member.role_changed`, `member.removed`. Table `business_credit_member`. Premium `members`.
- **Invitations.** Offer an account on pre-agreed terms without an application: `POST /business-credit/invitations { email, creditLimitMinor, termsDays?, companyName?, message? }` e-mails the invitee a 64-hex-character token link (`<storefront>/account/credit/accept?token=…`) that expires after the channel's `invitationDays` (default 14). `GET invitations?status&email`, `POST invitations/:id/revoke`, `POST invitations/:id/resend` (bumps `sentCount`). A public `GET /business-credit/invitations/:token` feeds the accept page with the terms and a **masked** e-mail (`in***@example.com`), never the token. The invitee signs in with the same address and calls `POST /business-credit/my/invitations/accept { token }` → an active account on the invited terms, `approvedBy: 'invitation'`, first review one cycle out; the merchant's notify address gets `invitation_accepted`. Refusals: 403 `email_mismatch`, 409 `invitation_expired` / `invitation_not_pending` / `account_exists` / `invitation_pending`. The daily pass expires stale invitations (`invitationsExpired` in the report). Table `business_credit_invitation`. Premium `invitations`.
- **Auto-approval.** With `autoApproveEnabled` a storefront application is approved on the spot (actor `auto`, note "Auto-approved by rule") when the customer has at least `autoApproveMinOrders` settled orders worth `autoApproveMinSpendMinor` in the channel and — if `autoApproveRequireCompanyNumber` — gave a company number. The limit granted is the requested one (or the channel default) capped at `autoApproveMaxLimitMinor`; a rule whose cap is 0 never approves. `POST /business-credit/my/apply` answers `{ application, account, availability, autoApproved }`. Anything that fails a check stays `pending` for a human. Premium `auto_approval`; pure rule in `src/accounts/rules.ts`.
- **Credit reviews.** Every approval sets `reviewAt = now + reviewEveryMonths` (default 12; 0 = off). Accounts carry `reviewAt`, `reviewNote` and `reviewDue`; `GET accounts?reviewDueOnly=true` and the dashboard's `reviewsDue` list what is waiting. The daily pass publishes `account.review_due` and e-mails `review_due` to the notify address (once, then again after 30 days). `POST /business-credit/accounts/:id/review { note? }` records the review and moves `reviewAt` on one cycle (from today when it was long overdue). Event `account.reviewed`.
- **Payment plans.** Split an open invoice's balance into instalments: `POST /business-credit/invoices/:id/plan { instalments: 3 | [{ dueAt, amountMinor }], startAt?, intervalDays?, note? }` (equal split with the last instalment taking the rounding, 2–60 instalments, default 30 days apart). Money allocated to the invoice pays the instalments in order; the plan completes when the invoice is paid and reopens on a refund. While a plan is active the daily pass judges lateness by the **next unpaid instalment** — marks it `overdue`, sends the reminders against its due date (with an "instalment 2 of 3" line), charges **no late fee**, and counts auto-suspend from the overdue instalment. `GET invoices/:id/plan`, `POST invoices/:id/plan/cancel { note? }` (the invoice goes back to overdue when it is past its own due date), `GET plans?channelId&accountId&invoiceId&status`. Customers see the schedule on `GET /business-credit/my/invoices/:id` (`plan`) and can ask for one with `POST my/invoices/:id/plan/request { instalments, message? }` → 202 and a `plan_requested` e-mail to the merchant (per-channel switch `allowCustomerPlanRequests`). Events `plan.created` (e-mails the schedule), `plan.requested`, `plan.completed`, `plan.cancelled`, `plan.reopened`. Report gains `planInstalmentsOverdue`. Table `business_credit_plan`. Premium `payment_plans`.
- **Reward points (loyalty) programme.** Per-channel config (`GET/POST /business-credit/loyalty/config`): `enabled`, `programmeName`, `earnPointsPer100Minor`, `redeemValueMinorPerPoint`, `minRedeemPoints`, `maxRedeemPercent`, `expiryMonths`, `signupBonusPoints`, `earnOnAccountOrders`, `tiers` (default Bronze / Silver 2 000 / Gold 10 000 at ×1 / ×1.25 / ×1.5). Points are earned once per order on `PaymentSettled` (and on `OrderPlacedEvent` for orders that settle at once, de-duplicated): `floor(totalWithTax / 100 × rate × tierMultiplier)`; a tier change e-mails `tier_changed`; cancelling the order writes a `reversal` (clamped at zero) and releases any redemption. Redeeming at checkout: `POST /business-credit/my/loyalty/redeem { points }` validates the minimum, the balance and the `maxRedeemPercent` cap of `subTotalWithTax` (400 `below_minimum` / `insufficient_points` / `over_max_percent` with `maxPoints`), then adds a **negative surcharge** (`sku LOYALTY-POINTS`, tax-inclusive) to the active order and books a `pending` redeem; `POST my/loyalty/unredeem` removes it; placing the order finalises it; a second redeem replaces the first. `GET my/loyalty` → balance, value, tier, next tier, expiring-soon, earn rate, redeem rules, pending redemption; `GET my/loyalty/transactions`; public `GET /business-credit/loyalty/preview?amountMinor=` for product pages (the shopper's tier when signed in). Admin: accounts (search, tier), account detail, `adjust` (positive adjustments count towards tiers), transactions, `stats`, `top-customers`, `export.csv` (premium `exports`), `POST loyalty/run { expire? }`. `LoyaltyCron` at 03:30 on the worker releases stale pending redemptions (7 days) daily and expires points on the 1st: `expirable = max(0, min(balance, Σ expired credits − Σ every deduction))`, oldest points consumed first. Tables `business_credit_loyalty_config`, `business_credit_loyalty_account`, `business_credit_loyalty_tx`. Premium `loyalty`; when unlicensed or switched off nothing is earned and the storefront reads `{ enabled: false }`.
- **E-mails.** Seven new kinds: `invitation`, `invitation_accepted`, `member_added`, `plan_created`, `plan_requested`, `review_due`, `tier_changed` — all with preview and test-send.
- **Events.** `account.created`, `invitation.created` / `accepted` / `revoked` / `expired`, `member.added` / `role_changed` / `removed`, `account.reviewed`, `account.review_due`, `plan.*`, `loyalty.tier_changed`, `loyalty.adjusted`, `loyalty.config_updated`.
- **Channel config** gains `autoApproveEnabled`, `autoApproveMaxLimitMinor`, `autoApproveMinOrders`, `autoApproveMinSpendMinor`, `autoApproveRequireCompanyNumber`, `reviewEveryMonths`, `invitationDays`, `allowCustomerPlanRequests`, `allowMemberManagement`.
- A second MariaDB end-to-end suite (`e2e/business-credit-platform.e2e-spec.ts`) covering invitations, members and roles at checkout, auto-approval, reviews, payment plans through dunning and cancellation, plan requests, the reward programme end to end (earning, tiers, redeem / unredeem / replace / finalise, cancellation reversal, on-account earning, admin stats and exports, expiry) and the unlicensed behaviour of every new surface.

### Fixed
- `GET /business-credit/my/account` offered `canApply: true` to a customer who already trades through a company account they are a member of; it now considers the resolved account, not only the customer's own.
- `addColumnIfMissing` looked up `information_schema.columns` without restricting it to the current database, so on a server hosting another database that already had a column (staging next to production, a second Vendure instance) the upgrade `ALTER TABLE` was skipped and the new column never appeared. The lookup is now scoped to the current database (`DATABASE()` on MySQL / MariaDB, `current_database()` + `current_schema()` on PostgreSQL).

## [0.2.0] - 2026-09-16

### Added
- **Prepaid funds.** Money held on an account before any invoice exists. An admin **deposit** (`POST /business-credit/accounts/:id/deposit { method, amountMinor, reference?, receivedAt?, note? }`; real payment methods only) or a customer **card top-up** through Stripe Checkout (`POST /business-credit/my/top-up`, admin-generated link via `POST /business-credit/accounts/:id/top-up-link`; premium `card_pay_links`) is applied to any open invoice at once and the remainder held as funds, raising the available credit. **Withdraw** (`POST /business-credit/accounts/:id/withdraw`, 409 `insufficient_funds` above the balance) books the return on the ledger. `GET /business-credit/accounts/:id/funds` → `{ fundsHeldMinor }`.
- **Automatic settlement from funds.** The settlements service subscribes to `invoice.issued` and applies held funds the moment an invoice is raised, so an order placed on account against funds is `paid` immediately (`settlement.credit_applied` + `invoice.paid` with `viaCredit`). Funds count towards eligibility, so an account with a zero credit limit can trade prepaid only.
- **Top-up webhook.** Checkout Sessions carrying `{ business_credit: '1', topup: '1', accountId, channelId, amountMinor }` (`client_reference_id` `BC-<id>-TOPUP`) are recorded by the existing signed webhook as a `card` settlement with no allocations, then applied to open invoices; the outcome carries `topUp: true`. Replays of the same `payment_intent` remain duplicates. `parseBusinessCreditMetadata` now returns `topUp`; new `buildTopUpSessionParams`.
- **Storefront.** `GET /business-credit/my/account` includes `funds: { heldMinor, currencyCode }`; new `GET /business-credit/my/settlements` lists the customer's payments, deposits and top-ups with `fundsHeldMinor`.
- **Admin UI.** A *Funds* pane on the account detail: funds held, available and open balance, a card top-up link (premium-locked like pay links, copied to the clipboard), *Record a deposit* (method limited to real payment methods, amount, reference, date, note) and *Withdraw funds* (amount, note, confirmation). The Overview KPI is now *Funds held*; settlement rows with no invoice allocations are labelled *Funds top-up / deposit*.
- E2E coverage for deposits, settlement of a new on-account order from funds, the top-up webhook (with replay), withdrawals and the 409 refusal, the customer's settlement list, and a prepaid-only account (limit 0, funds 200.00: a 120.00 order is eligible and settles, 400.00 is not).

## [0.1.0] — 2026-09-16

### Added
- **Credit accounts.** One account per customer per channel with a credit limit, net terms, grace days, purchase-order requirement, company / VAT details, billing email and an `accountRef` (`BC-000007`). Statuses `pending`, `active`, `suspended`, `closed` (closing needs zero exposure). Permanent and temporary limit changes (with expiry) recorded in `business_credit_limit_change`; every state change written to the `business_credit_event` audit log and, for the customer-facing ones, published as a `BusinessCreditEvent` on Vendure's `EventBus`.
- **Applications.** Storefront applications (`POST /business-credit/my/apply`, premium; per-channel on/off), admin-created applications, an approve / reject queue that creates or updates the account, customer withdrawal, and the received / approved / rejected emails.
- **Pay on Account.** A `business-credit` payment handler (settles the order at once, raises the invoice, returns the invoice details in `metadata.public`, records a credit note on refund) and a `business-credit-eligibility` checker (active account, enough available credit, no overdue hold, optional minimum order) whose reason strings surface as Vendure's `eligibilityMessage` / `paymentErrorMessage`. Purchase-order number from the `addPaymentToOrder` metadata or an Order custom field.
- **Invoices.** Per-channel numbering (`INV-` prefix + zero-padded sequence, contention-safe), `dueAt = issued + terms`, statuses `open` / `part_paid` / `paid` / `overdue` / `written_off` / `void`, late fees, reminders-sent tracking, pay-link reference; admin listing with search and filters, customer listing scoped to their own account.
- **Settlements.** Bank transfer, card, direct debit, cheque, cash, credit note and write-off; oldest-due-first or explicit allocation; unallocated money held as account credit and applied by the daily pass or on demand; settlement refunds (unallocated first, then proportional); invoice void, write-off and manual fees; a signed ledger (`charge`, `payment`, `credit_note`, `write_off`, `fee`, `adjustment`, `refund`) whose sum is the account balance; idempotency on `providerRef`.
- **Stripe pay links.** Checkout Sessions over plain `fetch` (no SDK) from the admin or the storefront, keyed by the channel's existing Vendure Stripe payment method; a raw-body, signature-verified webhook (`POST /business-credit/stripe-webhook`) for `checkout.session.completed` / `checkout.session.async_payment_succeeded` that records the card settlement exactly once and answers 5xx on internal failure so Stripe retries. Per-channel secrets via `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>`.
- **Statements.** Opening balance, running lines, closing balance, debit / credit totals, open invoices and 1–30 / 31–60 / 61–90 / 90+ aging for any period, as JSON, HTML and text; admin and customer endpoints.
- **Dunning.** A daily pass (07:00 on the worker, `crons.dailyAt` / `crons.enabled`, admin *Run now*) that expires temporary limits, marks invoices overdue after grace, sends reminders on a per-channel schedule relative to the due date (default `-3, 0, 7, 14, 30`; one email per invoice per run, earlier days caught up silently), charges a pro-rata monthly late fee in 30-day chunks after a fee grace period, auto-suspends accounts past a threshold, applies held credit and emails last month's statement on the statement day; a report with `skipped` counts on the free tier.
- **Emails.** Ten kinds with `{{var}}` templates in a branded HTML shell; SMTP from the `smtp` option or `SMTP_*` env; preview and test-send from the settings tab; a test seam (`MailerService.setSender`) for hosts and the e2e suite.
- **CSV exports** of invoices, settlements and an account ledger with running balance (premium).
- **Admin dashboard** at *Sales → Business credit*: Overview, Accounts (detail with availability, limit history, invoices, ledger, record settlement, statement, events), Applications, Invoices, Settlements, Settings, and the Licence & billing card (14-day evaluation, buy from the admin, billing portal, self-update).
- **Storefront REST** under `/business-credit/my`: account and availability, apply / application / withdraw, invoices, pay links, statement, ledger.
- Free tier: accounts, limits with audit trail, Pay-on-Account handler and checker, invoices, manual settlements and allocation, ledger, statements, dashboard. Premium: Stripe pay links, reminders and dunning emails, late fees, auto-suspend, statement emails, CSV exports, storefront applications.
- MariaDB end-to-end suite covering the whole flow (application → approval → order on account → over-limit refusal → bank-transfer settlement → temporary limit and expiry → overdue, reminder, late fee and auto-suspend → reactivation with overdue hold → Stripe webhook with duplicate delivery → refund as credit note → CSV exports → statement balancing to the ledger).
