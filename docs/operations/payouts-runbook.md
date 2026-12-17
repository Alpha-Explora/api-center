---
title: "Payouts Runbook"
status: active
authority: operational
owner: platform-operators
audience: [operators, engineers]
last_verified: "unverified"
verification: unverified
sources: ["apps/payments/src/features/payouts", "infra/gcp/cloud-run/payout-runner.test.yaml", "infra/gcp/cloud-run/payout-runner.live.yaml", "supabase/migrations/20261121001200_payouts.sql"]
---
# Payouts Runbook

Payouts send payees' pooled earnings from the wallet that holds each allocation. Initial rollout uses the parent account. The design is in [the payouts design](../superpowers/specs/2026-11-21-payouts-design.md), [ADR-0008](../adr/0008-project-payouts-through-resolved-merchant-accounts.md) and [ADR-0009](../adr/0009-project-child-accounts-through-hosted-id-check.md).

## Weekly sponsored merchant requests

Configure only an authorized live project in `shared_payment.project_payout_settings`. Set `sponsored_weekday` (Monday = 1), `sponsored_hour` (Manila), and `sponsor_limit` (centavos) together. Clear all three to disable. Record the commercial authorization and verify the platform bears scheduled fees. The finance job runs on the hour and half hour. It prepares at most one request per project, verified payee and Manila week, starting at the chosen hour through day end. It skips outstanding requests, adjustments, holds, fees above the limit, and totals outside the configured bounds. No transfer starts automatically.

The finance review job logs `withdrawal_reviews_pending` on each run while live merchant requests, project reservations or beneficiaries wait for review. The line uses NOTICE severity, which the job uses for nothing else. The `APICenter live withdrawals awaiting review` policy (`scripts/gcp/withdrawal-review-alert.json`) counts those entries and emails the operator channel when requests start waiting, then hourly until they are reviewed. Each project entry lists its counts and `nextExpiryAt`. Assign a reviewer for the Friday 8 PM weekly preparation, because an expired weekly request is not prepared again that week.

Review the exact request in Payouts. Check the gross, verified destination and sponsor before approval. The independent reviewer can reject it in Approvals. Rejection releases a project reservation. A weekly transfer requires unallocated wallet funds for its fee in addition to the project principal and reserves. Verify `sponsored_fee` on the payout. Never charge it back to a project or shop. Requests expire after 24 hours. A failed weekly transfer consumes that week's slot.

## Project revenue rollout

Apply the earnings migration before the project revenue migration. Review open project reservations before switching runtimes. Confirm a dedicated verified recipient with the project owner and record the evidence. A second operator must approve the destination. Request fresh approval after changing the destination, verification or payout settings. Resolve outstanding reservations before replacing a beneficiary.

Keep existing allocation conventions until the consumer can send gross shares. Test the quote with the intended processing and platform fee bearers, then independently approve the project pricing policy. Project commission proposals preserve APICenter fees. Check each override against the active payee list. Compare the first settlement to the captured shares, project proceeds and provider fees before allowing withdrawal.

Manual reservations use the approved project recipient. Automatic and weekly modes prepare at most one project reservation per Manila day during finance sync, subject to the threshold and limits. Review merchant requests separately against settled shares. Neither path authorizes a transfer. Continue with the live approval procedure below.

## Onboarding a project’s account

Apply migrations `20261124001300` through `20261124001600` after the payout migration and before updating the payments runtime. Schedule `20261124001300` during a low-traffic window because it holds an exclusive lock on `shared_payment.resource_owners` while rebuilding its provider-reference index. The migration gives up after 10 seconds if it cannot acquire the lock.

For sandbox work, enable the test project in **Payouts → Project merchant account** as a platform operator. Each project can keep its own onboarding record even when PayMongo returns a shared merchant ID. Use the local mock provider to exercise the full verification flow. The PayMongo sandbox returns a placeholder URL. Test and live each use their existing parent webhook secret. A signed test identity event may carry `livemode: true`.

An uncertain create keeps its original reference. Retry from the same onboarding record to attempt reconciliation before closing it or starting another onboarding. A successful callback can complete verification for an older recorded session. Only a failure from the current session counts toward the attempt limit. Migration `20261124001500` preserves the existing current session and records each new session from then on.

## Testing payee wallet onboarding

In **Payouts**, enable the project’s test payee wallet pilot as a platform operator. Use a database-backed runtime with mock payments to exercise signed identity and activation events and attach a test wallet. The PayMongo sandbox returns fixture account IDs and placeholder URLs. Only an unambiguous recorded session can identify a payee behind a shared sandbox ID.

Use the payee's `externalRef` and onboarding ID to correlate `payee.onboarding.updated` events with payout records. A signed decline removes the wallet attached by onboarding. An explicit destination change remains in effect. The existing payout hold and project verification setting still apply. Keep the feature disabled for live while the [provider rollout conditions](../superpowers/plans/2026-11-24-linked-accounts.md#phase-b-payee-consumer-wallets) are open.

## Moving and offboarding a project

Leave real project moves pending until the [rollout conditions](../superpowers/plans/2026-11-24-linked-accounts.md#blockers) pass. Register transaction webhooks on each child for its supported payment and refund events at `/api/v1/shared/payment/webhooks/{environment}/accounts/{accountId}`. Load the matching per-child signing secrets into the payments runtime through `PAYMONGO_CHILD_WEBHOOK_SECRETS`, a secret-backed JSON map from merchant account IDs to signing secrets. Test a signed delivery before changing routing. The gateway records child webhook receipts after the payments runtime accepts the delivery.

If an activation event omitted wallet details, the move checks PayMongo for an active PHP wallet owned by that child. An eligible wallet must be identifiable before routing changes. [PayMongo Wallet resource](https://docs.paymongo.com/reference/wallet-resource).

A move affects new payments. Existing payments, refunds, and payout allocations keep their original account. Before offboarding, move new collections back to the parent, expire open checkouts and archive the child's payment links. Drain outstanding allocations and verify the child balance in PayMongo. After APICenter closes the account, coordinate the wallet balance transfer and provider closure with PayMongo.

## Rotating the PayMongo secret key

Rotate the runtime’s parent secret with the matching environment in Secret Manager. That key acts for the parent and eligible child accounts. Restrict access to the payments runtime and payout runner service accounts that use it. Verify the new runtime key can read the parent wallet and the intended child account before revoking the old key. Child webhook signing secrets rotate separately.

## Requiring payee verification

In **Payouts → Payout settings**, select **Require a verification record before paying** for the project environment. The scheduled runner skips unverified payees and cash-out returns `409 PAYEE_NOT_VERIFIED`. Projects supply their verification records through the public payouts API.

## Before the first payout

1. **Apply migration `20261121001200`.** It creates the payout tables and seeds the `parent` merchant account for `test` and `live`.
2. **Record the wallet.** Read the wallet's account number and name with the matching environment's secret key. The call is read-only:

   ```bash
   curl -s -u "$PAYMONGO_SECRET_KEY:" "https://api.paymongo.com/v2/wallets/?fields=account"
   ```

   Then store them:

   ```sql
   UPDATE shared_payment.merchant_accounts
      SET wallet_account_number = '<account_number>', wallet_account_name = '<account_name>',
          low_float_alert_centavos = 100000, updated_at = now()
    WHERE environment = 'live' AND id = 'parent';
   ```

   Without a wallet, every payout run fails with `WALLET_NOT_CONFIGURED`.

   Test mode has no PayMongo wallet (checked 2026-11-25: `/v2/wallets` returns none for the test key). The test runtime (`PAYMENT_PROVIDER_MODE=test`) therefore simulates payouts: transfers succeed at once and never reach PayMongo, test merchant accounts without a wallet use `APICenter simulated test wallet`, and payee wallet onboarding runs on a simulated identity check. Local runtimes use mock mode, or `PAYOUT_WALLET_NUMBER` and `PAYOUT_WALLET_NAME` for the in-memory fallback.
3. **Set the callback base URL.** Set `APICENTER_PUBLIC_BASE_URL` (the gateway's public origin) on the payments runtimes and the runner jobs. PayMongo then calls `/api/v1/shared/payment/payout-callbacks/{environment}/{token}` when a transfer settles. Without it, the reconcile job still settles every transfer within five minutes.
4. **Create the runner jobs** from `infra/gcp/cloud-run/payout-runner.{test,live}.yaml`.
5. **Schedule reconciliation only in live.** Use `node dist/features/payouts/payout-runner.js reconcile` every five minutes. Leave automatic sending off.
6. **Request a single live cash-out** after project approval. First enable on-demand cash-out in the project payout settings, set the limits and fee bearer, and require verification. The payee must receive the configured net minimum after fees. In Live → Payouts the project administrator selects an active verified payee with a destination, a gross amount from ₱100 through ₱50,000 and a validity period from one through 24 hours. Confirm identity independently. Wait for the destination and settlement holds. Release only whole eligible allocations that compose the exact gross. Resolve adjustments separately. Check project funding, the transfer fee, daily cap and actual wallet balance after the low float reserve.
7. A different platform operator reviews the project, payee, masked destination, gross and duration in Approvals. Approval never submits a transfer. Changes to the payee verification, destination or payout settings invalidate the approval. Revoke stale access under Payouts and request again.
8. A platform operator verifies the net receipt and confirms **Send approved cash-out** in Live → Payouts. The database consumes approval when it reserves the draft. A failed send requires new approval. Check payout history, provider confirmation, receipt and the paid event. Never resubmit an unknown outcome. Direct API cash-outs and scheduled runs cannot consume live pilot approvals.

## Pause payouts in an emergency

Open **Platform settings → Payout controls**, choose Test or Live, and pause **Sending payouts** with a reason. Use this during a provider incident or when new transfers need to stop for investigation. Scheduled runs skip eligible pools with reason `paused` and cash-out returns `PAYOUTS_PAUSED`. Collections, earnings, allocations and reconciliation of existing transfers continue. In-flight provider transfers can still settle.

The **Project merchant account** pause blocks onboarding actions while existing accounts keep collecting payments. The **Payee wallets** pause blocks the test onboarding pilot. Resume in the same environment with a reason to restore the existing project switches. Check the audit log and the affected project's payout status.

## The float

PayMongo settles collected payments 2–7 days after payment, but payouts can leave the wallet sooner. The wallet therefore needs a float. A rough size is a typical week of payouts plus fees.

The runner checks the balance before each payout. It skips any payee whose payout would take the balance below `low_float_alert_centavos`, and logs `apicenter_payout_float_low`. Skipped earnings stay released and are paid on a later run.

To top up, use the PayMongo dashboard: Wallets → Top up.

## Payouts that need a person

| Status | Meaning | Action |
| :--- | :--- | :--- |
| `unknown` | The submission's outcome was not received (timeout, 5xx, crash). It is never resubmitted. | None; the reconcile job looks it up by reference number. |
| `needs_review` | PayMongo has had no record of the reference for 24 hours, or has reported the transfer pending for 72 hours. | Search the PayMongo dashboard (Wallets → transactions) for the payout's reference number: the payout ID without `po_`, in upper case. Then resolve it in the console: Payouts → Needs review → Resolve. |

Only platform operators can resolve payouts or change payout settings; project members see them read-only. The reconcile job searches only PayMongo's most recent 100 batch transfers by reference, so an older transfer can reach `needs_review` although it exists: always search the dashboard before resolving.

A payout left in `draft` by a crash (created, never submitted) is failed automatically after 10 minutes with failure code `not_submitted`; nothing was sent, and its earnings return to the payee's balance.

When resolving a `needs_review` payout:
- If the transfer exists and succeeded, resolve it as **paid**.
- If no transfer exists, resolve it as **failed**. Its earnings return to the payee's balance for the next payout.

Never send the money by hand and then resolve the payout as failed. That pays the payee twice.

## Logs

| Log type | Meaning |
| :--- | :--- |
| `apicenter_payout_run` | Each runner execution, with the number of payouts made and skipped |
| `apicenter_payout_run_failed` | The runner failed; the code is included |
| `apicenter_payout_float_low` | A payee was skipped because the float was too low |
| `apicenter_payout_outcome_unknown` | A submission without a known outcome |
| `apicenter_payout_needs_review` | A payout handed to an operator |
| `apicenter_payout_reconcile_failed` | One payout could not be settled in this run; the others continue and the next run retries it |
| `apicenter_payout_callback_forward_failed` | The gateway could not forward a PayMongo callback; reconcile covers it |

## Fees

PayMongo charges ₱10 per InstaPay or PESONet transfer, with one free transfer per week per account. A payout records PayMongo's actual fee on its transfer attempt. The fee in a project's policy is the amount APICenter deducts when the payee bears the fee.

## Project operators

In Project Settings, assign Project operator to a member or team for one project. This grants viewer access plus project finance, quotes, statements and the ability to request and cancel their own pending live cash-out. Other grants remain additive. A separate platform operator reviews the request. Sending, parent-wallet visibility, policy changes and finance adjustments remain platform operations.

## Destination hold testing

Under Payouts → Payout settings, a signed-in platform operator can skip the 24-hour destination hold in Test for one project. This also applies to existing simulated destinations. The original hold timestamp is retained and applies again if restored before the deadline.

In Live, enable cash-out, require verification and turn off automatic payouts. Opening Live testing mode starts a 24-hour window. Choose a gross cap between ₱100 and ₱500 within the project limits. All live sends respect the cap during the window. Editing settings does not extend the deadline. Clear and save an expired window before opening another. Automatic payouts remain off after expiry.

Record verification after changing the destination. A project operator or administrator chooses the verified payee, exact gross and approval duration in One live cash-out, selects the hold exception and supplies a reason. The verifier must differ from the requester. A separate platform operator independently checks the destination and confirms the exception in Approvals. Sending requires a separate action. Each window permits one consumed exception, which expires at the earlier of the approval deadline and the window deadline. Normal funding, net minimum, settlement and daily limits still apply. A destination or policy change invalidates the approval. Revoke it before requesting again.

Review shared_payment.hold_policy_events for settings changes, the feature request audit for decisions and shared_payment.payout_pilots for the exact exception and payout link.
