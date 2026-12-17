# Documentation bundle changes

## 2026-12-17

- Documented expected deposit estimates, the PayMongo payout weekday setting and the withdrawal review alert.
- Documented live withdrawal eligibility, review and transfer statuses, weekly sponsorship and signed deposit reconciliation.
- Documented project revenue models, the gross-share cutover, beneficiary approval and merchant withdrawal requests.
- Added marketplace policy ownership, verified settlement matching, commission balances and withdrawal procedures to the reconciliation and payment guides.

## 2026-12-14

- Documented simulated destination holds and temporary live testing in the payouts runbook.

- Documented project operator assignments and payout permissions.

- Documented scoped payout pilots, pricing rules, estimates and monthly reports.

- Added finance review, parent-wallet reconciliation, dispute evidence and settlement scan procedures.

- Updated payment reconciliation for project codes, monthly exports, independent settlement review and live funding gates.

## 2026-12-11

- The payments, geocoding, email and OTP guides drop the ADR-0010 deprecation notes: the deprecated fields are removed ahead of their sunset. ADR-0010 records the early removal.
- ADR-0011 bans prose comments in code. ADR-0012 to ADR-0017 are decision registers for payments and payouts, the gateway, the shared runtimes, identity and webhook delivery, the management console, and the SDK, contracts and tooling; they hold the decisions the deleted comments recorded. AGENTS.md points at `npm run check:comments` and the `delete-comment` skill.
- Control plane operations adds the audit fixes rollout: the `apicenter-delivery-events-token` and `apicenter-database-ssl-ca` secrets, migration `20261210001000`, deploying the gateway before email and SMS, and the 15-day PayMongo signature window. The stale `sms.yaml`/`otp.yaml` reference points at the deployed workspace exports.
- Payment event outbox operations describes the single-row inline publish, stats over unpublished rows only, and 90-day retention of published rows.
- The payments guides describe paging plan and payment-link lists (`limit`, `cursor`, `X-Next-Cursor`) and the SDK's `list()`/`listAll()`; the OpenAPI documents the parameters and header.
- Control plane operations lists the provider-credential grants the SMS, OTP and Google sign-in runtimes need and the checks to run before deploying. The gauth runbook and shared-service database roles use the deployed manifests' secret names; the bare-named manifests are removed.
- AGENTS.md describes what the boundary checks enforce; the feature escalation plan points at the split console controllers.

## 2026-11-25

- Documented feature requests, named operators and approvals, per-project payout pilots, emergency pauses, the settlement hold, SMS and OTP daily limits and destination rules. The feature escalation plan tracks rollout and release.

## 2026-11-24

- Added the test payee wallet onboarding flow to the payouts guide and runbook. The linked-account plan records the PayMongo sandbox response and open live rollout conditions.

- Recorded the linked-account review fixes, including recovery after an uncertain create, sandbox session matching, and the resource owner index lock during migration.

- Added linked-account sandbox evidence, the merchant-account operating procedures and the payee verification API guide. The working plan tracks the remaining live onboarding and rollout checks.

## 2026-11-21

- Proposed ADR-0008 (project payouts through resolved merchant accounts) and the payouts design: pooled payee payouts from the PayMongo wallet, exactly-once transfers, and a merchant-account resolver so projects can move to PayMongo linked accounts later. ADR-0001 and ADR-0002 still apply until the ADR is accepted.
- Documented payouts as built: the public payouts guide, webhook event table and scope list; the payouts runbook (wallet setup, runner jobs, float, payouts that need a person); the console README's Payouts page; the spec and plan status.
- Added the payouts implementation plan: runtime ledger and exactly-once transfers, events, public API, SDK, guide and the console section, with weekly payouts plus cash-out as the default and no child accounts.

## 2026-11-20

- Control plane operations describes paging on the project, member and key lists.
- The Management access guide and control plane operations describe invite expiry, resending invites, suspending members and migration `20261120001090`.
- The Management access guide and control plane operations describe suspending applications, archiving projects and deleting teams.
- The history retention runbook adds the control-plane usage, quota-counter and key-issue tables with their windows, and runs the purge job in `australia-southeast1`.
- The hosted-access runbook documents the image build, including the `_RELEASE_SHA` substitution that sets the release commit each image reports.
- The hosted-access runbook records where each service runs after the move to `australia-southeast1`, the load balancer endpoint groups, and how to move a backend between regions without an outage. The gateway manifest's runtime routes and the hostname map name the Sydney services.
- The email, SMS and OTP guides describe test-environment delivery to registered test recipients; the Management access guide lists the new setting; control plane operations adds migration `20261120001070` and the deploy order (runtimes before the gateway).
- Control plane operations lists migration `20261120001060` and the new rules for operator suspensions, activation requests, approval expiry and serialized people changes.
- Added the public guides "Errors and retries" and "Versions and changes", corrected the idempotency guide's description of SDK retries, documented `error.retryable` in the SDK README, and added the missing failure responses to every payments operation in the public OpenAPI.
- Corrected the agent and contributor entry points: AGENTS.md and the developer guide list the real gateway domains (`control-plane`, not the removed `catalog-registry`) and `apps/webhooks`; the README describes the organization → project → environment → application model and current routes instead of tribes, the registry and `/api/v1/tribes/*`; CONTRIBUTING.md is rewritten around the current commands and pull request checks; the console's AGENTS.md points to the root instructions. `check:documentation` now fails when an instruction file names a repository path or gateway domain that does not exist.
- The SMS guide and OpenAPI say that, without a pinned sender, only APICenter's default `senderId` is accepted, and the request example no longer sets one. The OTP guide gives the default of five wrong attempts. Control plane operations adds the payments runtimes to the context-key distribution and the deploy order.
- Documented the round-2 console work (#201–#205). The console README, DESIGN.md and Management runbook cover the new pages (organizations, approvals, audit log, request log), actions and design patterns; the runbook's known gaps drop the closed ones and add the new limits. Control plane operations records the deploy: four secrets, migrations `20261120001020`–`20261120001050` in order (with `20261120001021` built concurrently, outside a transaction), runtimes before the gateway and console, and the new routes. The architecture map, capability register and shared-service database roles add the webhook delivery history store and the `webhooks_runtime` role; the roles page drops a stale claim that email and gauth do not query Postgres. Public guides cover webhook event-type filters and `webhook.test`, the pinned SMS sender (`403 SENDER_NOT_APPROVED`), OTP project settings and verification errors including `OTP_ATTEMPTS_EXCEEDED`, and the new Management pages. The public OpenAPI names these errors in the existing `sms.send` 403 and `otp.verify` 400 responses.
- Corrected the Management runbook and infra notes: the console is deployed to Cloud Run (`apicenter-management-test`) from the workspace image build, not Vercel.

## 2026-11-19

- Documented the redesigned Management console. The Management guides describe where things are in the console and the Capabilities → Google sign-in steps; the GAuth, webhook and PayMongo-migration guides point at the new console pages. The Management runbook is rewritten for the control-plane console (onboarding, going live, routine operations, known gateway gaps), the architecture map and capability register list the console's scope and its mock-gateway-only verification, and the console README and DESIGN.md cover its routes and design system. Removed the completed and superseded Management specs (command center, lifecycle spine, landing page, console overhaul) and the tribe deprovisioning plan, whose target was removed with the legacy model.
- Removed the legacy model from the internal docs: deleted the tribe quota and scorecard guides, the dated cloud status and domain rollout records, the finished shared-services, cleanup, secret-manager, domain-layout, review-remediation and control-plane slice plans, and the operability design with its plans and runbook (its verification runs and service credentials are gone). Rewrote the architecture page, capability register, working-document register and control plane operations (no migration section; console sign-in and the removal recorded). Consumer guides and the OpenAPI now name only application keys.
- Rewrote getting started, authentication, access and tenancy, and SDK integration for SDK 3.0 and application keys; added `packages/sdk/UPGRADING.md`. Removed the guides for service registration, token exchange, registry health and Pub/Sub push delivery, and the payment runbook's AlphaCI smoke harness.
- Added the consumer guide for payment event webhooks (endpoint setup, signature verification, retries, deduplication and secret rotation), pointed the consumer runbook at it, and recorded the webhook delivery service's deployment requirements in control plane operations.

## 2026-11-18

- Consumer guides and the SDK README now configure the SDK with one application key (`APICENTER_API_KEY`); service credentials and payment keys are described as deprecated. Deployment and platform setup references record PostgreSQL as the only shared-state store.

## 2026-11-14

- Recorded control plane rebuild slices 2–12 in the execution plan, the SDK 2.1 README (application keys, published API verification, legacy credentials deprecated), and payment event contract 1.1 in the AsyncAPI source.
- Marked the control plane rebuild design approved and added the slice 1 execution plan: organization-owned projects, test environments, applications, explicit grants, `ak_test_` credentials and the signed runtime context for email. Deferred work and pending database and staging acceptance are listed in the plan.
- Recorded the selected control plane rebuild direction as a proposed design, including a logical schema, explicit authorization, tenancy constraints, migration and rollback gates, and preservation of existing operability safeguards. Written-design approval and implementation remain pending.
- Recorded the approved operability implementation in the maintained go-live and release verification runbook, including credential recovery, redacted diagnostics, event replay, protected runner configuration, and explicit external acceptance gaps.
- Updated the consumer OpenAPI and generated references for identity and supported shared-service HTTP operations. Reconciled capability and architecture guidance with the implemented coverage.
- Retained the implementation plans while deployment, provider acceptance, and trusted event-consumer acknowledgement remain incomplete. No production readiness is inferred from local checks.

## 2026-11-13

- Proposed an operability design covering guided go-live, credential lifecycle controls, request diagnostics and payment event replay, shared-service HTTP contracts, and repeatable release verification. The user subsequently approved implementation; fresh deployed acceptance remains pending.

## 2026-11-07

- Verify the existing enabled test-payment database secret reference and guard against reverting to a destroyed historical version.

- Preserve internal payment-runtime ingress during hosted manifest reconciliation and document the separately observed live ingress drift.

- Reconcile hosted access and deployment sources on current main; retain incomplete acceptance checks and historical rollout dates without claiming fresh cloud verification.

- Expose project/service setup checks through the gateway, SDK and console, preserve React hook order, and revalidate payment API-key lifecycle state.

- Replace the generic public landing page with APICenter-specific gateway, registry, governance and shared-service content and clear console/docs entry points.
- Support HTTPS payment-event receivers outside Cloud Run and configurable OIDC audiences while retaining environment and endpoint validation.
- Authenticate private payment runtime calls, preserve uncertain proxy outcomes, restore scoped service JWT payment access, verify Google tokens against registered clients, and bound authenticated health sweeps.
- Bound gateway database pools to two connections per instance by default and allow canonical audit writes on legacy schemas without deleting historical audit values.
- Explain and test explicit legacy-environment conversion before editing registrations, preserving test/live-only writes and live approval checks.

- Limit new service registrations to test/live, submit live approval confirmations, preserve OAuth form drafts during refreshes, and use the versioned membership route.

## 2026-10-19

- Updated payment recovery ownership to describe payment records registered by checkout polling, while retaining signed webhook receipts and event publication as separate operations.

## 2026-10-17

- Documented checkout status reconciliation, the distinction between polling and webhook events, and recovery of disabled PayMongo webhooks with matching secrets on gateway and payments runtime.
- Updated the consumer refunds guide and public status contract to document refreshed provider-backed refund states.
- Deployment and provider acceptance remain separate rollout checks; this entry records repository behavior and operator instructions.
- Updated the public payment-intent guide with confirmation fields, client-key handling, and redirect completion guidance.

## 2026-10-12
- Documented the gateway's per-service credential prefix and per-instance database pool budget after Serbizio onboarding exposed the legacy prefix and a Supabase session-pooler capacity failure. The dated rollout record distinguishes registration, pending live approval and credential acceptance.
- Clarified service registration environments and live approval requirements after the deployed form accepted unsupported labels and omitted confirmation fields. Updated the consumer guide to distinguish a deployment called staging from APICenter's test credential environment.
- Applied the approved hostname rollout: recorded active HTTPS certificates, four Cloudflare records, deployed app revisions, confirmed OAuth origin, access restrictions, and rollback inputs. Aligned active SDK, Management, public contract, and docs app URL examples with the canonical API and docs hostnames. Added the hosted access runbook and fixed docs redirects behind the load balancer. Interactive sign-in and consumer/provider acceptance remain pending in the rollout record.
- Prepared the hosted domain rollout execution plan after scope approval. A separate local APICenter stack is excluded; cloud configuration changes and execution-plan review remain pending.
- Recorded the approved APICenter hostname layout and proposed consumer access requirements in a working specification, including local backend access, private runtimes, and the pending authenticated cloud inventory.
- Compared provider credential onboarding and identity models with APICenter's current service credential flow. Recorded evidence and open decisions without selecting a replacement design.
- Recorded the APICenter Cloud Run deployment, service URLs, Blaine billing link, Supabase reset, and live checks.
- Distinguished verified startup and database access from provider actions and interactive Google sign-in that were not exercised.
- Kept the one-time Supabase data reset out of the repository migration sequence so a future environment cannot replay it accidentally.
- Refreshed the docs app's consumer and Management guides for SDK 2.0.0, the Organization → Tribe → Project → Service hierarchy, service credentials, and Google sign-in settings.
- Removed the active AlphaCI consumer claim from current architecture notes and marked AlphaCI-specific operator guidance as unverified reference material.
- Reviewed the updated content against the repository source; no docs build or test suite was run for this refresh.

## 2026-10-11

- Reconciled the local cloud review and retired remediation plan with the canonical documentation index from PR #153.
- Preserved the dated cloud observations without claiming a new cloud verification.
- Corrected the docs workspace start command to serve the static export.

## 2026-10-10

- Added a canonical index, maintenance rules, current architecture map, and capability/evidence register.
- Added explicit ownership, authority, audience, and verification metadata. Historical deployments and incomplete plans remain evidence-qualified.
- Consolidated guide registration, enabled native MDX rendering, and preserved legacy guide/reference bookmarks.
- Made HTTP reference facts contract-derived and corrected payment authentication, response statuses, examples, and ownership wording.
- Restored framework-owned responsive endpoint layout with accessible code examples on narrow screens.
- Added automated documentation audits, contract fidelity tests, complete static-guide/link coverage, and a lightweight PR workflow.

Verification results are recorded in the corresponding pull request. This entry does not claim current provider or deployment behavior.
