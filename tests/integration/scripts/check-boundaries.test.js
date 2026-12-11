const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { collectStaleAllowlistViolations, runBoundaryChecks } = require("../../../scripts/check-boundaries.js");

function run(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

function withTempRepo(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apic-boundary-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.join(root, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

run("keeps the public contract list and legacy baseline pointing at files that exist", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  assert.deepEqual(collectStaleAllowlistViolations(repoRoot), []);
});

run("reports public contract paths and baseline entries that do not exist", () => {
  withTempRepo({ "scripts/boundary-legacy-imports.json": JSON.stringify(["apps/a.ts -> apps/b.ts"]) }, (repoRoot) => {
    const reasons = collectStaleAllowlistViolations(repoRoot).map((violation) => violation.reason).join("\n");
    assert.match(reasons, /PUBLIC_SERVICE_CONTRACT_FILES lists apps\/gateway\/src\/domains\/auth-security\/auth\/guards\/scoped-admin\.guard\.ts, which does not exist/);
    assert.match(reasons, /Baseline entry "apps\/a\.ts -> apps\/b\.ts" names apps\/a\.ts, which does not exist/);
  });
});

run("fails Prisma access to a model another context owns", () => {
  withTempRepo({
    "prisma/schema.prisma": 'model RegistryChangeRequest {\n  id String @id\n  @@schema("apic_governance")\n}\n\nmodel QuotaEvaluation {\n  id String @id\n  @@schema("apic_runtime")\n}\n',
    "apps/gateway/src/domains/runtime-ops/analytics/bad.ts": "export const x = async (prisma) => prisma.registryChangeRequest.create({ data: {} });\n",
    "apps/gateway/src/domains/runtime-ops/analytics/good.ts": "export const y = async (tx) => tx.quotaEvaluation.create({ data: {} });\n",
  }, (repoRoot) => {
    const violations = runBoundaryChecks({ repoRoot });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, "apps/gateway/src/domains/runtime-ops/analytics/bad.ts");
    assert.match(violations[0].reason, /Prisma access to RegistryChangeRequest \(apic_governance\) from runtime_operations.*owner is governance/);
  });
});

run("allows a baselined Prisma access and reports a baseline entry for a missing file", () => {
  withTempRepo({
    "prisma/schema.prisma": 'model RegistryChangeRequest {\n  id String @id\n  @@schema("apic_governance")\n}\n',
    "apps/gateway/src/domains/runtime-ops/analytics/old.ts": "export const x = async (prisma) => prisma.registryChangeRequest.create({ data: {} });\n",
    "scripts/boundary-legacy-prisma-access.json": JSON.stringify([
      "apps/gateway/src/domains/runtime-ops/analytics/old.ts -> RegistryChangeRequest",
      "apps/gateway/src/domains/runtime-ops/analytics/gone.ts -> RegistryChangeRequest",
    ]),
  }, (repoRoot) => {
    assert.deepEqual(runBoundaryChecks({ repoRoot }), []);
    const stale = collectStaleAllowlistViolations(repoRoot).map((violation) => violation.reason).join("\n");
    assert.match(stale, /gone\.ts -> RegistryChangeRequest" names apps\/gateway\/src\/domains\/runtime-ops\/analytics\/gone\.ts/);
  });
});

run("fails direct cross-context imports of internal services", () => {
  withTempRepo(
    {
      "apps/gateway/src/domains/runtime-ops/analytics/bad.ts":
        'import { RegistryInternalService } from "../../control-plane/registry-internal.service";\nexport const x = RegistryInternalService;\n',
      "apps/gateway/src/domains/control-plane/registry-internal.service.ts": "export class RegistryInternalService {}\n",
    },
    (repoRoot) => {
      const violations = runBoundaryChecks({ repoRoot });
      assert.match(
        violations.map((violation) => violation.reason).join("\n"),
        /Cross-context import.*registry-internal\.service\.ts/,
      );
    },
  );
});

run("fails alias imports that reach another context's internals", () => {
  withTempRepo({
    "apps/gateway/tsconfig.json": JSON.stringify({ compilerOptions: { paths: {
      "@control-plane/*": ["src/domains/control-plane/*"],
    } } }),
    "apps/gateway/src/domains/runtime-ops/analytics/bad.ts":
      'import { RegistryInternalService } from "@control-plane/registry-internal.service";\n',
    "apps/gateway/src/domains/control-plane/registry-internal.service.ts":
      'export class RegistryInternalService {}\n',
  }, (repoRoot) => {
    const violations = runBoundaryChecks({ repoRoot });
    assert.match(violations.map((violation) => violation.reason).join("\n"),
      /Cross-context import.*registry-internal\.service\.ts/);
  });
});

run("allows public module and dto imports across contexts", () => {
  withTempRepo(
    {
      "apps/gateway/src/domains/runtime-ops/analytics/good.ts":
        'import { RegistryModule } from "../../control-plane/registry.module";\nimport { RegistryDto } from "../../control-plane/registry.dto";\nexport const x = [RegistryModule, RegistryDto];\n',
      "apps/gateway/src/domains/control-plane/registry.module.ts": "export class RegistryModule {}\n",
      "apps/gateway/src/domains/control-plane/registry.dto.ts": "export class RegistryDto {}\n",
    },
    (repoRoot) => {
      const violations = runBoundaryChecks({ repoRoot });
      assert.equal(violations.length, 0);
    },
  );
});

run("fails raw SQL against another bounded context schema", () => {
  withTempRepo(
    {
      "apps/gateway/src/domains/runtime-ops/analytics/bad-sql.ts":
        "export const sql = \"select * from apic_governance.approval_requests\";\n",
    },
    (repoRoot) => {
      const violations = runBoundaryChecks({ repoRoot });
      assert.match(
        violations.map((violation) => violation.reason).join("\n"),
        /Schema-qualified access to apic_governance/,
      );
    },
  );
});

run("fails Prisma schemas without a bounded-context owner", () => {
  withTempRepo(
    {
      "prisma/schema.prisma":
        'model Mystery {\n  id String @id\n  @@schema("apic_unknown")\n}\n',
    },
    (repoRoot) => {
      const violations = runBoundaryChecks({ repoRoot });
      assert.match(
        violations.map((violation) => violation.reason).join("\n"),
        /No bounded-context owner is defined for schema apic_unknown/,
      );
    },
  );
});

// Cross-workspace rules: the temp repo is a small npm workspace tree like the real one.
const workspaceRepo = (files) => ({
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/*", "packages/*"] }),
  "apps/gateway/package.json": JSON.stringify({ name: "@apicenter/gateway", dependencies: { "@apicenter/runtime": "*" } }),
  "apps/sms/package.json": JSON.stringify({ name: "@apicenter/sms" }),
  "apps/sms/src/store.ts": "export const store = 1;\n",
  "apps/webhooks/package.json": JSON.stringify({ name: "@apicenter/webhooks" }),
  "apps/webhooks/src/signature.ts": "export const sign = 1;\n",
  "packages/runtime/package.json": JSON.stringify({ name: "@apicenter/runtime" }),
  "packages/runtime/src/index.js": "module.exports = {};\n",
  "packages/sdk/package.json": JSON.stringify({ name: "@alpha-explora/apicenter-sdk" }),
  ...files,
});
const reasonsFor = (repoRoot, file) =>
  runBoundaryChecks({ repoRoot }).filter((violation) => violation.file === file).map((violation) => violation.reason).join("\n");

run("fails a relative import into another workspace even when the path does not name apps/", () => {
  const file = "apps/gateway/src/domains/payments/features/bad.ts";
  withTempRepo(workspaceRepo({ [file]: 'import { store } from "../../../../../sms/src/store";\nexport const x = store;\n' }), (repoRoot) => {
    assert.match(reasonsFor(repoRoot, file), /reaches into apps\/sms by path; import @apicenter\/sms by package name/);
  });
});

run("fails gateway imports of the webhooks runtime source", () => {
  const file = "apps/gateway/src/bad.ts";
  withTempRepo(workspaceRepo({ [file]: 'export { sign } from "../../webhooks/src/signature";\n' }), (repoRoot) => {
    assert.match(reasonsFor(repoRoot, file), /reaches into apps\/webhooks by path/);
  });
});

run("fails dynamic import() and require() that cross workspaces", () => {
  const file = "apps/gateway/src/lazy.ts";
  withTempRepo(workspaceRepo({
    [file]: 'export const a = () => import("../../sms/src/store");\nexport const b = require("../../webhooks/src/signature");\n',
  }), (repoRoot) => {
    const reasons = reasonsFor(repoRoot, file);
    assert.match(reasons, /"\.\.\/\.\.\/sms\/src\/store" reaches into apps\/sms/);
    assert.match(reasons, /"\.\.\/\.\.\/webhooks\/src\/signature" reaches into apps\/webhooks/);
  });
});

run("fails SDK imports of gateway internals and of files outside every workspace", () => {
  const file = "packages/sdk/src/client.ts";
  withTempRepo(workspaceRepo({
    [file]: 'import { config } from "../../../apps/gateway/src/config/app";\nimport data from "../../../scripts/data.json";\nexport { config, data };\n',
  }), (repoRoot) => {
    const reasons = reasonsFor(repoRoot, file);
    assert.match(reasons, /reaches into apps\/gateway by path/);
    assert.match(reasons, /leaves packages\/sdk \(resolves to scripts\/data\.json\)/);
  });
});

run("fails undeclared workspace packages and deep imports of a workspace's source", () => {
  const undeclared = "apps/sms/src/uses-runtime.ts";
  const deep = "apps/gateway/src/deep.ts";
  withTempRepo(workspaceRepo({
    [undeclared]: 'import { x } from "@apicenter/runtime";\nexport { x };\n',
    [deep]: 'import { y } from "@apicenter/runtime/src/adapters/pg";\nexport { y };\n',
  }), (repoRoot) => {
    assert.match(reasonsFor(repoRoot, undeclared), /uses workspace package @apicenter\/runtime, which apps\/sms\/package\.json does not declare/);
    assert.match(reasonsFor(repoRoot, deep), /deep-imports @apicenter\/runtime source/);
  });
});

run("allows declared packages, own files, and import-shaped text inside strings", () => {
  withTempRepo(workspaceRepo({
    "apps/gateway/src/ok.ts":
      'import { x } from "@apicenter/runtime";\nimport { y } from "./local";\nexport const snippet = `import { ApiCenter } from "../../sms/src/store";`;\nexport { x, y };\n',
    "apps/gateway/src/local.ts": "export const y = 1;\n",
  }), (repoRoot) => {
    assert.deepEqual(runBoundaryChecks({ repoRoot }), []);
  });
});
