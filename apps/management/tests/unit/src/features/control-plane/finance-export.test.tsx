import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StatementExport, csvCell } from "@/features/control-plane/views/payouts/statement-export";
import { FinancePanel } from "@/features/control-plane/views/payouts/finance-panel";
import { statementSchema } from "@/features/control-plane/data/payouts";

const fetchReport = vi.hoisted(() => vi.fn());
const finance = vi.hoisted(() => vi.fn());
vi.mock("@/features/control-plane/view-models/payouts", () => ({
  useStatementDownload: () => fetchReport, useProjectFinance: finance, usePricePreview: () => ({reset:vi.fn(),mutate:vi.fn()}),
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
