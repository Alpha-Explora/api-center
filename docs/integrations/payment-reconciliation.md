---
title: "Payment reconciliation"
status: canonical
authority: operational
owner: platform-operators
audience: [operators, engineers]
last_verified: "unverified"
verification: unverified
sources: ["packages/contracts/src/index.ts","apps/payments/src/server.ts"]
---
# Payment reconciliation

APICenter processes team payments through one APICenter-owned PayMongo merchant account. PayMongo settles that account; it does not split settlement by APICenter project. Teams therefore use APICenter's project records and the operator export to attribute activity and calculate their internal payout or chargeback.

## List a project's records

Give a payment key the `payments:read` scope and call `GET /api/v1/payments/records`. The endpoint only returns rows for the key's registered project and environment. It supports `type`, `status`, `createdAfter`, `createdBefore`, `limit` (50 by default, at most 200), and `cursor`. `createdAfter` is inclusive; `createdBefore` is exclusive. Follow `nextCursor` until it is absent. Amounts are integer minor units represented as decimal strings, preserving PostgreSQL `bigint` precision.

For example:

```http
GET /api/v1/payments/records?type=payment&createdAfter=2026-10-01T00%3A00%3A00Z&limit=200
Authorization: Bearer apic_...
```

## Monthly CSV

Choose Payouts and then Monthly payment records in the project environment. A project administrator can export payments and refunds by creation month in Asia/Manila. A signed-in platform operator with project management access also receives provider and merchant identifiers. The console audits each request. The snapshot refuses months over 10,000 records. The existing project records API remains paginated.

Project codes apply to every application in a project. The registry allocates a globally unique uppercase code, adding a suffix for duplicate slugs. An authorized database operator can use shared_payment.change_unused_code before the first recorded resource or pinned route. A rename leaves the code intact. New checkouts carry a code and a stable operation digest in reference_number. Verify label visibility with the provider. Match by verified provider payment ID, environment and merchant. Keep the consumer reference separate.

Amounts are integer minor units. Keep transaction rows separate from journal totals. The journal groups by effective month. The report is provisional until reconciled. Save a copy with the provider evidence for each close.

## Settlement review

Migration 20261214000100 precedes deployment. It backfills project codes and creates empty controls. The payments runtime has read-only access to the finance tables. No live sending approval or settlement credit is seeded.

Normalize evidence to one row per economic event in shared_payment.finance_imports. Use a stable source_id across overlapping reports, the actual provider_payment_id, environment, merchant_account_id, kind, positive amount, PHP currency, effective_at and evidence reference. A settlement credits gross principal. Enter actual fees separately. Preserve the original file outside the database in restricted storage. Keep unmatched or ambiguous rows pending. Do not infer a settlement from a paid payment.

Use distinct authorized database logins with column-limited insert rights excluding requested_by for preparation and execute access to shared_payment.approve_finance_import(uuid) for review. Provision access separately. The function checks the original payment, rejects self-approval, excessive settlement, reserve release or loss recovery, and records the two identities. The statement shows approved entries only. Do not use a shared administrator identity for both operations.

## Operator tools

Run the following from the checkout using an authorized PostgreSQL session with verified TLS. Keep normalized CSV files outside the checkout. The import expects the exact header below and a stable source ID per underlying event. Use explicit UTC offsets and integer centavos. Record the source report digest and row locator in evidence.

```csv
environment,merchant_account_id,provider_payment_id,source_id,kind,amount,currency,effective_at,evidence
```

1. Pipe the normalized CSV into `psql -X -f scripts/finance-stage.sql`. A repeat event is skipped. Conflicting amounts or ownership details abort the batch.
2. A different operator runs `psql -X -f scripts/finance-review.sql`. Review the evidence and any actual payment, refund, bank and wallet records. Never approve an unmatched transaction. Use `SELECT shared_payment.approve_finance_import('reviewed-row-uuid')` only for an individually verified row.
3. Run `psql -X -q -f scripts/finance-position.sql` for the current project and merchant position. Unreconciled gross includes paid principal without settlement evidence. Uncommitted funds subtract holds, committed allocations and outgoing transfers. This figure cannot confirm actual wallet liquidity. Reconcile any variance before release.

Use distinct, individually authenticated operator sessions. The migrations do not provision operator logins. Restrict import inserts to the listed columns and provide only the read and row policies necessary for those operators. Migration 20261214000200 explicitly removes default payment runtime writes on the finance tables.

## Finance review

Project administrators open Payouts for the all-time PHP position. Gross includes paid principal. Unreconciled is the difference between gross and approved principal. The shared balance subtracts posted fees, losses, reserves, payee commitments and outgoing payments. A negative amount is a deficit. Stop releases and record only evidenced recoveries. The figure does not establish spendable wallet cash.

Platform operators submit a proposal with a source or reason. Another operator approves or rejects the individual entry. The runtime rejects self-approval and previously reviewed requests. Review history shows the newest 100 entries with pending entries first. Use the APICenter payment ID for a reserve, release, loss, recovery, processing fee or completed manual payout. Verify prior postings, including any manual imports, before approving. An adjustment never initiates a transfer. The system bounds cumulative reserve releases and recoveries to the originating payment. A disputed amount should be recorded once across webhook evidence, payout deductions and manual losses.

Fee proposals set a percentage and fixed PHP amount. Named profiles can set limits, an effective window, a monthly volume discount, method limits and the responsible party for each fee. A project policy overrides a global default for projects registered after that default took effect. A later approval wins within the same scope. Expired profiles fall back to the next applicable approval. Rates use prior approved settlement volume recorded in the same Manila calendar month. Proportional commission returns follow cumulative approved refunds. Processor fees remain actual charges. The half-hourly settlement scan refreshes completed months, including late postings.

The price preview shows standard VAT-inclusive estimates. Cards use an international estimate. Only the project can authorize use of its payee shares through the product integration. When a reviewed policy charges payees, enter gross shares. Estimated charges reduce those shares proportionally. The project bears settlement variance. One method is required when deductions differ. Unrestricted links cannot enforce method limits and are rejected under those policies. Allowing a negative margin does not fund payouts. Finance fields describe payment proceeds before external business expenses.

The applicable policy is the last one approved when the payment record was created. The default is zero. Approval of an imported settlement records gross, actual fee and applicable commission together. Historical settlement rows keep their recorded amounts.

Run the payment image with `node dist/shared/finance-sync.js` under the live payments identity. It reads PayMongo deposits and their paginated transactions. Repeated scans preserve stable source IDs. Only matching parent payment IDs with consistent currency, gross and net amounts enter the review queue. Check the job counts for unmatched and unsupported entries. Retain source reports separately and investigate returned deposits, unknown adjustments and unmatched rows manually. Never enter the same source through both the CSV and automatic paths.

Signed parent dispute events are deduplicated by event ID. Operators see the last 50 matching and unassigned events. Unassigned events require investigation using PayMongo evidence. An event alone changes no financial balance. Child accounts and payout activation are separate operations.

## Marketplace ownership

For new agreements, approve a project-scoped pricing policy with a direct, marketplace or split model. The platform rate and fixed fee are independent of the marketplace commission per gross share. Use the quote for estimates and the posted processing fee for final proceeds. The project bears processing variance. A full reversal removes project earnings on any refund, proportional reversal scales them by remaining gross, and retention leaves the entitlement in place. Journal coverage still limits every withdrawal. The payee breakdown includes unsettled shares and excludes cancelled shares.

For earlier marketplace agreements, keep the original snapshots and allocation convention. An administrator registers an approved live project policy in `shared_payment.marketplace_policies` with the decision evidence before the first settlement. Retained commission agreements only. Each new policy needs its own explicit assignment. Payment snapshots keep the original pricing. The marketplace rate earmarks part of project net and adds no platform debit. Refunds, losses and reserves reduce the funds available for withdrawal. A settled payment cannot be reassigned by changing its policy mapping.

The live parent webhook accepts signed `payout.deposited` notifications. It retrieves that payout and its transactions independently before using the same importer as the half-hourly scan. The scheduled sweep remains necessary for missed notifications, availability and weekly request preparation. A provider clearing timestamp alone cannot fund a withdrawal.

Enable automatic review only for explicitly authorized policies. The importer verifies a parent PHP deposit against the individual live payment, including payout ID, fee and net. Conflicting evidence, other requests, prior postings, disputes or underfunded allocations stay with operations. Review unmatched and adjustment counts independently. Each run checks up to 100 payment availability dates, oldest checks first. Overdue warnings start one day after availability. Investigate the payout schedule before making adjustments.

PayMongo pays the parent account into the PayMongo Wallet. The payments runtime reads `PAYMONGO_PAYOUT_WEEKDAYS`, a comma-separated list of ISO weekdays (Monday = 1). Live uses `2,5`, matching PayMongo's bi-weekly Tuesday and Friday schedule for verified businesses. Settlement records derive `expectedDepositAt` from it. Update the variable when PayMongo confirms a schedule change, such as `1,2,3,4,5` for daily payouts. Leave it empty to omit estimates.

Use the payee ID lookup in Live Payouts to verify the recipient, reserve commission, then follow the independent cash-out procedure. A reservation requires a verified destination with no active hold or open payee allocations. It enters the existing settlement hold. Refresh before retrying and cancel an obsolete released allocation before changing a destination. A payout cannot consume a reservation with a changed fingerprint or reduce coverage of merchant commitments.

## Live rollout

Allow only individually approved live cash-outs through the [operator pilot](../operations/payouts-runbook.md). Existing test payouts remain simulated. New live settings require verified payees and a PHP 100 gross minimum. A live payout also requires a current finance_controls approval, adequate journal funding on its original merchant and wallet liquidity after open transfers. Unknown transfers continue consuming funds until resolved. Store manual disbursements only after checking for prior automated payouts. Investigate deficits before resuming.

A linked_required control blocks fallback on new routed collections. It also blocks creating customers, plans and subscriptions until those products support the assigned merchant. Inventory existing links and subscriptions before any cutover. Retain original merchant routes for retries and refunds. Do not activate linked routing until provider approval, historical balance reconciliation and an independently approved cutover.

Confirm dispute delivery and provider report coverage separately. The first real transfer and linked merchant migration remain unverified. Stop new sends during an incident and continue reconciling callbacks. Roll back application revisions without deleting financial evidence.
