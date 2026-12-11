import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("apicenter-webhooks-live manifest", () => {
  it("keeps CPU allocated after the response", () => {
    const manifest = JSON.parse(
      readFileSync(join(__dirname, "../../../../infra/gcp/cloud-run/workspace/apicenter-webhooks-live.json"), "utf8"),
    );

    expect(manifest.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"]).toBe("false");
  });
});
