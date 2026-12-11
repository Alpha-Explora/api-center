---
name: delete-comment
description: Classify and delete prose code comments in APICenter, moving decisions into ADR registers and filing issues for excused shortcuts. Use for /delete-comment, when `npm run check:comments` fails, when the comment baseline (comment-suppressions.json) has entries, or when someone asks to clean up, audit or remove code comments.
---

# Delete comments

APICenter code carries no prose comments ([ADR-0011](../../../docs/adr/0011-no-prose-comments.md)). This skill finds prose comments, decides what each one is, and removes it without losing anything worth keeping.

## Tools

- `npm run comments:inventory` (`node scripts/comments/comment-inventory.mjs [--by-area] [--json]`): how many prose comments remain, the lines a full deletion would shed, and the directives kept.
- `node scripts/comments/list-comments.mjs <path>...`: every prose comment under the paths, as `line: text` with the next line of code after `>`. Consecutive `//` lines are one group, numbered by its first line.
- `node scripts/comments/delete-comments.mjs <file:line>...`: deletes the groups that start on those lines. `--all <path>...` deletes every prose comment under the paths. It removes the comment's own lines (and a doubled blank line it leaves), trailing comments with their spacing, and JSX `{/* … */}` containers whole.
- `npm run check:comments`: the lint ratchet. It fails on any prose comment not in `comment-suppressions.json`, and on suppressions that no longer match.
- `npm run check:comments:update`: prunes the baseline after deletions, so the reduction is banked.

The tools never list or delete directives: ESLint and TypeScript pragmas, triple-slash references, `#__PURE__`, coverage ignores, `prettier-ignore`, test-environment pragmas, bundler magic comments, JSDoc type tags in JavaScript files, and JSDoc in `packages/sdk/src` and `packages/contracts/src` (published API). SQL, YAML, shell and Dockerfiles are out of scope.

## Steps

1. **Pick a slice.** Run `npm run comments:inventory -- --by-area` and take one area or directory. Work in a branch.
2. **List it.** `node scripts/comments/list-comments.mjs <path>`. For long listings, write to a scratch file and read it in parts.
3. **Classify every comment** against the code it sits on:
   - **Tautology**: says what the code already shows. Delete.
   - **Stale**: describes behaviour, files or systems that changed or are gone. Delete.
   - **Excuse**: justifies a shortcut ("for now", "legacy", "until", "older gateways", "temporary", a compatibility fallback). Delete, and file a GitHub issue for the shortcut: the file and lines, what the shortcut is, and what removing it takes. Group one shortcut's sites into one issue. Check `gh issue list --label comment-sweep` first, so you don't duplicate one.
   - **Decision record**: a non-obvious choice and its reason (a security boundary, an ordering, a limit and why, a failure mode chosen on purpose). Add it to the area's register: ADR-0012 payments and payouts, ADR-0013 gateway, ADR-0014 shared runtimes (`packages/runtime`, email, SMS, OTP, geo), ADR-0015 gauth and webhooks, ADR-0016 management console, ADR-0017 SDK, contracts, docs site, scripts and tests. A decision that fits none gets a new ADR, listed in `docs/adr/index.md`.
4. **Prefer the code.** Before deleting a comment that explains unclear code, see whether a better name, a narrower type, an extracted function or a test would make the comment unnecessary. Do that in the same change.
5. **Delete.** Use `delete-comments.mjs`, then check what it left:
   - An emptied `catch {}` fails `no-empty`. Return a value, use `.catch(() => undefined)` on a promise, or extract a small parse helper that returns `undefined`.
   - Read the diff for anything that is not a comment removal.
6. **Verify.** Run the affected workspaces' typecheck, lint and tests, then `npm run check:comments`.
7. **Bank the reduction.** `npm run check:comments:update`, and commit `comment-suppressions.json` with the deletions.

## Rules

- Never add a prose comment, including in the comment tooling itself.
- Register entries are in the present tense: what the code does and why. No history, no "we changed".
- A changed decision updates its register entry in the same pull request. A reversed one gets a superseding ADR.
- When unsure whether a comment is a decision record or a tautology, delete it.
- When unsure whether a comment is stale, read the code it names. If the code disagrees, it is stale.
