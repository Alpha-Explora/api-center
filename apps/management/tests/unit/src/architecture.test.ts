// Layering rules for the console, checked by reading the source. scripts/check-boundaries.js covers the
// monorepo; these cover the console's own layers.
//
// 1. Views (features/*/views/**) and shared components (components/**) render; they do not fetch. They read
//    and change data only through view-model hooks, so each query is defined once and each change refreshes
//    the cache in one place. They may not import a data/ module or call React Query themselves.
// 2. Nothing a "use client" module imports, directly or through other modules, may be under lib/server, so
//    server code (the platform secret, google-auth-library) stays out of browser bundles. Every lib/server
//    module also imports server-only, which fails the Next.js build; this test reports the import chain sooner.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src");
const SERVER = join(SRC, "lib", "server");

/** Modules allowed to use React Query directly although they live under components/, with the reason. */
const QUERY_CLIENT_EXCEPTIONS: Record<string, string> = {
  // Clears every cached query when the person signs in or out, so nothing of another person's shows.
  "components/management-auth-gate.tsx": "session lifecycle",
  // ErrorPanel's Try again refetches whichever queries failed; it reads and changes no data itself.
  "components/patterns/notices.tsx": "generic retry",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const toPosix = (path: string) => relative(SRC, path).split("\\").join("/");

type Import = { specifier: string; typeOnly: boolean; names: string };

/** Static imports and re-exports of a module; `import type` and `export type` are type-only. */
function importsOf(source: string): Import[] {
  const found: Import[] = [];
  const pattern = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']|(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    if (match[4]) found.push({ specifier: match[4], typeOnly: false, names: "" });
    else {
      const names = match[2];
      // `import { type A, type B } from` is type-only as well.
      const inner = names.match(/^\{([\s\S]*)\}$/)?.[1];
      const everyNameIsType = inner !== undefined && inner.split(",").every((name) => !name.trim() || /^type\s/.test(name.trim()));
      found.push({ specifier: match[3], typeOnly: Boolean(match[1]) || everyNameIsType, names });
    }
  }
  return found;
}

function resolveImport(from: string, specifier: string): string | undefined {
  let base: string;
  if (specifier.startsWith("@/")) base = join(SRC, specifier.slice(2));
  else if (specifier.startsWith(".")) base = resolve(dirname(from), specifier);
  else return undefined;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

const files = sourceFiles(SRC);
const sources = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));

describe("console layering", () => {
  const views = files.filter((file) => {
    const path = toPosix(file);
    return /^features\/[^/]+\/views\//.test(path) || (path.startsWith("components/") && !path.startsWith("components/ui/"));
  });

  it("finds the views it checks", () => {
    expect(views.length).toBeGreaterThan(40);
  });

  it("keeps views and components off the data layer", () => {
    const violations = views.flatMap((file) =>
      importsOf(sources.get(file)!)
        .filter((entry) => !entry.typeOnly)
        .filter((entry) => {
          const target = resolveImport(file, entry.specifier);
          return target !== undefined && /\/data\//.test(toPosix(target));
        })
        .map((entry) => `${toPosix(file)} imports ${entry.specifier}`),
    );
    expect(violations).toEqual([]);
  });

  it("leaves queries, mutations and cache refreshes to view-models", () => {
    const violations = views
      .filter((file) => !QUERY_CLIENT_EXCEPTIONS[toPosix(file)])
      .flatMap((file) =>
        importsOf(sources.get(file)!)
          .filter((entry) => entry.specifier === "@tanstack/react-query" && !entry.typeOnly)
          .map((entry) => `${toPosix(file)} imports ${entry.names} from @tanstack/react-query`),
      );
    expect(violations).toEqual([]);
  });
});

describe("server code stays out of the browser", () => {
  it("no client module reaches lib/server through its imports", () => {
    const clientEntries = files.filter((file) => /^\s*["']use client["']/.test(sources.get(file)!));
    expect(clientEntries.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const entry of clientEntries) {
      const seen = new Set<string>([entry]);
      const queue: { file: string; path: string[] }[] = [{ file: entry, path: [toPosix(entry)] }];
      while (queue.length) {
        const { file, path } = queue.shift()!;
        for (const imported of importsOf(sources.get(file) ?? "")) {
          if (imported.typeOnly) continue;
          const target = resolveImport(file, imported.specifier);
          if (!target || seen.has(target)) continue;
          seen.add(target);
          if (target.startsWith(SERVER)) {
            violations.push([...path, toPosix(target)].join(" -> "));
            continue;
          }
          queue.push({ file: target, path: [...path, toPosix(target)] });
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("no module under lib/server is a client module", () => {
    const clientServerModules = files.filter((file) => file.startsWith(SERVER) && /^\s*["']use client["']/.test(sources.get(file)!));
    expect(clientServerModules.map(toPosix)).toEqual([]);
  });
});
