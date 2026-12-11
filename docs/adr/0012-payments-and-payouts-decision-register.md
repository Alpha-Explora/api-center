---
title: Payments and payouts decision register
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [apps/payments/src, docs/adr/0008-project-payouts-through-resolved-merchant-accounts.md, docs/adr/0009-project-child-accounts-through-hosted-id-check.md, docs/adr/0010-provider-neutral-boundaries.md]
---
# Payments and payouts decision register

## Context

The payments runtime (`apps/payments`) recorded its non-obvious decisions in code comments. [ADR-0011](0011-no-prose-comments.md) removes prose comments from code, so those decisions live here. Each entry states what the code does and why.

## Decision

### Identity and IDs

- The gateway signs who a request acts for in `X-APICenter-Context` (audience `apicenter-runtime:payments`). The older unsigned `X-APICenter-*` identity headers let anyone holding the runtime token name any project. They are accepted only while the runtime has no verification keys, and when both are sent they must match.
- APICenter mints every public payment ID (`${prefix}_` + 26 lowercase Crockford base32 characters, 130 random bits). The provider's ID is stored beside it in `resource_owners.provider_resource_id`, is set once, is used only to call the provider, and is never returned. Lookups by provider ID or by provider reference number resolve without a caller context, so only the signature-verified webhook path and the runtime's own provider reads may use them. A caller-chosen `reference_id` is never used to resolve a webhook source.
- Another project's payee, allocation or payout answers 404, exactly like a missing one.

### Errors

- Only APICenter errors are returned as they are. A provider's codes, messages and bodies are logged and never returned. Any other error is a defect: callers get the neutral code and its message stays in the log.
- No response from PayMongo, or a body that is not JSON, says nothing about what PayMongo did. Callers classify by the provider's HTTP status, so either case is an unknown outcome for anything that moves money, never a rejection.

### Webhooks and the event outbox

- A signature-verified webhook is committed as one transaction: the receipt, the owner-record changes and the outbox event. A provider event ID already received changes nothing. Receipts are unique per environment (`provider_mode`). A reused event ID with different content is caught by the body hash. An outbox row without a receipt means the receipt was purged after the event was queued.
- The signed-timestamp window covers PayMongo's retry span: it retries for hours, the dashboard resends events for two weeks, and its docs do not say whether a retry is re-signed. Replays inside the window are stopped by the permanent event-ID receipts.
- PayMongo's sandbox identity events report `livemode=true` even on test-signed deliveries.
- Statuses that mean money moved are terminal. A write that would replace them (a stale provider read, a late failure, a cancel racing a payment) is skipped. `unlessCurrentStatus` is checked under a row lock inside the webhook's transaction.
- When a status was read before the transaction, a `payment.paid` applied since then wins.
- A link payment's `payment_intent_id` belongs to PayMongo. It is matched only on the PayMongo reference number saved when the link was created, so a link without that reference is refused.
- A refund APICenter has no record of (made in the PayMongo dashboard, or confirmed before the refund request saved its own record) is stored under a new APICenter ID. Once it succeeds it is applied to the payout ledger. If the refund webhook stores a refund between the provider call and the request's own save, the request answers with the stored record.
- A paid checkout that cannot be described completely is recorded as paid and flagged for reconciliation, instead of queueing an event the publisher would reject.
- Events are queued in the same transaction as the state change. The scheduled dispatcher claims bounded batches and reads the queue statistics. A request publishes only the event it just queued, found by outbox key: it never claims other rows and never reads statistics. Anything it cannot publish stays for the scheduled job. Replay re-publishes a committed snapshot under its original event ID.
- Each destination's Pub/Sub subscription filters on an event attribute. The Pub/Sub client loads on first use, so runtimes without a topic never load it.

### Provider resources

- Payment success takes precedence over a checkout session's lifecycle status.
- A failed attempt sends PayMongo's intent back to `awaiting_payment_method` with `last_payment_error`. APICenter reports that as `failed` with a neutral reason. An intent that already succeeded keeps its status.
- Wallet payments create the intent, the payment method and the attachment in one call, each step with its own idempotency key. A retried request repeats each step once and returns the same redirect.
- PayMongo describes a link only as `active` or `archived`. Paid state comes from webhooks. Fields PayMongo leaves out are omitted, so merging a response never erases a stored value. Metadata values must be strings. APICenter's reference is set last, so a caller cannot replace it.
- Lists whose body has always been a plain array keep it. The next-page cursor travels in `X-Next-Cursor`, and `limit` is 1–200 (default 100).
- A child merchant account is addressed with PayMongo's `Account-ID` header.

### Linked accounts

- PayMongo is never called while the project lock (a database transaction) is held. Each step reads the record, calls the provider outside the lock, then takes the lock only to record the result if the record is still in the state the call was made for. Every provider write is keyed by the record, and the reference and dispatch claim are committed before PayMongo is contacted.
- In the deployed test environment, PayMongo's test mode has no consumer identity check and no payout wallet. The identity check is simulated: it passes once a verification link is issued, activation attaches a simulated wallet, and the events the provider would send are queued and applied after each step. The Accounts sandbox returns a shared static reference, so repeating a test create cannot create another merchant.

### Payouts

- Payee shares (allocations) are validated before the provider call, so a bad allocation never leaves a payment behind. They are stored awaiting payment, held when the payment's paid webhook arrives, and cancelled or clawed back when it is refunded. A payment link can be paid many times, so its shares are templates copied per payment. A payee has at most one share per intent or checkout, and repeated creates return the stored shares.
- A refund confirmed before its payment's paid webhook is applied when the shares are held.
- A full refund cancels a share that has not left. Anything else (a partial refund, or a share already pooled or paid) becomes a clawback against later earnings. The payee's part is their proportion of the refund, rounded down. A cancelled share was never paid, so clawbacks taken from it no longer apply.
- One share fits in one InstaPay transfer. A pool larger than InstaPay's per-transfer limit is paid across runs: whole allocations, oldest first. Every adjustment is always included, so clawbacks are never deferred. The fee comes out of `net` only when the payee bears it, and the wallet always pays the net amount plus PayMongo's fee.
- A payee's policy combines a weekly schedule, payouts on release (immediately or above a threshold) and on-demand cash-out. Slots are in Asia/Manila (UTC+8, no daylight saving time).
- The ledger's transitions are pure tables shared by the Postgres store, the in-memory store (mock mode and unit tests) and the executor. A database spec runs the Postgres store against the same behaviours.
- Exactly once: allocations are pooled before any provider call, and the attempt (with its reference number) is recorded before the call. An outcome that does not prove refusal leaves the payout `unknown`. An unknown payout is never submitted again; only the provider's answer (by lookup) or an operator can settle it.
- PayMongo has no idempotency key for transfers. Every transfer is a batch of one (`POST /v2/batch_transfers`). A 4xx (including 429) proves refusal, except 408 and 409; anything else is unknown. Lookups page back through batches (newest first) until one is older than the search window, so a busy wallet's transfer is still found.
- PayMongo keeps only alphanumerics in a reference, so a payout's reference is the uppercase hex part of its ID.
- Pooling is one transaction serialized on the payee row. Payees are locked before their shares, the same order refunds use, so a refund and a payout run cannot deadlock. The destination hold and the cash-out daily cap are rechecked under that lock. The spend is taken before the transfer, so a later failure never lets another pool count the same float twice. A payout is always sent to the destination stored with it.
- IDs for copied rows are made in the application, so the copy works wherever `pgcrypto` lives.
- A transfer PayMongo has no record of, or still reports pending after the limit (PESONet takes up to a banking day), goes to an operator. A draft never submitted after the limit was left by a crash; nothing was sent, so its shares are freed. A submitting payout whose outcome was never recorded becomes unknown.
- `schedule` runs hourly: it settles open transfers, pays every due pool, then publishes queued events. `reconcile` runs every few minutes, only settles and publishes, and never submits. A whole run isolates each account and each pool: one failure is logged and reported, and the job still fails so it is noticed. A run scoped to one payee (a cash-out or a release) fails as a whole. A release that makes a pool due pays it after answering.
- PayMongo's transfer callback body is never trusted: its token only names the payout to look up. Unknown tokens are acknowledged so PayMongo stops retrying.
- Today every project resolves to the parent merchant account. A project moves to its own child account when a `project_merchant_accounts` row with an effective time is added, and one module is the only reader of that table ([ADR-0008](0008-project-payouts-through-resolved-merchant-accounts.md)).
- Features that are not available yet are shown in the console as "coming soon", with the reason the runtime reports, instead of being hidden or failing when used. No payout is scheduled while sending payouts is unavailable.
- In the deployed test environment payouts are simulated: nothing reaches the provider, and every transfer succeeds at once. The mover is stateless, because test runtimes restart and scale: a transfer ID is derived from the payout's reference. A test merchant account without a wallet pays from a simulated wallet holding ₱1,000,000.

### Code boundary

- Values read before validation (PayMongo answers, webhook bodies, request bodies, query rows) are typed `Unchecked`. Each field is checked where it is used, and the name keeps that boundary visible and searchable.

## Consequences

Changing one of these behaviours means writing a superseding ADR and changing the code in the same pull request.
