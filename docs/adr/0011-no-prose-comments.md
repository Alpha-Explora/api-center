---
title: No prose comments in code
status: active
authority: normative
owner: platform-maintainers
audience: [engineers, maintainers, agents]
last_verified: "2026-12-11"
verification: repository
sources: [eslint.comments.config.mjs, scripts/comments/comments.mjs, scripts/comments/eslint-no-comments.mjs, comment-suppressions.json, .claude/skills/delete-comment/SKILL.md]
---
# No prose comments in code

## Context

On 2026-12-11 the repository held 2,710 prose comments spanning about 3,500 lines of its 87,000 lines of JavaScript and TypeScript. Classified one by one, they fell into four kinds:

- **Tautology**: repeats what the code already shows.
- **Stale**: describes code or behaviour that has since changed or gone.
- **Excuse**: explains why a shortcut is acceptable for now. The shortcut then spreads, because the comment makes it look deliberate.
- **Decision record**: an important, non-obvious decision about how the code behaves and why.

Only decision records carry value. Inside code they are scattered across files, are never reviewed as decisions, and go stale silently when the code changes.

## Decision

Code carries no prose comments.

- Tautologies and stale comments are deleted.
- An excuse is deleted, and the shortcut it excused is filed as a GitHub issue.
- A decision record moves into an ADR. Each area has a register: [payments and payouts](0012-payments-and-payouts-decision-register.md), [the gateway](0013-gateway-decision-register.md), [the shared runtimes](0014-shared-runtimes-decision-register.md), [identity and webhook delivery](0015-identity-and-webhook-delivery-decision-register.md), [the management console](0016-management-console-decision-register.md) and [the SDK, contracts and tooling](0017-sdk-contracts-and-tooling-decision-register.md).
- Anything else a comment would say goes into a name, a type or a test.

These comments are not prose and stay: ESLint and TypeScript directives, triple-slash references, `#__PURE__` and `#__NO_SIDE_EFFECTS__` annotations, coverage ignores, `prettier-ignore`, test-environment pragmas, bundler magic comments, JSDoc type annotations in JavaScript files (`packages/runtime` is type-checked through them), and JSDoc on the published API of `packages/sdk` and `packages/contracts`, which ships to consumers. SQL migrations, YAML, shell scripts and Dockerfiles are outside the rule.

### Enforcement

`npm run check:comments` runs the `apicenter/no-comments` rule (`scripts/comments/eslint-no-comments.mjs`) over every JavaScript and TypeScript file, and CI runs it on every pull request. The rule works as a ratchet through ESLint's bulk suppressions in `comment-suppressions.json`:

- A file may not gain a prose comment. Any new one fails the check.
- When a file loses suppressed comments, the check fails until `npm run check:comments:update` prunes the baseline, so a reduction is banked in the same pull request and cannot be spent again.

The baseline is empty after the first sweep. If comments are ever admitted again (for example by importing code), regenerate the baseline with `npx eslint -c eslint.comments.config.mjs --suppressions-location comment-suppressions.json --suppress-all .` and work it down with the `/delete-comment` skill.

## Consequences

- A reader looks for why code behaves as it does in the area's decision register, not beside the code. A change to a recorded behaviour updates its register entry in the same pull request.
- Reviewers see no explanatory comment to lean on, so unclear code has to be made clear by renaming, typing or testing it.
- Shortcuts are tracked as issues instead of being normalised in comments.
