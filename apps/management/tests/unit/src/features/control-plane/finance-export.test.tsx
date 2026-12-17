import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StatementExport, csvCell } from "@/features/control-plane/views/payouts/statement-export";
import { FinancePanel } from "@/features/control-plane/views/payouts/finance-panel";
import { statementSchema } from "@/features/control-plane/data/payouts";

const fetchReport = vi.hoisted(() => vi.fn());
const preview = vi.hoisted(() => vi.fn());
const finance = vi.hoisted(() => vi.fn());
vi.mock("@/features/control-plane/view-models/payouts", () => ({
  useStatementDownload: () => fetchReport, useProjectFinance: finance, usePricePreview: () => ({reset:vi.fn(),mutate:preview}),
}));
vi.mock("@/features/control-plane/view-models/project-environment", () => ({
  useProjectEnvironment: () => ({ kind: "live" }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("exports the selected month without operator fields", async () => {
  const data = statementSchema.parse(process.env.APICENTER_VERIFY_STATEMENT ?
    JSON.parse(process.env.APICENTER_VERIFY_STATEMENT) : {
      projectId: "project", code: "CODE", month: "2026-01", environment: "live", asOf: "2026-01-01",
      records: [{ type: "payment", id: "p1", reference: "=test", amount: "500", currency: "PHP" }], journal: [],
    });
  fetchReport.mockResolvedValue(data);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  let csv = "";
  vi.stubGlobal("Blob", class { constructor(parts: string[]) { csv = parts.join(""); } });
  vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() });
  render(<StatementExport operator={false} />);
  fireEvent.change(screen.getByLabelText("Statement month"), { target: { value: data.month } });
  fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
  await waitFor(() => expect(click).toHaveBeenCalledOnce());
  expect(fetchReport).toHaveBeenCalledWith(data.month,false);
  expect(csv.split("\r\n")[0]).not.toMatch(/provider|merchant/);
  expect(csv.includes(csvCell(data.code))).toBe(true);
  expect(data.records.length).toBeGreaterThan(0);
  expect(data.records.every(record => csv.includes(csvCell(record.id)) && csv.includes(csvCell(record.amount)))).toBe(true);
  expect(csvCell('  =danger')).toBe('"\'  =danger"');
});

it("shows a deficit and prevents project users from seeing operator actions", () => {
  finance.mockReturnValue({ query: { data: {
    code: "DEMO", balance: "-12300", gross: "0", unreconciled: "0", settled: "0", reserved: "0",
    fees: "0", losses: "12300", committed: "0", transit: "0", disbursed: "0", requests: [], disputes: [],
  } }, change: {} });
  render(<FinancePanel operator={false} />);
  expect(screen.getByText("Funding deficit")).toBeTruthy();
  expect(screen.getByText("−₱123.00")).toBeTruthy();
  expect(screen.queryByText("Submit for review")).toBeNull();
});

function renderOperator() {
  const mutate = vi.fn();
  finance.mockReturnValue({ query: { data: {
    code: "DEMO", balance: "0", gross: "0", unreconciled: "0", settled: "0", reserved: "0",
    fees: "0", losses: "0", committed: "0", transit: "0", disbursed: "0", requests: [], disputes: [],
  } }, change: { mutate } });
  render(<FinancePanel operator />);
  return mutate;
}

it("submits a project fee proposal once with the selected terms", () => {
  const mutate = renderOperator();
  fireEvent.click(screen.getByText("Propose a fee or adjustment"));
  for (const [label, value] of [["Percentage", "6"], ["Fixed fee (PHP)", "0"], ["Fee profile name", "Shop standard 6%"],
    ["Evidence or reason", "Project pricing"]]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
  expect(mutate).toHaveBeenCalledOnce();
  expect(mutate.mock.calls[0][0]).toMatchObject({ kind: "policy", bps: 600, fixed: 0, evidence: "Project pricing",
    rules: { name: "Shop standard 6%", scope: "project", processing: "project", platform: "project", refund: "retain" } });
});

it("keeps APICenter pricing separate from project commission and payee overrides", () => {
  const mutate = renderOperator();
  fireEvent.click(screen.getByText("Propose a fee or adjustment"));
  for (const [label, value] of [["Percentage", "1"], ["Fixed fee (PHP)", "0"], ["Fee profile name", "Marketplace"],
    ["Evidence or reason", "Signed agreement"], [/^Business model/, "marketplace"], ["Project commission (%)", "6"]] as const) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Add payee override" }));
  fireEvent.change(screen.getByLabelText("Override payee ID"), { target: { value: "pye_example" } });
  fireEvent.change(screen.getAllByLabelText("Project commission (%)")[1], { target: { value: "4.25" } });
  fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
  expect(mutate).toHaveBeenCalledOnce();
  expect(mutate.mock.calls[0][0]).toMatchObject({
    kind: "policy", bps: 100, fixed: 0,
    rules: { scope: "project", revenue: {
      model: "marketplace", commission: { bps: 600, fixed: 0 }, overrides: { pye_example: { bps: 425, fixed: 0 } },
      autoReconcile: false, withdrawal: { mode: "manual" },
    } },
  });
});

it("submits an adjustment through the same review button", () => {
  const mutate = renderOperator();
  fireEvent.click(screen.getByText("Propose a fee or adjustment"));
  fireEvent.change(screen.getByLabelText(/^Action/), { target: { value: "reserve" } });
  fireEvent.change(screen.getByLabelText("APICenter payment ID"), { target: { value: "pay_example" } });
  fireEvent.change(screen.getByLabelText("Amount (PHP)"), { target: { value: "100" } });
  fireEvent.change(screen.getByLabelText("Evidence or reason"), { target: { value: "Reserve request" } });
  fireEvent.click(screen.getByRole("button", { name: "Submit for review" }));
  expect(mutate).toHaveBeenCalledOnce();
  expect(mutate.mock.calls[0][0]).toMatchObject({ kind: "reserve", resourceId: "pay_example", amount: 10000 });
});

it("compares fees without submitting a proposal", () => {
  const mutate = renderOperator();
  fireEvent.click(screen.getByText("Preview current fees"));
  fireEvent.change(screen.getByLabelText("Payment (PHP)"), { target: { value: "150" } });
  fireEvent.click(screen.getByRole("button", { name: "Compare methods" }));
  expect(preview).toHaveBeenCalledWith({ amount: 15000, share: 0 });
  expect(mutate).not.toHaveBeenCalled();
});
