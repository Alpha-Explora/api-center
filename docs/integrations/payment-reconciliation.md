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

## Live rollout

Keep live sending and cash-out disabled. Existing test payouts remain simulated. New live settings require verified payees and a PHP 100 gross minimum. A live payout also requires a current finance_controls approval, adequate journal funding on its original merchant and wallet liquidity after open transfers. Unknown transfers continue consuming funds until resolved. Store manual disbursements only after checking for prior automated payouts. Investigate deficits before resuming.

A linked_required control blocks fallback on new routed collections. It also blocks creating customers, plans and subscriptions until those products support the assigned merchant. Inventory existing links and subscriptions before any cutover. Retain original merchant routes for retries and refunds. Do not activate linked routing until provider approval, historical balance reconciliation and an independently approved cutover.

Provider-specific report adapters, automated dispute feeds, the first real transfer and linked merchant migration remain unverified. Stop new sends during an incident and continue reconciling callbacks. Roll back application revisions without deleting financial evidence.
