"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/patterns/panel";
import { ErrorPanel } from "@/components/patterns/notices";
import { useProjectFinance } from "../../view-models/payouts";

function php(raw: string) {
  const amount = BigInt(raw);
  const value = amount < BigInt(0) ? -amount : amount;
  return (amount < BigInt(0) ? "−" : "") + "₱" + (value / BigInt(100)).toLocaleString("en-PH") + "." + String(value % BigInt(100)).padStart(2, "0");
}

const actions = {
  policy: "Set platform fee", reserve: "Reserve funds", release: "Release reserve", dispute: "Record dispute",
  recovery: "Record recovered funds", refund: "Record refund", processing_fee: "Record provider fee",
  manual_payout: "Record completed manual payout",
};

export function FinancePanel({ operator }: { operator: boolean }) {
  const { query, change } = useProjectFinance(operator);
  const [kind, setKind] = useState("policy");
  const [source, setSource] = useState<string>();
  if (query.error) return <ErrorPanel error={query.error} title="Finance records unavailable" />;
  const data = query.data;
  if (!data) return <p>Loading project balances…</p>;
  const deficit = BigInt(data.balance) < BigInt(0);
  const figures = [
    ["Gross payments", data.gross], ["Unreconciled", data.unreconciled], ["Settled", data.settled],
    ["Fees", data.fees], ["Net losses", data.losses], ["Reserved", data.reserved],
    ["Payee commitments", data.committed], ["In transit", data.transit], ["Disbursed", data.disbursed],
  ];
  const field = "block w-full rounded-md border bg-background px-3 py-2 text-sm";
  return <Panel title={data.code + " · Shared wallet"} description="Parent merchant · All time · Philippine pesos"
    actions={<Button variant="outline" size="sm" onClick={() => query.refetch()}>Refresh</Button>}>
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <div><p className="text-sm">{deficit ? "Funding deficit" : "Uncommitted funds"}</p>
        <strong className={deficit ? "text-2xl text-destructive" : "text-2xl"}>{php(data.balance)}</strong></div>
      <p className="text-sm">Platform fee {((data.policy?.bps ?? 0) / 100).toFixed(2)}% + {php(data.policy?.fixed ?? "0")}</p>
    </div>
    <p className="mt-2 text-sm text-muted-foreground">{deficit ? "Review losses and record verified recoveries before releasing funds." :
      "Only approved entries affect settled funds. This figure does not confirm wallet liquidity."}</p>
    <dl className="mt-4 grid grid-cols-2 gap-4 border-t pt-4 sm:grid-cols-3">
      {figures.map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className="font-medium tabular-nums">{php(value)}</dd></div>)}
    </dl>
    {operator && <>
      <details className="mt-5 border-t pt-4">
        <summary className="cursor-pointer font-medium">Propose a fee or adjustment</summary>
        <form className="mt-3 grid gap-3 text-sm sm:grid-cols-2" onChange={() => setSource(undefined)} onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const values = new FormData(form);
          const token = source ?? crypto.randomUUID();
          setSource(token);
          const details = kind === "policy" ? { bps: Math.round(Number(values.get("percent")) * 100),
            fixed: Math.round(Number(values.get("fixed")) * 100) } :
            { resourceId: String(values.get("payment")).trim(), amount: Math.round(Number(values.get("amount")) * 100) };
          change.mutate({ kind, source: token, evidence: values.get("reason"), ...details }, {
            onSuccess: () => { form.reset(); setSource(undefined); setKind("policy"); },
          });
        }}>
          <label>Action<select className={field} value={kind} onChange={event => setKind(event.target.value)}>
            {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          {kind === "policy" ? <><label>Percentage<input required name="percent" type="number" min="0" max="100" step="0.01" className={field} /></label>
            <label>Fixed fee (PHP)<input required name="fixed" type="number" min="0" step="0.01" className={field} /></label></> :
            <><label>APICenter payment ID<input name="payment" required className={field} /></label>
              <label>Amount (PHP)<input required type="number" name="amount" min="0.01" step="0.01" className={field} /></label></>}
          <label>Evidence or reason<input name="reason" required minLength={3} maxLength={400} className={field} /></label>
          <p className="text-muted-foreground">A different operator must approve. No funds are transferred. Fee changes apply to new payments.</p>
          <Button disabled={change.isPending}>Submit for review</Button>
        </form>
      </details>
      {change.error && <ErrorPanel error={change.error} title="Finance change was not recorded" />}
      {change.isSuccess && <p role="status" className="mt-2 text-sm">Saved. Review the updated entries below.</p>}
      {data.disputes.length > 0 && <details className="mt-5"><summary className="cursor-pointer">Recent dispute events ({data.disputes.length})</summary>
        {data.disputes.map((event,index) => <p key={index} className="mt-2 text-sm">{event.dispute_id} · {event.status} · {event.currency === "PHP" ?
          php(event.amount) : event.amount + " minor units " + event.currency} · {event.resource_id ?? "Unassigned across the parent wallet"}</p>)}
      </details>}
      <h3 className="mt-5 font-medium">Finance review</h3>
      {!data.requests.length && <p className="mt-2 text-sm text-muted-foreground">No entries to review.</p>}
      {data.requests.map(row => <div key={row.id} className="mt-3 flex flex-wrap justify-between gap-3 border-t pt-3 text-sm">
        <div className="min-w-0 break-words"><strong>{row.kind.replaceAll("_", " ")} · {row.kind === "policy" ?
          (row.bps / 100) + "% + " + php(row.fixed) : php(row.amount)}</strong>
          {row.fee !== "0" && <span> · Fee {php(row.fee)}</span>}
          <p>{row.resource_id} {row.evidence}</p><p className="text-muted-foreground">{row.requested_by}</p></div>
        {row.approved === null ? <div className="flex gap-2">{[false, true].map(approve =>
          <Button key={String(approve)} disabled={change.isPending} variant={approve ? "default" : "outline"} size="sm"
            onClick={() => change.mutate({ kind: "decision", id: row.id, approve })}>{approve ? "Approve" : "Reject"}</Button>)}</div>
          : <span>{row.approved ? "Approved" : "Rejected"} by {row.reviewed_by}</span>}
      </div>)}
    </>}
  </Panel>;
}
