import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ApiError } from "@/lib/api-center/client-core";
import { PilotPanel } from "@/features/control-plane/views/payouts/pilot-panel";
import { PayoutsPage } from "@/features/control-plane/views/payouts/payouts-page";

const payouts = vi.hoisted(() => ({
  finance: vi.fn(),
  overview: vi.fn(),
  linkedAccount: vi.fn(),
  updateLinkedAccount: vi.fn(),
  settings: vi.fn(),
  saveSettings: vi.fn(),
  payees: vi.fn(),
  payee: vi.fn(),
  list: vi.fn(),
  resolve: vi.fn(),
}));
const environment = vi.hoisted(() => ({ canWrite: true, platformAdmin: true, kind: "test" as "test" | "live" }));

vi.mock("@/features/control-plane/data/payouts", () => ({ payouts }));
vi.mock("@/features/control-plane/view-models/use-organization", () => ({ useOrganization: () => ({ platformAdmin: environment.platformAdmin }) }));
vi.mock("@/features/control-plane/view-models/project-environment", () => ({
  RequireEnvironment: ({ children }: { children: React.ReactNode }) => children,
  useProjectEnvironment: () => ({ organizationId: "org_1", project: { id: "prj_1", name: "Marketplace" }, kind: environment.kind, canWrite: environment.canWrite }),
}));

const policy = { schedule: { weekday: 5, hour: 20 }, immediate: false, thresholdCentavos: null, onDemand: { minimum: 10_000, dailyCap: 1_000_000 },
  feeBearer: { scheduled: "platform", cashOut: "payee" }, minimumPayout: 0, transferFee: 1_000,
  settlementHoldDays: 7, requirePayeeVerification: false };
const available = { available: true, reason: null };
const notYet = { available: false, reason: "not_enabled" };
const ready = { transfers: available, linkedAccounts: notYet, payeeWallets: notYet };
const stuck = { id: "po_ab12", payeeId: "pye_1", gross: 72_500, fee: 1_000, net: 72_500, trigger: "schedule", status: "needs_review",
  failureCode: null, createdAt: "2026-11-27T12:05:00Z" };

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <PayoutsPage />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("PayoutsPage", () => {
  beforeEach(() => {
    environment.canWrite = true;
    environment.platformAdmin = true;
    environment.kind = "test";
    payouts.linkedAccount.mockResolvedValue({ environmentEnabled: false, projectEnabled: false,
      providerAvailable: false, collectionMoveAvailable: false, onboarding: null });
    payouts.overview.mockResolvedValue({ wallet: { configured: true, available: 1_250_000, lowFloatAlert: 100_000 }, counts: { needs_review: 1 },
      needsReview: [stuck], nextScheduledAt: "2026-11-27T12:00:00Z", availability: ready });
    payouts.settings.mockResolvedValue(policy);
    payouts.payees.mockResolvedValue({ records: [{ id: "pye_1", externalRef: "PROVIDER-0042", legalName: "Juan Dela Cruz", status: "active",
      destination: { type: "instapay", bic: "GXCHPHM2XXX", accountName: "Juan Dela Cruz", accountNumberLast4: "4567" },
      destinationHoldUntil: null, createdAt: "2026-11-20T00:00:00Z" }] });
    payouts.list.mockResolvedValue({ records: [stuck] });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the wallet balance, the next weekly payout and the cash-out limits", async () => {
    renderPage();
    expect(await screen.findByText("₱12,500.00")).toBeTruthy();
    expect(screen.getByText("Friday 8:00 PM")).toBeTruthy();
    expect(screen.getByText("₱100.00 minimum, ₱10,000.00 a day")).toBeTruthy();
    expect(screen.getAllByText("GCash •••• 4567").length).toBeGreaterThan(0);
  });

  it("shows sending payouts as coming soon while the payout wallet is not set", async () => {
    payouts.overview.mockResolvedValue({ wallet: { configured: false, available: null, lowFloatAlert: 0 }, counts: {}, needsReview: [],
      nextScheduledAt: null, availability: { ...ready, transfers: { available: false, reason: "wallet_not_configured" } } });
    renderPage();
    expect(await screen.findByText("Sending payouts")).toBeTruthy();
    expect(screen.getAllByText("Coming soon").length).toBeGreaterThan(0);
    expect(screen.getByText(/payouts runbook/)).toBeTruthy();
  });

  it("labels the simulated test wallet", async () => {
    payouts.overview.mockResolvedValue({ wallet: { configured: true, available: 100_000_000, lowFloatAlert: 0, simulated: true }, counts: {},
      needsReview: [], nextScheduledAt: null, availability: ready });
    renderPage();
    expect(await screen.findByText(/Simulated test wallet/)).toBeTruthy();
    expect(screen.getByText("₱1,000,000.00")).toBeTruthy();
  });

  it("looks up a payee outside the first page and clears verification on change", async () => {
    environment.kind="live";
    payouts.payee.mockResolvedValue({id:"pye_external",legalName:"Verified recipient",status:"active",
      verification:{verifiedAt:"2026-12-14T00:00:00Z"},destination:{type:"wallet",accountNumberLast4:"8765"}});
    payouts.finance.mockResolvedValue({pilot:null});
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
    render(<QueryClientProvider client={client}><TooltipProvider><PilotPanel payees={[]} operator={false}/></TooltipProvider></QueryClientProvider>);
    const field=await screen.findByLabelText("Payee ID");
    fireEvent.change(field,{target:{value:"pye_external"}});
    fireEvent.click(screen.getByText("Verify payee"));
    expect(await screen.findByText(/Verified · Verified recipient/)).toBeTruthy();
    expect(payouts.payee).toHaveBeenCalledWith(expect.objectContaining({projectId:"prj_1",kind:"live"}),"pye_external");
    fireEvent.change(field,{target:{value:"pye_missing"}});
    expect(screen.queryByText(/Verified · Verified recipient/)).toBeNull();
    payouts.payee.mockRejectedValue(new Error("Not found"));
    fireEvent.click(screen.getByText("Verify payee"));
    expect(await screen.findByText(/No active verified payee/)).toBeTruthy();
  });

  it("explains live pilot approval", async () => {
    environment.kind = "live";
    payouts.overview.mockResolvedValue({ wallet: { configured: true, available: 1_250_000, lowFloatAlert: 100_000 }, counts: {}, needsReview: [],
      nextScheduledAt: null, availability: { ...ready, transfers: { available: false, reason: "not_enabled" } } });
    renderPage();
    expect(await screen.findByText(/Live cash-outs require an approved request/)).toBeTruthy();
    expect((await screen.findAllByText("Not available in live yet")).length).toBeGreaterThan(0);
    expect(screen.queryByText("₱12,500.00")).toBeNull();
  });

  it("shows the project merchant account as coming soon while linked accounts are off", async () => {
    renderPage();
    expect(await screen.findByText("Project merchant account")).toBeTruthy();
    expect(await screen.findByText("Coming soon")).toBeTruthy();
  });

  it("lets project members switch on the merchant account in test", async () => {
    payouts.linkedAccount.mockResolvedValue({ environmentEnabled: true, projectEnabled: false,
      providerAvailable: true, collectionMoveAvailable: false, onboarding: null });
    environment.platformAdmin = false;
    renderPage();
    const panel = (await screen.findByText("Off for this project. Turn it on to try it in test.")).closest("section") as HTMLElement;
    expect(within(panel).getByRole("button", { name: "Enable for project" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("Project payout access")).toBeTruthy();
  });

  it("limits the live merchant account switch to platform operators", async () => {
    environment.kind = "live";
    payouts.linkedAccount.mockResolvedValue({ environmentEnabled: true, projectEnabled: false,
      providerAvailable: true, collectionMoveAvailable: false, onboarding: null });
    environment.platformAdmin = false;
    renderPage();
    expect(await screen.findByText("Not enabled for this project yet. A platform operator enables it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable for project" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows a newly issued verification link in the panel", async () => {
    payouts.linkedAccount.mockResolvedValue({ environmentEnabled: true, projectEnabled: true, providerAvailable: true,
      collectionMoveAvailable: false, onboarding: { id: "lac_fixture", status: "verification_pending",
        nextAction: "await_verification", attempts: 0, walletOnly: false, declineReason: null, verification: null } });
    payouts.updateLinkedAccount.mockResolvedValue({ url: "https://identity.example.test/link-fixture", expiresAt: "2026-11-26T04:00:00Z" });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Reissue verification link" }));
    expect(await screen.findByText("This link is shown once. Reissue it if it is lost.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("https://identity.example.test/link-fixture")).toBeNull();
  });

  it("resolving a payout requires a note and posts the outcome", async () => {
    payouts.resolve.mockResolvedValue({ ...stuck, status: "failed" });
    renderPage();
    expect(await screen.findByText("AB12")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resolve po_ab12" }));
    fireEvent.click(await screen.findByText("Mark as failed"));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Mark as failed" });
    fireEvent.click(confirm);
    expect(payouts.resolve).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "No transfer with this reference" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(payouts.resolve).toHaveBeenCalledWith({ organizationId: "org_1", projectId: "prj_1", kind: "test" }, "po_ab12",
      "failed", "No transfer with this reference"));
  });

  it("lets only platform operators resolve payouts or change settings", async () => {
    environment.platformAdmin = false;
    renderPage();
    await screen.findByText("₱12,500.00");
    expect(screen.queryByRole("button", { name: "Resolve po_ab12" })).toBeNull();
    const settingsButton = screen.getByRole("button", { name: /Payout settings/ });
    expect(settingsButton.hasAttribute("disabled")).toBe(true);
  });

  it("limits live testing to manual payouts and at most 500 pesos", async () => {
    environment.kind = "live";
    payouts.settings.mockResolvedValue({ ...policy, requirePayeeVerification: true });
    payouts.saveSettings.mockImplementation(async (_scope, body) => body);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: /Payout settings/ }));
    fireEvent.click(await screen.findByLabelText("Live testing mode"));
    const limit = screen.getByLabelText("Maximum gross (₱)");
    const save = screen.getByRole("button", { name: "Save settings" });
    fireEvent.change(limit, { target: { value: "501" } });
    fireEvent.click(save);
    expect(await screen.findByText(/Choose a gross limit/)).toBeTruthy();
    fireEvent.change(limit, { target: { value: "500" } });
    fireEvent.click(save);
    await waitFor(() => expect(payouts.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ kind: "live" }),
      expect.objectContaining({ testingMax: 50000, skipTestHold: false, schedule: null, requirePayeeVerification: true })));
  });

  it("saves settings with amounts converted from pesos", async () => {
    payouts.saveSettings.mockImplementation(async (_scope, body) => body);
    renderPage();
    await screen.findByText("₱12,500.00");
    fireEvent.click(screen.getByRole("button", { name: /Payout settings/ }));
    const minimum = await screen.findByLabelText("Minimum (₱)");
    fireEvent.click(screen.getByLabelText(/Skip the destination hold/));
    fireEvent.change(minimum, { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText("Day"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Settlement hold (days)"), { target: { value: "10" } });
    fireEvent.click(screen.getByLabelText("Require a verification record before paying"));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(payouts.saveSettings).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      schedule: { weekday: 1, hour: 20 }, onDemand: { minimum: 20_000, dailyCap: 1_000_000 },
      settlementHoldDays: 10, skipTestHold: true, testingMax: null, requirePayeeVerification: true })));
  });

  it("surfaces an API failure with its message", async () => {
    payouts.list.mockRejectedValue(new ApiError("Payment runtime unavailable", 502, "PAYMENT_UPSTREAM_UNREACHABLE"));
    renderPage();
    expect(await screen.findByText("Payouts could not be loaded")).toBeTruthy();
  });
});
