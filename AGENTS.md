# AGENTS.md

## Project Overview

APICenter is organized as a Turborepo monorepo featuring a central NestJS TypeScript API Gateway (`apps/gateway`) alongside specialized service runtimes (`apps/payments`, `apps/email`, etc.) and shared packages (`packages/contracts`, `packages/runtime`, `packages/sdk`).

## Workspace Layout

- `apps/gateway`: Central NestJS API Gateway control plane
- `apps/payments`: Payment data plane runtime
- `apps/email`, `apps/sms`, `apps/geo`, `apps/gauth`, `apps/otp`, `apps/webhooks`: Shared service runtimes (`apps/webhooks` signs and delivers webhook events)
- `apps/management`: Management console web application
- `apps/docs`: Public developer documentation site
- `packages/contracts`: Shared schema definitions and contracts
- `packages/runtime`: Shared Node.js micro-runtime framework
- `packages/sdk`: Published `@alpha-explora/apicenter-sdk` client library

## Core Commands

### Install

```bash
npm install
npm run db:generate
```

`npm run typecheck` and `npm test` regenerate the Prisma client first. Run `npm run db:generate` yourself after changing `prisma/schema.prisma` if you call a workspace's own scripts directly.

### Build

```bash
npm run build
```

### Run (development)

```bash
npm run dev
```

### Test

```bash
npm run test                                    # gateway and runtimes (Jest)
npm run test --workspace @apicenter/management  # console (Vitest)
```

Pull requests run typecheck, lint, boundaries, the deployment-config tests and both suites automatically (`.github/workflows/pr-checks.yml`). When a pull request changes `supabase/`, `prisma/`, `apps/payments`, `apps/webhooks`, `tests/db` or `tests/integration`, a second job replays the migrations onto an empty Postgres and runs `npm run db:test:ci` and `npm run test:integration` against it. Database integration suites skip locally without their database variable (see `tests/integration/support/database.ts`) and fail in CI. The full CI with the Docker build is manual: `gh workflow run ci.yml --ref <branch>`.

### Boundary & Monorepo Validation

```bash
npm run check:boundaries       # gateway bounded contexts, schema ownership, and the workspace import rules
npm run check:boundaries:test  # tests for the boundary checker
npm run check:monorepo         # workspace layout and workspace import rules only
npm run test:infra             # Cloud Build and Cloud Run config tests
```

### Lint and Format

```bash
npm run lint
npm run format
npm run check:comments
```

### Typecheck

```bash
npm run typecheck
```

## Architecture Notes

- Gateway Entry point: `apps/gateway/src/main.ts`
- Gateway Root module: `apps/gateway/src/app.module.ts`
- Gateway domain modules: Organized under `apps/gateway/src/domains/` (`auth-security`, `compliance`, `control-plane`, `gateway-proxy`, `governance`, `payments`, `runtime-ops`)
- Boundary rules: `scripts/check-boundaries.js` checks gateway bounded-context imports, schema and Prisma model ownership. `scripts/check-monorepo-boundary.js` checks workspace imports: a workspace under `apps/*` or `packages/*` imports another only by its package name, only when its `package.json` declares it, and never by a relative path out of its own directory or a deep `/src/` import. Both resolve imports with the TypeScript scanner (static, type-only, `import()` and `require()`). TypeScript `rootDir` settings are a second line of defense.
- Tests live under `tests/`: unit specs mirror source paths under `tests/unit/`, integration script tests live under `tests/integration/`, and e2e specs/config live under `tests/e2e/`

## Conventions

- File naming in `apps/gateway/src/` is kebab-case with Nest suffix patterns (`*.module.ts`, `*.service.ts`, `*.controller.ts`, `*.guard.ts`, `*.dto.ts`).
- Respect path aliases defined in `apps/gateway/tsconfig.json` (`@config/*`, `@shared/*`, `@auth/*`, etc.).
- Keep commit messages short and imperative (`feat:`, `fix:`, `refactor:`).
- Write no prose comments in code ([ADR-0011](docs/adr/0011-no-prose-comments.md)). Say it in a name, a type or a test; record a non-obvious decision in the area's decision register (ADR-0012 to ADR-0017); file an issue for a shortcut. `npm run check:comments` enforces it as a ratchet over `comment-suppressions.json`, and the `delete-comment` skill (`.claude/skills/delete-comment/SKILL.md`) works a baseline down.



## Documentation workflow

Start at [docs/index.md](docs/index.md) and follow [the maintenance rules](docs/constitution.md). Keep internal docs separate from registered consumer guides. Update the affected source of truth with behavior changes, root CHANGELOG.md for user-visible delivery, and docs/log.md for documentation-bundle changes.

Run npm run check:documentation and npm run test:documentation for documentation changes. For public docs or contracts, also run npm run contracts:validate, npm run docs:build, npm run docs:test, and npm run typecheck --workspace @apicenter/docs. Promote completed plans into maintained docs, retire their pointers, and preserve explicit gaps for incomplete work. A repository check does not verify provider or deployment behavior.

CLAUDE.md points here rather than maintaining a second instruction copy.
