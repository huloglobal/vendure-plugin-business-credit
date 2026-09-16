# @huloglobal/vendure-plugin-business-credit

<p><img src="./logo.svg" width="56" height="56" alt=""></p>

Trade credit for Vendure B2B. A business customer applies for an account,
you approve a limit and payment terms, and from then on they choose **Pay on
account** at checkout: the order is placed and paid at once, an invoice with
a due date is raised against their account, and the money arrives later by
bank transfer, card (a Stripe pay link), direct debit or cheque. The plugin
keeps the ledger, sends the reminders, charges the late fees, suspends
accounts that stop paying, emails statements, and gives you one admin page
to run all of it.

**Plugin page & pricing:** https://huloglobal.com/vendure-plugins/business-credit/

## What it does

| Feature | What you get |
|---|---|
| **Credit applications** | A storefront form (`POST /business-credit/my/apply`) and an admin queue. Approve with a limit, terms and a note, or reject with a note; the applicant is emailed either way. Admins can also open an account directly for any customer. |
| **Accounts & limits** | One account per customer per channel with a credit limit, net terms, grace days, purchase-order requirement, company / VAT details and a billing email. Permanent and **temporary** limit changes (with an expiry) are written to a limit-change history, and every state change lands in an audit log. |
| **Pay on Account** | A `business-credit` payment handler and a `business-credit-eligibility` checker. The method is offered only when the signed-in customer has an active account with enough available credit and nothing overdue; paying settles the order immediately and issues the invoice. A Vendure refund becomes a credit note against that invoice. |
| **Invoices with net terms** | `INV-000042`-style numbering per channel, `dueAt = issued + terms`, open / part-paid / paid / overdue / written-off / void, PO number, late fees, pay-link reference. Customers see their own invoices under `/business-credit/my`. |
| **Settlements & allocation** | Record bank transfer, card, direct debit, cheque, cash, credit note or write-off. Money is allocated oldest-due-first (or exactly as you say); anything left over is held as credit on the account and applied to the next invoice. Refund a settlement, void or write off an invoice, add a fee. |
| **Prepaid funds** | Money held on the account *before* any invoice — an admin deposit (bank transfer, cheque, cash…) or a card top-up the customer pays from the storefront. Held funds raise `available` and settle every invoice automatically the moment it is issued, so an order placed on account against funds is paid at once. Withdraw funds back to the customer; an account with a zero limit can trade on funds alone. |
| **Stripe pay links** | A signed Stripe Checkout Session per invoice set, from the admin or from the storefront ("pay now"), a top-up session for funds, and a webhook (`POST /business-credit/stripe-webhook`) that records the card settlement exactly once. |
| **Statements & aging** | Opening balance, running lines, closing balance and a 1–30 / 31–60 / 61–90 / 90+ aging for any period; JSON and HTML for the admin and the customer; monthly statement emails. |
| **Dunning** | A daily pass that marks invoices overdue, sends reminders on a schedule relative to the due date, charges a monthly late fee, auto-suspends accounts past a threshold, applies held credit and emails statements. |
| **Admin dashboard** | *Sales → Business credit*: Overview (exposure, overdue, credit held, due in 7 days, aging, top exposures), Accounts (detail with invoices, ledger, record settlement, funds, statement, events), Applications, Invoices, Settlements, Settings, plus the Licence & billing card. |

## Install

```bash
yarn add @huloglobal/vendure-plugin-business-credit
```

```ts
import { BusinessCreditPlugin } from '@huloglobal/vendure-plugin-business-credit';

export const config: VendureConfig = {
    plugins: [
        BusinessCreditPlugin.init({
            publicBaseUrl: 'https://api.example.com',
            storefrontBaseUrl: 'https://shop.example.com',
            licenceKey: process.env.HULO_LICENCE_KEY_BUSINESS_CREDIT,
            stripeWebhookSecret: process.env.BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET,
            smtp: {
                host: 'smtp.example.com', port: 587,
                user: process.env.SMTP_USER!, pass: process.env.SMTP_PASSWORD!,
                from: 'accounts@example.com',
            },
            crons: { dailyAt: '07:00' },
        }),
    ],
};
```

| Option | Required | What it does |
|---|---|---|
| `publicBaseUrl` | yes | Public host of the Vendure server. Used for licence domain matching and as the last fallback for links in emails. |
| `storefrontBaseUrl` | no | Base URL of the storefront that the customer emails link to (`/account/credit`, `/account/credit/invoices/:id`). The per-channel setting *Storefront URL* overrides it. Falls back to `publicBaseUrl`. |
| `licenceKey` | no | Your licence key from huloglobal.com. Without one the plugin runs the 14-day evaluation and then drops to the free tier (see [Tiers](#tiers)). A key activated in the admin is stored in the database and used whenever this option is missing or invalid. |
| `smtp` | no | `{ host, port, user, pass, from }` for reminders, statements and decisions. Without it the `SMTP_SERVER / SMTP_PORT / SMTP_USER / SMTP_PASSWORD / SMTP_FROM` env vars are used; without either, emails are skipped and reported. |
| `stripeWebhookSecret` | no | Signing secret of the Stripe webhook endpoint that delivers to `/business-credit/stripe-webhook`. A per-channel `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>` env var overrides it. |
| `crons` | no | `{ enabled?, dailyAt? }`. The daily dunning pass runs at 07:00 server time on the **worker** process. `enabled: true` forces it onto the current process too (single-process installs); otherwise only the worker runs it. `dailyAt: 'HH:MM'` moves the time. The admin *Run now* button and `POST /business-credit/dunning/run` work on any process. |

**Admin UI:** add the extension to your `compileUiExtensions` call:

```ts
import { compileUiExtensions } from '@vendure/ui-devkit/compiler';
import { BusinessCreditPlugin } from '@huloglobal/vendure-plugin-business-credit';

compileUiExtensions({
    outputPath: path.join(__dirname, 'admin-ui'),
    extensions: [BusinessCreditPlugin.uiExtensions],
});
```

The page appears under *Sales → Business credit* for administrators with
`ReadCustomer`; write actions need `UpdateCustomer`.

**Payment method:** in the Vendure admin, *Settings → Payment methods → Add*,
one per channel:

- **Handler:** *Pay on Account (business credit)* (`business-credit`) — it has no arguments.
- **Eligibility checker:** *Business credit account eligibility* (`business-credit-eligibility`) — optional *Minimum order total (minor units)*, default 0.

Give it a code your storefront will use (the examples below use
`business-credit`). With the checker attached, Vendure lists the method in
`eligiblePaymentMethods` with `isEligible: false` and an `eligibilityMessage`
whenever the customer cannot pay on account, so the storefront can show why.

**Database:** the tables below are created on boot (MySQL / MariaDB /
PostgreSQL through the licence SDK's dialect adapter). No migration to run.
Every service creates them idempotently, so a multi-instance deployment is
fine.

## How credit works

Money is integer minor units throughout (`50000` = 500.00). Per account:

```
balance(invoice)  = amount + lateFee − paid            (never below 0)
exposure          = Σ balance over open | part_paid | overdue invoices
creditBalance     = Σ unallocated money from completed settlements
effectiveLimit    = temporary limit while it is unexpired, else the permanent limit
available         = max(0, effectiveLimit − exposure + creditBalance)
```

When a customer tries to pay on account the plugin decides in this order and
returns the first reason that applies (the storefront sees it as the
eligibility message or the declined payment's `errorMessage`):

1. `no_account` — no account in this channel.
2. `suspended` — the account is on hold.
3. `not_active` — pending or closed.
4. `currency_mismatch` — the order is not in the account's currency.
5. `po_required` — the account (or the channel) requires a purchase-order number and none was sent.
6. `overdue_hold` — any invoice is past due + grace; nothing further can be placed on account until it is settled.
7. `over_limit` — `order.totalWithTax` is more than `available`.

**Statuses.** `pending` (created but not yet approved), `active`,
`suspended` (manual, or automatic when an invoice is `autoSuspendAfterDays`
overdue — reactivate from the account page once the customer has paid) and
`closed` (only with zero exposure; a closed account cannot be reopened, but
the customer may apply again).

**Terms and grace.** `dueAt = issuedAt + termsDays`. Grace days do not move
the due date; they only delay the moment an invoice is *marked* overdue
(and therefore the overdue hold, reminders and the late fee). Days-overdue
counts are always measured from `dueAt`.

**Temporary limits.** *Adjust limit → temporary* with an expiry raises (or
lowers) the effective limit until that moment; the daily pass clears expired
ones and records an `expired` entry in the limit history, so the audit trail
shows what applied when.

**Purchase orders.** Tick *Require purchase order* on the channel or on the
account and the storefront must pass `purchaseOrder` in the
`addPaymentToOrder` metadata (an Order custom field `purchaseOrder` or
`poNumber` is also read). The PO is stored on the invoice, printed on the
statement and included in the invoice email.

## Settlements and allocation

`POST /business-credit/settlements` (or *Record settlement* on the account
page) takes `method`, `amountMinor`, an optional `reference`, `receivedAt`
and `note`, and either `allocations: [{ invoiceId, amountMinor }]` or
`"auto"`:

- **Automatic** allocation pays invoices oldest-due-first (`dueAt`, then id)
  until the money runs out.
- **Explicit** allocation is validated: only open invoices of that account,
  never more than an invoice's balance, never more than the settlement.
- Anything **unallocated** becomes credit on the account. It raises
  `available` immediately, and the daily pass (or
  `POST /business-credit/accounts/:id/apply-credit`) applies it to open
  invoices, oldest first, writing a net-zero pair of ledger rows so the
  invoice history stays complete.
- An invoice becomes `paid` when `paid ≥ amount + lateFee`, otherwise
  `part_paid` (or stays `overdue`).
- `credit_note` and `write_off` are settlement methods too, so a goodwill
  credit or a bad debt goes through the same allocation and shows up on the
  statement. A write-off must be allocated in full.
- **Refunding a settlement** (`POST /business-credit/settlements/:id/refund`)
  reverses the ledger only — unallocated credit first, then the invoice
  allocations proportionally — and winds the invoices' paid amounts back.
  The money itself leaves through your bank or the Stripe dashboard.
- **Refunding an order** in the Vendure admin calls the handler's
  `createRefund`, which records a credit note against the invoice. If the
  invoice was already paid, the excess becomes credit on the account.
- **Void** (nothing paid against it) reverses the charge; **write off**
  books the open balance as a `write_off` settlement.
- `providerRef` (the Stripe `payment_intent`) is unique: a settlement with a
  provider reference that already exists is returned as `duplicate: true`
  and nothing is written.

Ledger sign convention: `charge` and `fee` positive (the customer owes
more), `payment`, `credit_note` and `write_off` negative, `refund` positive,
`adjustment` either. The account balance is the plain sum, so statements are
a running total of the table.

## Prepaid funds

Funds are settlement money that is not (yet) allocated to an invoice: the
`unallocatedMinor` of completed settlements, summed per account. The plugin
already held such money as "credit on account"; in 0.2.0 it becomes a
first-class feature:

- **Deposit** — `POST /business-credit/accounts/:id/deposit` (or *Accounts →
  Funds → Record a deposit*) records money received with no invoice to pay:
  `{ method, amountMinor, reference?, receivedAt?, note? }`. `method` must
  be a real payment method (`bank_transfer`, `card`, `direct_debit`,
  `cheque`, `cash`, `other`; `credit_note` / `write_off` are refused with
  400 `invalid_method`). The deposit is applied at once to any open invoice,
  oldest first, and whatever remains is held. The response is the settlement
  plus `applied: { appliedMinor, allocations }`.
- **Card top-up** — the customer pays an arbitrary amount through Stripe
  Checkout: `POST /business-credit/my/top-up { amountMinor, successUrl?,
  cancelUrl? }` → `{ url, sessionId, amountMinor, currencyCode }` (premium
  `card_pay_links`, like pay links; 409 `stripe_not_configured` without a
  Stripe key in the channel, `card_settlements_disabled` when switched off,
  `account_closed` on a closed account). The admin can create the same link
  to send to the customer with `POST /business-credit/accounts/:id/top-up-link
  { amountMinor, successUrl?, cancelUrl? }`. The return URLs default to
  `<storefront>/account/credit?topup=success` / `?topup=cancelled`.
- **Automatic settlement** — the moment an invoice is issued (a new order
  paid on account, `invoice.issued`) the plugin applies held funds to it, so
  the invoice is `paid` immediately and the customer's `exposure` stays at
  zero. The ledger shows the usual net-zero `adjustment` + `payment` pair
  per invoice, the settlement's `allocations` grow, and
  `settlement.credit_applied` / `invoice.paid` (with `viaCredit: true`) are
  logged. This happens on the event bus right after the payment handler
  returns, so allow a moment before reading the invoice back.
- **Eligibility** — `available = limit − exposure + funds`, so funds count
  towards Pay-on-Account eligibility. An account with `creditLimitMinor: 0`
  and 200.00 of funds can place a 120.00 order (settled from the funds) but
  not a 300.00 one — a pure **prepaid** account, with no credit extended.
- **Withdraw** — `POST /business-credit/accounts/:id/withdraw { amountMinor,
  note? }` → `{ ok, withdrawnMinor, settlements }` books the return of funds
  on the ledger (as a settlement refund, most recent deposit first) and
  refuses more than is held with 409 `insufficient_funds { availableMinor }`.
  The money itself goes back through your bank or a Stripe refund.
- **Reading the balance** — `GET /business-credit/accounts/:id/funds` →
  `{ accountId, fundsHeldMinor }`; the customer sees it as
  `funds: { heldMinor, currencyCode }` on `GET /business-credit/my/account`
  and as `fundsHeldMinor` on `GET /business-credit/my/settlements`, which
  lists their deposits and top-ups. The dashboard's `creditBalanceHeldMinor`
  ("Funds held") is the total across accounts.

The daily pass still applies held funds to anything open (a safety net if
the event was missed), and `POST /business-credit/accounts/:id/apply-credit`
does it on demand.

## Stripe pay links + webhook

Card settlements use Stripe Checkout with no Stripe SDK. The plugin reads
the channel's Stripe secret key from the channel's existing Vendure Stripe
payment method (handler `stripe`, argument `apiKey`) — one key per channel,
in one place.

1. In Stripe, add a webhook endpoint at
   `https://<api>/business-credit/stripe-webhook` for the events
   **`checkout.session.completed`** and
   **`checkout.session.async_payment_succeeded`**.
2. Put the endpoint's signing secret in `stripeWebhookSecret`, or per channel
   in `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_<CHANNELCODE>` (channel code
   upper-cased, non-alphanumerics → `_`; the default channel is
   `BUSINESS_CREDIT_STRIPE_WEBHOOK_SECRET_DEFAULT_CHANNEL`). The env var wins.
3. Leave *Card settlements* on in the channel settings.

A pay link is a Checkout Session in `payment` mode with one line item per
invoice for its open balance and metadata
`{ business_credit: '1', invoiceIds: '12,13', accountId, channelId }`. The
admin creates one from an invoice
(`POST /business-credit/invoices/:id/pay-link`, more invoices of the same
account via `invoiceIds`); the customer creates their own from the
storefront (`POST /business-credit/my/invoices/pay-link`). Both answer
`{ url, sessionId, amountMinor, currencyCode, invoiceIds }` — redirect the
customer to `url`. The storefront route must send `successUrl` and
`cancelUrl`; the admin route defaults them to
`<storefront>/account/credit?paid=1&session={CHECKOUT_SESSION_ID}` and
`<storefront>/account/credit?cancelled=1`.

A **funds top-up** is a Checkout Session with a single line item and the
metadata `{ business_credit: '1', topup: '1', accountId, channelId,
amountMinor }` (and `client_reference_id: 'BC-<accountId>-TOPUP'`). The
same webhook handles it: the payment is recorded as a `card` settlement
with no allocations — held as funds — then applied to anything open, and
the outcome carries `topUp: true` with an empty `invoiceIds`.

The webhook verifies the signature against the raw body (timestamp
tolerance 300 s, never a fallback), ignores events that are not ours,
records a `card` settlement for `amount_total` allocated to the linked
invoices (or held as funds for a top-up), and answers
`{ handled, duplicate, settlementId, invoiceIds, topUp? }`.
Bad signatures get 400; an internal failure after a good signature gets
5xx so Stripe retries. Retries of the same `payment_intent` are duplicates
and book nothing. The plugin registers its own raw-body middleware for
this route, so nothing else is needed in your config.

## Dunning, late fees, auto-suspend, statements

The daily pass (`DunningCron`, 07:00 on the worker, or *Settings → Run
dunning now*, or `POST /business-credit/dunning/run`) does, per channel:

1. **Expire temporary limits** whose `expiresAt` has passed.
2. **Mark overdue** every `open` / `part_paid` invoice with
   `dueAt + graceDays < now` (account grace days override the channel's).
3. **Reminders** (premium) per the channel's *Reminder schedule* — days
   relative to the due date, negative before, `0` on the day, positive
   after; default `-3, 0, 7, 14, 30`. Each schedule day is sent once per
   invoice (`remindersSent`). If several days are due at once (the cron
   was down, the invoice was back-dated) only the latest is sent and the
   earlier ones are marked as sent, so a customer never gets a burst. A
   "before" reminder that would fall before the invoice was issued is
   skipped. Kinds: `reminder_before`, `reminder_due`, `reminder_overdue`.
4. **Late fees** (premium) when *Late fee % per month* is set: once an
   invoice is overdue by more than *Late fee grace days*, and at least 30
   days since the due date (or since the last fee), the plugin adds
   `round(balance × pct / 100 × days / 30)` as a `fee` ledger row and to
   the invoice's `lateFeeMinor`, where `days` counts from the due date (or
   the last fee) to today. So at 2 % a 400.00 invoice 40 days overdue is
   charged 10.67, and nothing more until 30 days later.
5. **Auto-suspend** (premium) when *Auto-suspend after days* is set: an
   active account with any invoice that many days past due is suspended
   with a hold reason naming the invoice, and the `suspended` email goes
   out. Reactivate from the account page once they have paid; the overdue
   hold still blocks new orders until the invoice is actually settled.
6. **Apply held credit** on accounts with unallocated money and open
   invoices.
7. **Statement emails** (premium) on the channel's *Statement day* of the
   month, for the previous calendar month, to every active or suspended
   account with activity — once per account per month.

The run returns a report (`scanned`, `markedOverdue`, `remindersSent`,
`feesApplied`, `suspended`, `tempLimitsExpired`, `statementsSent`,
`creditApplied`, `errors`, `errorDetails`, and `skipped` counts for premium
steps on the free tier). `GET /business-credit/dunning/status` shows the
SMTP state, whether the cron runs on this process, when it next runs and
the last report.

Statements (`GET /business-credit/accounts/:id/statement?from&to`, `.html`
for the rendered page, and `GET /business-credit/my/statement` for the
customer) cover any period; without one, the previous calendar month.

## Emails and SMTP

Ten kinds, all plain text wrapped in a small branded HTML shell (business
name header, call-to-action button, footer):

| Kind | Sent when |
|---|---|
| `application_received` | An application is submitted (plus a summary to the channel's *Notify email*). |
| `application_approved` / `application_rejected` | An admin decides. |
| `invoice_issued` | An order is paid on account. |
| `settlement_received` | A bank transfer, card, direct debit, cheque or cash settlement is recorded (not credit notes or write-offs). |
| `reminder_before` / `reminder_due` / `reminder_overdue` | The dunning schedule. |
| `suspended` | Auto-suspend, or a manual suspension from the admin. |
| `statement` | The monthly statement. |

Recipient: the account's *Billing email*, else the customer's email. Sender
name: the channel's *Business name*; reply-to: the channel's *Reply-to*.
Every email links to the storefront (`<storefront>/account/credit` and
`<storefront>/account/credit/invoices/:id`) — make sure your storefront
serves those routes, or set *Storefront URL* per channel to wherever your
account area lives. *Settings → Preview* renders any kind with sample data;
*Send test* delivers it to an address of your choice.

SMTP comes from the `smtp` option, else `SMTP_SERVER`, `SMTP_PORT`
(default 587; 465 = implicit TLS), `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`.
Sending never throws: a failure is logged, counted in the dunning report and
never blocks a settlement or an order.

Hosts that want their own templates can subscribe to `BusinessCreditEvent`
on Vendure's `EventBus` (`type` is `application.received`,
`application.approved`, `application.rejected`, `invoice.issued`,
`account.suspended`, `account.reactivated`, `account.limit_changed`,
`settlement.recorded`, …; `payload` carries the customer email, name,
invoice number, amounts and due date).

## Tiers

**Free:** accounts, credit limits with the audit trail, the Pay-on-Account
handler and eligibility checker, invoices, manual settlements with
allocation, the ledger, statements (view), the admin dashboard.

**Licensed (or the 14-day evaluation):** card pay links (Stripe), reminders
and dunning emails, late fees, auto-suspend, statement emails, CSV exports,
credit applications from the storefront.

On the free tier a locked action answers HTTP 402
`{ error: 'licence_required', feature }` (the admin UI shows a lock hint),
the daily pass counts what it would have done under `skipped`, and
`GET /business-credit/my/account` reports `canApply: false`. Admins can
still create applications and accounts on a customer's behalf.

## REST reference

All routes are under `/business-credit`. Admin routes need a session with
`ReadCustomer` (reads) or `UpdateCustomer` (writes) and answer
`403 { error: 'forbidden' }` otherwise; the licence routes need
`ReadOrder` / `UpdateOrder`. Storefront routes under `/business-credit/my`
need a signed-in customer (`401 { error: 'unauthenticated' }`) and are
scoped to that customer in the request's channel. Errors are
`{ error: '<code>', message, ...extra }` with a meaningful status (400
validation, 402 licence, 404 not found, 409 conflict, 502 Stripe). Bodies
and responses are JSON; `channelId` defaults to the request's channel and
accepts `all` on listings.

### Admin — accounts

| Method | Path | Body / query → response |
|---|---|---|
| GET | `dashboard?channelId=` | `{ accountsByStatus, totalAccounts, totalExposureMinor, totalOverdueMinor, creditBalanceHeldMinor, dueIn7Days: { count, amountMinor }, openInvoiceCount, overdueInvoiceCount, pendingApplications, aging: { current, d1_30, d31_60, d61_90, d90plus }, topExposures: [...], currencyCode }` |
| GET | `config?channelId=` | `{ premium, config }` — see the config fields below; `channelId=all` → `{ premium, configs: [...] }` |
| POST | `config` | `{ channelId?, ...patch }` → `{ config }` |
| GET | `accounts?channelId&status&search&overdueOnly&page&pageSize` | `{ items: AccountRow[], total, page, pageSize }` — each row carries `exposureMinor, creditBalanceMinor, effectiveLimitMinor, availableMinor, overdueMinor, oldestOverdueDays, openInvoiceCount, customerName, customerEmail` |
| POST | `accounts` | `{ customerId, channelId?, creditLimitMinor?, termsDays?, graceDays?, requirePurchaseOrder?, currencyCode?, companyName?, companyNumber?, vatNumber?, billingEmail?, notes?, status? }` → 201 `{ account }` (409 `no_customer` / `account_exists`) |
| GET | `accounts/:id` | `{ account, availability, events, limitHistory, premium }` |
| POST | `accounts/:id` | `{ termsDays?, graceDays?, requirePurchaseOrder?, currencyCode?, companyName?, companyNumber?, vatNumber?, billingEmail?, notes? }` → `{ account }` |
| POST | `accounts/:id/status` | `{ status: 'active' \| 'suspended' \| 'closed', reason? }` → `{ account }` (409 `exposure_outstanding` when closing with open invoices) |
| POST | `accounts/:id/limit` | `{ newLimitMinor, kind: 'permanent' \| 'temporary', expiresAt?, reason? }` → `{ account }` (400 `bad_expiry`) |
| GET | `accounts/:id/limit-history` | `{ items: [{ oldLimitMinor, newLimitMinor, kind: 'permanent' \| 'temporary' \| 'expired', expiresAt, reason, actorName, createdAt }] }` |
| GET | `accounts/:id/events?limit=` | `{ items: [{ type, payload, actorName, createdAt }] }` |
| GET | `applications?channelId&status&page&pageSize` | `{ items: ApplicationRow[], total, page, pageSize }` (pending first) |
| POST | `applications` | `{ customerId? \| email, companyName, companyNumber?, vatNumber?, contactName?, phone?, website?, requestedLimitMinor?, requestedTermsDays?, tradingSince?, tradeReferences?, message? }` → 201 `{ application }` |
| POST | `applications/:id/approve` | `{ creditLimitMinor, termsDays?, note? }` → `{ application, account }` (409 `no_customer` if nobody has registered with that email yet) |
| POST | `applications/:id/reject` | `{ note? }` → `{ application }` |
| GET | `customers/search?q=&channelId=` | `{ items: [{ id, name, emailAddress, hasAccount, accountId, accountStatus }] }` |

`availability` is `{ accountId, status, currencyCode, creditLimitMinor, effectiveLimitMinor, tempLimitMinor, tempLimitExpiresAt, exposureMinor, creditBalanceMinor, availableMinor, overdueMinor, oldestOverdueDays, overdueHold, termsDays, graceDays, requirePurchaseOrder }`.

### Admin — invoices, settlements, statements

| Method | Path | Body / query → response |
|---|---|---|
| GET | `invoices?accountId&channelId&customerId&status&overdueOnly&search&page&pageSize` | `{ items: InvoiceRow[], total, page, pageSize, premium }` — `status` is one of the six statuses or `open_any` |
| GET | `invoices/:id` | `{ invoice, ledger, settlements }` |
| POST | `invoices/:id/write-off` | `{ note? }` → `{ ok, invoice }` |
| POST | `invoices/:id/void` | `{ note? }` → `{ ok, invoice }` (409 `invoice_has_payments`) |
| POST | `invoices/:id/fee` | `{ amountMinor, note? }` → `{ ok, invoice }` |
| POST | `invoices/:id/pay-link` | `{ successUrl?, cancelUrl?, invoiceIds? }` → `{ ok, url, sessionId, amountMinor, currencyCode, invoiceIds }` (premium) |
| GET | `settlements?accountId&channelId&method&status&page&pageSize` | `{ items: SettlementRow[], total, page, pageSize }` |
| POST | `settlements` | `{ accountId, method, amountMinor, reference?, providerRef?, receivedAt?, allocations?: [{ invoiceId, amountMinor }] \| 'auto', note? }` → 201 `{ ok, settlement, duplicate, paidInvoiceIds }` (200 when `duplicate`) |
| POST | `settlements/:id/refund` | `{ amountMinor, note? }` → `{ ok, settlement }` |
| POST | `accounts/:id/apply-credit` | → `{ ok, appliedMinor, allocations }` |
| POST | `accounts/:id/deposit` | `{ method, amountMinor, reference?, receivedAt?, note? }` → 201 `{ ok, settlement, duplicate, paidInvoiceIds, applied: { appliedMinor, allocations } }` — money held as funds and applied to open invoices (400 `invalid_method` for `credit_note` / `write_off`) |
| POST | `accounts/:id/withdraw` | `{ amountMinor, note? }` → `{ ok, withdrawnMinor, settlements }` (409 `insufficient_funds { availableMinor }`) |
| POST | `accounts/:id/top-up-link` | `{ amountMinor, successUrl?, cancelUrl? }` → `{ ok, url, sessionId, amountMinor, currencyCode }` — Stripe Checkout link that adds funds (premium; 409 `stripe_not_configured`) |
| GET | `accounts/:id/funds` | `{ accountId, fundsHeldMinor }` |
| GET | `accounts/:id/ledger?page&pageSize` | `{ items: LedgerRow[], total, page, pageSize, balanceMinor }` |
| GET | `accounts/:id/statement?from&to` | `{ account, from, to, openingBalanceMinor, lines: [{ date, type, reference, description, debitMinor, creditMinor, balanceMinor, invoiceId, settlementId }], closingBalanceMinor, totals: { debitMinor, creditMinor }, aging, openInvoices, currencyCode, generatedAt }` |
| GET | `accounts/:id/statement.html?from&to` | the rendered statement (`text/html`) |
| GET | `export/invoices.csv` · `export/settlements.csv` · `export/ledger.csv?accountId=` | CSV download, same filters as the listings (premium) |
| POST | `stripe-webhook` | Stripe (signed, public) → `{ handled, duplicate?, settlementId?, invoiceIds?, topUp?, reason? }` |

`InvoiceRow` is `{ id, accountId, channelId, customerId, orderId, orderCode, invoiceNumber, currencyCode, amountMinor, paidMinor, lateFeeMinor, balanceMinor, status, issuedAt, dueAt, paidAt, daysOverdue, purchaseOrder, remindersSent, lastReminderAt, lastFeeAppliedAt, payLinkRef, notes, createdAt, updatedAt, companyName?, customerName?, customerEmail? }`.
`SettlementRow` is `{ id, accountId, channelId, method, status, amountMinor, currencyCode, reference, providerRef, receivedAt, allocations: [{ invoiceId, amountMinor, refundedMinor? }], unallocatedMinor, refundedMinor, note, actorName, createdAt, updatedAt }`.
`LedgerRow` is `{ id, kind, amountMinor, currencyCode, invoiceId, invoiceNumber, orderCode, settlementId, settlementMethod, orderId, reference, note, actorName, createdAt }`.

### Admin — dunning, plugin, licence

| Method | Path | Body / query → response |
|---|---|---|
| GET | `dunning/status` | `{ premium, smtp: { configured, host, from, source }, kinds, running, runsOnThisProcess, nextRunAt, lastReport }` |
| POST | `dunning/run` | `{ now? }` → the report (409 `already_running`) |
| GET | `dunning/preview?kind=&channelId=` | `{ kind, subject, text, html }` |
| POST | `dunning/test-email` | `{ kind, to, channelId? }` → `{ ok, reason? }` |
| GET | `meta` · `settings` | version, update status, licence tier; effective options with secrets redacted |
| POST | `licence/activate` · `licence/deactivate` · `licence/purchase-link` · `licence/portal-link`, GET `licence/claim-status` | licence lifecycle used by the admin card |
| POST | `update/run` | `{ version? }` — one-click self-update of the plugin package |

### Storefront — `/business-credit/my`

| Method | Path | Body / query → response |
|---|---|---|
| GET | `account` | `{ account, availability, funds: { heldMinor, currencyCode }, canApply, pendingApplication }` — `account` is `null` without one; otherwise `{ id, accountRef, status, currencyCode, creditLimitMinor, effectiveLimitMinor, tempLimitExpiresAt, termsDays, requirePurchaseOrder, companyName, companyNumber, vatNumber, billingEmail, holdReason, approvedAt, suspendedAt, createdAt }` |
| POST | `apply` | `{ companyName, companyNumber?, vatNumber?, contactName?, phone?, website?, requestedLimitMinor?, requestedTermsDays?, tradingSince?, tradeReferences?, message? }` → 201 `{ application }` (402 without a licence, 403 `applications_disabled`, 409 `account_exists` / `application_pending`) |
| GET | `application` | `{ application }` — the latest, or `null` |
| POST | `application/withdraw` | `{ id? }` → `{ application }` |
| GET | `invoices?status&page&pageSize` | `{ items, total, page, pageSize, cardPayLinks }` (`{ account: null, items: [] }` without an account) |
| GET | `invoices/:id` | `{ invoice, ledger, settlements, cardPayLinks }` — admin-only fields stripped; 404 for another customer's invoice |
| POST | `invoices/pay-link` | `{ invoiceIds, successUrl, cancelUrl }` → `{ ok, url, sessionId, amountMinor, currencyCode, invoiceIds }` (premium) |
| POST | `top-up` | `{ amountMinor, successUrl?, cancelUrl? }` → `{ ok, url, sessionId, amountMinor, currencyCode }` — Stripe Checkout that adds prepaid funds (premium; 404 `no_account`, 409 `stripe_not_configured`) |
| GET | `settlements?page&pageSize` | `{ items, total, page, pageSize, fundsHeldMinor }` — the customer's payments, deposits and top-ups (admin-only fields stripped) |
| GET | `statement?from&to&format=html` | the statement (JSON, or the rendered page) |
| GET | `ledger?page&pageSize` | `{ items, total, page, pageSize, balanceMinor }` |

### Channel config fields

`currencyCode`, `defaultTermsDays` (30), `defaultLimitMinor` (0),
`graceDays` (0), `invoicePrefix` (`INV-`), `statementDay` (1–28, default 1),
`statementEmails` (off), `reminderSchedule` (`[-3, 0, 7, 14, 30]`; array or
comma list), `autoSuspendAfterDays` (null = never), `lateFeePercentMonthly`
(null = none), `lateFeeGraceDays` (0), `requirePurchaseOrder` (off),
`allowStorefrontApplications` (on), `cardSettlements` (on),
`remittanceText`, `businessName`, `notifyEmail`, `replyTo`,
`storefrontBaseUrl`, `emailFooter`.

## Storefront integration

The Shop API needs nothing new: a signed-in customer's session token works
on the REST routes exactly as it does on `/shop-api`. The examples use
`fetch` with a bearer token; with cookie sessions send `credentials: 'include'`
instead.

**Show the credit position** on the account page and at checkout:

```ts
const res = await fetch(`${API}/business-credit/my/account`, { headers: { authorization: `Bearer ${token}` } });
const { account, availability, funds, canApply, pendingApplication } = await res.json();
if (account) {
    // "Credit available: £3,800.00 of £5,000.00 · 30-day terms"
    // availability.availableMinor / availability.effectiveLimitMinor / account.termsDays
    // funds.heldMinor → "Funds on account: £200.00" (counts towards availableMinor)
    // account.status === 'suspended' → show account.holdReason
    // availability.overdueHold → "settle your overdue invoices to order on account"
} else if (canApply) {
    // link to your application form → POST /business-credit/my/apply
}
```

**Pay on account** — the method appears in `eligiblePaymentMethods` like
any other; show `eligibilityMessage` when it is not eligible. Send the
customer's purchase-order number in the metadata:

```graphql
mutation PayOnAccount($po: String) {
    addPaymentToOrder(input: { method: "business-credit", metadata: { purchaseOrder: $po } }) {
        ... on Order { id code state payments { id state metadata } }
        ... on PaymentDeclinedError { errorCode message paymentErrorMessage }
        ... on IneligiblePaymentMethodError { errorCode message eligibilityCheckerMessage }
        ... on ErrorResult { errorCode message }
    }
}
```

On success the order is `PaymentSettled` — treat it as paid and fulfil as
usual. A decline leaves the order in `ArrangingPayment` with the reason in
`paymentErrorMessage` (and `payment.metadata.public.reason`), so offer the
other methods.

**Confirmation page** — the payment's public metadata carries what the
customer needs to see (Vendure exposes only `metadata.public` to the Shop
API):

```ts
const p = order.payments.find(p => p.method === 'business-credit');
const inv = p?.metadata?.public;
// inv.invoiceNumber   "INV-000042"
// inv.dueAt           ISO date the invoice is due
// inv.termsDays       30
// inv.amountMinor / inv.currencyCode
// inv.accountRef      "BC-000007"
// inv.purchaseOrder   what you sent, or null
// inv.remittanceText  the channel's bank details / how-to-pay text
```

**Invoices and pay links** on the account page:

```ts
const { items } = await (await fetch(`${API}/business-credit/my/invoices?status=open_any`, { headers })).json();
// list items: invoiceNumber, dueAt, balanceMinor, daysOverdue, status

// "Pay now" (card, premium): one link for one or more open invoices
const link = await (await fetch(`${API}/business-credit/my/invoices/pay-link`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
        invoiceIds: selected.map(i => i.id),
        successUrl: `${SHOP}/account/credit?paid=1&session={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${SHOP}/account/credit?cancelled=1`,
    }),
})).json();
window.location.href = link.url;
// After Stripe redirects back, re-fetch the invoices: the webhook has marked them paid.
```

**Top up funds** (card, premium) — the customer pays an amount in advance;
the webhook holds it as funds and every later order on account settles from
it immediately:

```ts
const topUp = await (await fetch(`${API}/business-credit/my/top-up`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ amountMinor: 20000, successUrl: `${SHOP}/account/credit?topup=success`, cancelUrl: `${SHOP}/account/credit?topup=cancelled` }),
})).json();
window.location.href = topUp.url;
// Back from Stripe: GET /business-credit/my/account → funds.heldMinor is up by the amount,
// GET /business-credit/my/settlements lists the top-up (method 'card') with fundsHeldMinor.
```

Serve `/account/credit` and `/account/credit/invoices/:id` (or point
*Storefront URL* at your equivalents) — the reminder and statement emails
link there. `GET /business-credit/my/statement?format=html` gives you a
ready-made statement page if you would rather embed it than build one.

## Database tables

| Table | Holds |
|---|---|
| `business_credit_config` | One row per channel: terms, limits, invoice prefix and sequence, reminder schedule, fees, suspend threshold, statement day, emails, branding. |
| `business_credit_account` | The credit account (customer, status, limits, terms, company details, hold reason, `accountRef` like `BC-000007`). |
| `business_credit_application` | Applications with their decision. |
| `business_credit_limit_change` | Every permanent / temporary / expired limit change with actor and reason. |
| `business_credit_invoice` | Invoices with amounts, fees, payments, status, PO, reminders sent, pay-link reference. |
| `business_credit_ledger` | The signed money movements (`charge`, `payment`, `credit_note`, `write_off`, `fee`, `adjustment`, `refund`). |
| `business_credit_settlement` | Money in, its allocations and unallocated remainder, provider reference. |
| `business_credit_event` | The audit log (`account.created`, `account.limit_changed`, `application.approved`, `invoice.issued`, `settlement.recorded`, `invoice.overdue`, `reminder.sent`, `fee.applied`, `account.suspended`, …). |

Vendure's own tables are only read (`customer`, `channel`, `payment_method`).
Dates are `DATETIME(3)` in UTC; money is `BIGINT` minor units.

## Licence & billing

Without a key the plugin runs a 14-day evaluation with every feature on,
then continues in the free tier. Buy a licence from *Sales → Business credit
→ Licence & billing* (the key installs itself when the purchase completes
and is stored in the database), paste a key you already have into the same
card (`POST /business-credit/licence/activate`), or pass it as the
`licenceKey` option. The card also opens the billing portal for
subscription licences. Pricing is on the plugin page:
https://huloglobal.com/vendure-plugins/business-credit/

The plugin checks the npm registry daily and shows an update banner with a
one-click update; it never phones home with customer data.

## FAQ

**Does paying on account place the order immediately?** Yes. The payment is
returned *Settled*, the order goes to `PaymentSettled`, and your usual
fulfilment runs. The invoice is what the customer owes you; the order is
done.

**What happens when the customer refunds or you cancel an on-account
order?** Refund it in the Vendure admin as usual. The handler records a
credit note against the invoice; if the invoice was already paid, the excess
becomes credit on the account and is applied to their next invoice (or you
refund the settlement).

**Can a customer with an overdue invoice still order?** Not on account —
the overdue hold blocks it until the invoice is settled (or written off).
They can still use your other payment methods.

**Why is a suspended account still blocked after I reactivate it?**
Reactivation lifts the suspension; the overdue hold lifts when the invoice
is paid. Record the settlement (or the webhook does) and the next order goes
through.

**Multiple channels?** Everything is per channel: config, accounts,
invoice numbering, the payment method, the Stripe key and webhook secret.
A customer can have one account per channel.

**Postgres?** Yes — the SQL is written once and translated by the licence
SDK's dialect adapter, the same way the other HULO plugins work.

**Does it need the worker?** The daily pass runs on the worker by default.
On a single-process install set `crons: { enabled: true }`; you can always
run it by hand from the admin.

**Can I send my own emails?** Leave SMTP unconfigured (the plugin then
skips its emails and says so in the report) and subscribe to
`BusinessCreditEvent` on the `EventBus`.

## Licence

AGPL-3.0-or-later. Commercial licences: https://huloglobal.com/vendure-plugins/business-credit/
