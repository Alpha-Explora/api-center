---
title: SDK, contracts and tooling decision register
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [packages/sdk/src, packages/contracts/src, apps/docs/lib, scripts, tests/integration/support/database.ts]
---
# SDK, contracts and tooling decision register

## Context

The SDK, the contracts package, the docs site, the repository scripts and the test suites recorded their non-obvious decisions in code comments. [ADR-0011](0011-no-prose-comments.md) removes prose comments from code, so those decisions live here. JSDoc on the published SDK and contracts API stays in the code, because it ships to consumers.

## Decision

### SDK

- The SDK uses only `fetch` and Web APIs (no Node `Buffer`), so it runs on Node, Deno, Bun and edge runtimes. Build outputs are marked with their module format, so Node loads `dist/esm` as ES modules and `dist/cjs` as CommonJS whatever the package's own `type` is.
- Every write carries an idempotency key that is reused across the SDK's retries. Retries apply only to failures that are safe to repeat. When a retried write gets an idempotency conflict (outcome unknown or still in progress), the first attempt's error is the one raised, because it explains the outcome.
- Every failure is an `ApiCenterError`. Subclasses let callers branch on the kind of failure, and `code` still carries APICenter's exact error code.
- Webhook verification follows Standard Webhooks with WebCrypto only. Several signatures may be present during a secret rotation.
- Payment events follow contract 2.0: every event names the organization, project and application. The 1.x owner fields are gone.

### Docs site

- The docs are a static export. Search runs in the browser on a prebuilt index of every guide and API operation.
- Each SDK method carries an `@sdk-operation <operationId> <METHOD> <path>` tag. The docs read the SDK's source at build time, so the call a page shows is the call the SDK really has, and renaming a method changes the docs with it.

### Repository checks

- A workspace may reach another only through its package name, and only when its `package.json` declares the dependency. Imports are read with the TypeScript scanner, so static, type, re-export, dynamic and `require` imports all count, and import-shaped text in strings does not.
- A gateway context may not call a Prisma delegate for a model another context's schema owns. Existing cases are listed in `scripts/boundary-legacy-prisma-access.json`, and that list may only shrink. A stale path in the public-contract list or the legacy baseline fails the check, because it would silently turn a public contract back into an internal file.
- Public contracts and public docs never name a vendor except where `contracts/public/provider-terms.json` allows it. Raw provider fields must be deprecated or temporarily excepted, and every deprecation needs a sunset entry (ADR-0010).
- Every repository path written as code in an agent instruction file must exist, because a wrong path there sends every agent to code that does not exist.

### Operations scripts

- Runtime context keys rotate in three steps: add the new public JWK to every runtime, switch the gateway's signing key, then remove the old public JWK once the 60-second context lifetime has passed.
- History is purged only from an allowlist of tables, by the retention declared in each table comment (`retention=400d; …`), in batches each in its own transaction. A managed table without a retention comment fails the job, so a missing policy is noticed. A retired table is reported as absent. Unresolved idempotency claims and unpublished payment events are never purged.
- Migration replay runs only against an empty database and refuses when APICenter schemas exist, so it cannot be pointed at a live database by mistake.
- Reporting and export scripts against production data run read-only.

### Tests

- Database-backed integration suites run only when their database variable is set. Locally a missing variable skips the suite; in CI (`CI=true`) it fails, so a workflow that forgets the variable reports red rather than green.
- Hosted build steps run under `set -e`, so a failing typecheck or test earlier in a step cannot be followed by a deploy.

## Consequences

Changing one of these behaviours means writing a superseding ADR and changing the code in the same pull request.
