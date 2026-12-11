#!/usr/bin/env node
/**
 * Workspace layout and cross-workspace import rules for the npm workspaces under apps/* and packages/*.
 *
 * A workspace may reach another workspace only through its package name, and only when its own
 * package.json declares that package as a dependency. It may not:
 *  - use a relative or absolute path that leaves its own directory (for example
 *    `../../../sms/src/store` from the gateway, or `../../apps/gateway/src/x` from the SDK);
 *  - deep-import another workspace's source (`@apicenter/runtime/src/...`);
 *  - import a workspace package it does not declare.
 *
 * Imports are read with the TypeScript scanner, so static imports, `export ... from`, `import type`,
 * dynamic `import()` and `require()` all count, and import-shaped text inside strings does not.
 * scripts/check-boundaries.js runs these rules too.
 */
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

const REQUIRED_FILES = [
  "apps/gateway/src/main.ts",
  "apps/gateway/package.json",
  "apps/gateway/tsconfig.json",
  "apps/payments/package.json",
  "apps/management/package.json",
  "packages/contracts/package.json",
  "packages/sdk/package.json",
];

const CODE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION_FILE_PATTERN = /\.d\.(?:ts|mts|cts)$/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "coverage", "out", ".next", ".source", ".turbo", ".git"]);

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/** Expands the root package.json `workspaces` globs (only the `dir/*` form is used here). */
function listWorkspaces(repoRoot) {
  const rootManifest = path.join(repoRoot, "package.json");
  if (!fs.existsSync(rootManifest)) return [];
  const patterns = readJson(rootManifest).workspaces ?? [];
  const workspaces = [];
  for (const pattern of patterns) {
    const dirs = pattern.endsWith("/*")
      ? fs.existsSync(path.join(repoRoot, pattern.slice(0, -2)))
        ? fs.readdirSync(path.join(repoRoot, pattern.slice(0, -2)), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => `${pattern.slice(0, -2)}/${entry.name}`)
        : []
      : [pattern];
    for (const dir of dirs) {
      const manifestPath = path.join(repoRoot, dir, "package.json");
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = readJson(manifestPath);
      workspaces.push({
        dir,
        name: manifest.name,
        dependencies: new Set(Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        })),
      });
    }
  }
  return workspaces;
}

function collectCodeFiles(repoRoot, dir, results = []) {
  const absolute = path.join(repoRoot, dir);
  if (!fs.existsSync(absolute)) return results;
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const relPath = `${dir}/${entry.name}`;
    if (entry.isDirectory()) collectCodeFiles(repoRoot, relPath, results);
    else if (CODE_FILE_PATTERN.test(entry.name) && !DECLARATION_FILE_PATTERN.test(entry.name)) results.push(relPath);
  }
  return results;
}

/** Every module specifier in a file: static and type imports, re-exports, import() and require(). */
function readModuleSpecifiers(content) {
  return ts.preProcessFile(content, true, true).importedFiles.map((file) => file.fileName);
}

function packageNameOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function isInside(relPath, dir) {
  return relPath === dir || relPath.startsWith(`${dir}/`);
}

function collectWorkspaceImportViolations(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = path.resolve(repoRoot);
  const workspaces = listWorkspaces(root);
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const onlyFiles = options.files ? new Set(options.files.map(toPosix)) : undefined;
  const violations = [];

  for (const workspace of workspaces) {
    for (const relPath of collectCodeFiles(root, workspace.dir)) {
      if (onlyFiles && !onlyFiles.has(relPath)) continue;
      const content = fs.readFileSync(path.join(root, relPath), "utf8");
      for (const specifier of readModuleSpecifiers(content)) {
        if (specifier.startsWith(".") || path.isAbsolute(specifier) || specifier.startsWith("/")) {
          const target = toPosix(path.relative(root, path.resolve(root, path.dirname(relPath), specifier)));
          if (isInside(target, workspace.dir)) continue;
          const owner = workspaces.find((candidate) => isInside(target, candidate.dir));
          violations.push({
            file: relPath,
            reason: owner
              ? `Import "${specifier}" reaches into ${owner.dir} by path; import ${owner.name} by package name and declare it in ${workspace.dir}/package.json`
              : `Import "${specifier}" leaves ${workspace.dir} (resolves to ${target}); a workspace may only import its own files and declared packages`,
          });
          continue;
        }

        const target = byName.get(packageNameOf(specifier));
        if (!target || target === workspace) continue;
        if (!workspace.dependencies.has(target.name)) {
          violations.push({
            file: relPath,
            reason: `Import "${specifier}" uses workspace package ${target.name}, which ${workspace.dir}/package.json does not declare`,
          });
        }
        if (/\/src(?:\/|$)/.test(specifier.slice(target.name.length))) {
          violations.push({
            file: relPath,
            reason: `Import "${specifier}" deep-imports ${target.name} source; import the package entry point instead`,
          });
        }
      }
    }
  }

  return violations;
}

function collectLayoutViolations(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = REQUIRED_FILES
    .filter((relPath) => !fs.existsSync(path.join(repoRoot, relPath)))
    .map((relPath) => ({ file: relPath, reason: "Required workspace file is missing" }));
  if (fs.existsSync(path.join(repoRoot, "src"))) {
    violations.push({ file: "src", reason: "Root src/ must remain absent after the gateway move" });
  }
  return violations;
}

function main() {
  const violations = [...collectLayoutViolations(), ...collectWorkspaceImportViolations()];
  if (violations.length > 0) {
    console.error("APICenter monorepo boundary check failed:");
    for (const violation of violations) console.error(`- ${violation.file}: ${violation.reason}`);
    process.exit(1);
  }
  console.log("APICenter monorepo boundary check passed.");
}

if (require.main === module) {
  main();
}

module.exports = {
  collectLayoutViolations,
  collectWorkspaceImportViolations,
  listWorkspaces,
  readModuleSpecifiers,
};
