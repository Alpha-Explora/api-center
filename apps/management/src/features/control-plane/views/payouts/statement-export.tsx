"use client";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/patterns/panel";
import { useStatementDownload } from "../../view-models/payouts";
import { useProjectEnvironment } from "../../view-models/project-environment";

export function csvCell(value: string | null | undefined) {
  const raw = value ?? "";
  const safe = /^[\s\uFEFF]*[=+@-]/.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function StatementExport({ operator }: { operator: boolean }) {
  const { kind } = useProjectEnvironment();
  const statement = useStatementDownload();
  const [month, setMonth] = useState(() => new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Manila", year: "numeric", month: "2-digit",
  }).format(new Date()));
  const [busy, setBusy] = useState(false);

  async function download() {
    setBusy(true);
    try {
      const data = await statement(month, operator);
      const fields = ["type", "id", "related", "reference", "amount", "currency", "status", "created",
        ...(operator ? ["provider", "merchant"] : [])];
      const rows = [
        ["projectCode", "projectId", "environment", "month", "asOf", ...fields],
        ...data.records.map(record => [data.code, data.projectId, data.environment, data.month, data.asOf,
          ...fields.map(field => record[field])]),
        ...data.journal.map(entry => [data.code, data.projectId, data.environment, data.month, data.asOf,
          "journal", "", "", entry.kind, entry.amount, "PHP", "", "", ...(operator ? ["", ""] : [])]),
      ];
      const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${data.code}-${kind}-${month}.csv`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Statement unavailable");
    } finally {
      setBusy(false);
    }
  }

  return <Panel title="Monthly payment records">
    <p className="text-sm text-muted-foreground">Payments and refunds by creation month in Manila, plus recorded journal totals.
      Amounts are in minor units. Keep journal totals separate from transaction totals.</p>
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <input aria-label="Statement month" className="rounded-md border px-3 py-2 text-sm" type="month"
        value={month} onChange={event => setMonth(event.target.value)} />
      <Button variant="outline" disabled={busy || !month} onClick={download}>
        {busy ? "Preparing…" : operator ? "Export operator CSV" : "Export CSV"}
      </Button>
    </div>
  </Panel>;
}
