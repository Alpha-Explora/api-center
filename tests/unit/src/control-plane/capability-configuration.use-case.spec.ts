import { CapabilityConfigurationUseCase } from "../../../../apps/gateway/src/domains/control-plane/capability-configuration.use-case";
import type { ConsoleActor } from "../../../../apps/gateway/src/domains/control-plane/console-access.policy";

const scope = { organizationId: "6f1c1d1e-0000-4000-8000-0000000000a1", projectId: "prj_aaaaaaaaaaaaaaaaaaaaaaaa", environmentKind: "test" as const };
const platform: ConsoleActor = { kind: "platform", id: "platform" };

/** Two runtimes' settings, changed only by a PUT that succeeds. */
function runtimes(failing: { capability: string; times: number } | undefined) {
  const settings: Record<string, Record<string, unknown>> = {
    sms: { dailyLimit: 100, allowedPrefixes: null, senderId: "Acme" },
    otp: { dailyLimit: 100, allowedPrefixes: null, codeLength: 6 },
  };
  let failures = failing?.times ?? 0;
  const configure = jest.fn(async (_scope: unknown, capability: string, method: string, body?: Record<string, unknown>) => {
    if (method === "GET") return { ...settings[capability] };
    if (failing?.capability === capability && failures > 0) {
      failures -= 1;
      throw Object.assign(new Error(`The ${capability} runtime is unavailable`), { status: 502 });
    }
    settings[capability] = { ...settings[capability], ...body };
    return { ...settings[capability] };
  });
  return { settings, configure };
}

function useCase(configure: jest.Mock) {
  return new CapabilityConfigurationUseCase({ configure } as never, {} as never);
}

describe("SMS and OTP share one delivery policy", () => {
  it("writes a policy change to both runtimes", async () => {
    const { settings, configure } = runtimes(undefined);
    await useCase(configure).write(scope, "sms", { dailyLimit: 250, senderId: "Acme" }, platform);
    expect(settings.sms).toMatchObject({ dailyLimit: 250 });
    expect(settings.otp).toMatchObject({ dailyLimit: 250, codeLength: 6 });
  });

  it("puts the sibling back when the requested runtime refuses the change", async () => {
    const { settings, configure } = runtimes({ capability: "sms", times: 1 });
    await expect(useCase(configure).write(scope, "sms", { dailyLimit: 250, allowedPrefixes: ["+63"] }, platform)).rejects.toMatchObject({
      status: 502,
    });
    expect(settings.sms).toMatchObject({ dailyLimit: 100, allowedPrefixes: null });
    expect(settings.otp).toMatchObject({ dailyLimit: 100, allowedPrefixes: null });
  });

  it("leaves the requested runtime untouched when the sibling refuses the change", async () => {
    const { settings, configure } = runtimes({ capability: "sms", times: 1 });
    await expect(useCase(configure).write(scope, "otp", { dailyLimit: 250, codeLength: 8 }, platform)).rejects.toMatchObject({ status: 502 });
    expect(settings.otp).toMatchObject({ dailyLimit: 100, codeLength: 6 });
    expect(settings.sms).toMatchObject({ dailyLimit: 100 });
  });

  it("writes a change without policy fields to the requested runtime only", async () => {
    const { configure } = runtimes(undefined);
    await useCase(configure).write(scope, "otp", { codeLength: 8 }, platform);
    expect(configure.mock.calls.map(([, capability, method]) => `${method} ${capability}`)).toEqual(["PUT otp"]);
  });
});
