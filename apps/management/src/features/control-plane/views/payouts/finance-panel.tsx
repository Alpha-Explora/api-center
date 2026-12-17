"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/patterns/panel";
import { ErrorPanel } from "@/components/patterns/notices";
import { CommissionFields, commissionInput, type Revenue } from "./revenue-fields";
import { PolicyFields, policyRules, PolicySummary } from "./policy-fields";
import { useProjectFinance, usePricePreview } from "../../view-models/payouts";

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

export function FinancePanel({ operator, canManage=false }: { operator: boolean; canManage?:boolean }) {
  const { query, change } = useProjectFinance(operator);
  const [kind, setKind] = useState("policy");
  const [source, setSource] = useState<string>();
  if (query.error) return <ErrorPanel error={query.error} title="Finance records unavailable" />;
  const data = query.data;
  if (!data) return <p>Loading project balances…</p>;
  const deficit = BigInt(data.balance) < BigInt(0);
  const pending = deficit && BigInt(data.unreconciled) >= -BigInt(data.balance) && data.losses === "0";
  const income = data.earnings;
  const terms=data.policy?.rules?.revenue as Revenue|undefined;
  const figures = [
    ...(income && (income.marketplace || terms || income.earned !== "0" || income.pending !== "0") ? [
      ["Pending project earnings",income.pending],["Settled project earnings",income.earned],["Available project earnings",income.available],
      ["Reserved withdrawals",income.reserved],["Withdrawn project earnings",income.withdrawn],
    ] : []),
    ["Gross payments", data.gross], ["Unreconciled", data.unreconciled], ["Settled", data.settled],
    ["Fees", data.fees], ["Processing fees",data.processing??"0"], ["Platform fees",data.commission??"0"], ["Net losses", data.losses], ["Reserved", data.reserved],
    ["Payee commitments", data.committed], ["In transit", data.transit], ["Disbursed", data.disbursed],
  ];
  const field = "block w-full rounded-md border bg-background px-3 py-2 text-sm";
  return <Panel title={data.code + " · Shared wallet"} description="Parent merchant · All time · Philippine pesos"
    actions={<Button variant="outline" size="sm" onClick={() => query.refetch()}>Refresh</Button>}>
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <div><p className="text-sm">{pending ? "Commitments awaiting settlement" : deficit ? "Funding deficit" : "Uncommitted funds"}</p>
        <strong className={deficit ? "text-2xl text-destructive" : "text-2xl"}>{php(data.balance)}</strong></div>
      <p className="text-sm">{income?.marketplace && !terms ? "Marketplace commission" : "APICenter fee"} {((data.policy?.bps ?? 0) / 100).toFixed(2)}% + {php(data.policy?.fixed ?? "0")}</p>
    </div>
    <p className="mt-2 text-sm text-muted-foreground">{pending ? "Paid orders are awaiting reconciliation. No funds are available against these orders yet." : deficit ? "Review losses and record verified recoveries before releasing funds." :
      "Only approved entries affect settled funds. This figure does not confirm wallet liquidity."}</p>
    {income?.nextAvailability && <p className="text-sm">Earliest provider availability {new Date(income.nextAvailability).toLocaleString("en-PH",{timeZone:"Asia/Manila"})} PHT. Deposit timing can differ.</p>}
    <PolicySummary rules={data.policy?.rules} />
    {canManage && terms?.model==="marketplace" && <details className="mt-4"><summary className="cursor-pointer">Propose project commission</summary>
      <form key={JSON.stringify(terms)} className="grid gap-3 py-3 text-sm sm:grid-cols-2" onSubmit={e=>{
        e.preventDefault();
        const form=new FormData(e.currentTarget);
        change.mutate({kind:"projectCommission",source:crypto.randomUUID(),evidence:form.get("agreement"),...commissionInput(form)});
      }}>
        <CommissionFields field={field} initial={terms}/>
        <label>Agreement reference<input className={field} name="agreement" required minLength={3} maxLength={400}/></label>
        <Button type="submit" disabled={change.isPending}>Request commission approval</Button>
      </form>
    </details>}
    {data.beneficiaries?.map(b=><div key={b.id} className="my-3 space-y-1 border-t pt-3 text-sm">
      <strong>{b.approved?"Project beneficiary":"Beneficiary awaiting review"} · {b.name} · {b.payeeId} · •••• {b.last4}</strong>
      <p>{b.requester} · {b.evidence}</p>
      {!b.valid && <p>Destination or verification changed. Submit a fresh request.</p>}
      {operator && b.approved===null && <div className="flex gap-2">{[false,true].map(approve=><Button key={String(approve)}
        disabled={change.isPending || (approve && !b.valid)} variant={approve?"default":"outline"} size="sm"
        onClick={()=>change.mutate({kind:"beneficiaryDecision",id:b.id,approve})}>{approve?"Approve beneficiary":"Reject"}</Button>)}</div>}
    </div>)}
    {canManage && !operator && change.isSuccess && <p role="status">Proposal submitted for independent review.</p>}
    {canManage && !operator && change.error && <ErrorPanel error={change.error} title="Proposal could not be submitted"/>}
    <PricePreview/>
    <dl className="mt-4 grid grid-cols-2 gap-4 border-t pt-4 sm:grid-cols-3">
      {figures.map(([label, value]) => <div key={label}><dt className="text-sm text-muted-foreground">{label}</dt>
        <dd className="font-medium tabular-nums">{php(value)}</dd></div>)}
    </dl>
    {!!data.revenueByPayee?.length && <details className="mt-4"><summary className="cursor-pointer">Revenue by payee · top 100 by proceeds</summary>
      <div className="overflow-x-auto"><table className="w-full text-left text-sm">
        <thead><tr>{["Payee","Payments","Gross shares","Project commission","Payee proceeds"].map(k=><th key={k} className="p-2">{k}</th>)}</tr></thead>
        <tbody>{data.revenueByPayee.map(r=><tr key={r.payeeId}>{[r.payeeId,r.payments,php(r.gross),php(r.commission),php(r.proceeds)].map((x,i)=><td className="p-2" key={i}>{x}</td>)}</tr>)}</tbody>
      </table></div><p className="text-sm">Includes unsettled shares. Excludes cancelled shares. Refund adjustments are shown in the journal.</p>
    </details>}
    {!!data.statements?.length && <details className="mt-4"><summary>Monthly journal totals</summary>
      {data.statements.map(s=><p key={s.month}>{s.month} · {Object.entries(s.totals).map(([k,v])=>k+" "+php(v)).join(" · ")}</p>)}</details>}
    {operator && <>
      {!!data.portfolio?.length && <details className="mt-4"><summary>All projects by payment method</summary>
        <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm">
          <thead><tr>{["Project","Method","Payments","Gross","Processing","Commission","Unsettled","Refunds","Disputes"].map(k=><th key={k} className="p-2">{k}</th>)}</tr></thead>
          <tbody>{data.portfolio.map(r=><tr key={r.code+r.method}>{[r.code,r.method,r.payments,php(r.gross),php(r.processing),php(r.commission),r.pending,r.refunds,r.disputes].map((v,i)=><td key={i} className="p-2">{v}</td>)}</tr>)}</tbody>
        </table></div></details>}
      <details className="mt-5 border-t pt-4">
        <summary className="cursor-pointer font-medium">Propose a fee or adjustment</summary>
        <form className="mt-3 grid gap-3 text-sm sm:grid-cols-2" onChange={() => setSource(undefined)} onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const values = new FormData(form);
          const token = source ?? crypto.randomUUID();
          setSource(token);
          const details = kind === "policy" ? { bps: Math.round(Number(values.get("percent")) * 100),
            fixed: Math.round(Number(values.get("fixed")) * 100),rules:policyRules(values) } :
            { resourceId: String(values.get("payment")).trim(), amount: Math.round(Number(values.get("amount")) * 100) };
          change.mutate({ kind, source: token, evidence: values.get("reason"), ...details }, {
            onSuccess: () => { form.reset(); setSource(undefined); setKind("policy"); },
          });
        }}>
          <label>Action<select className={field} value={kind} onChange={event => setKind(event.target.value)}>
            {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          {kind === "policy" ? <><label>Percentage<input required name="percent" type="number" min="0" max="100" step="0.01" className={field} /></label>
            <label>Fixed fee (PHP)<input required name="fixed" type="number" min="0" step="0.01" className={field} /></label><PolicyFields key={String(change.isSuccess)} field={field}/></> :
            <><label>APICenter payment ID<input name="payment" required className={field} /></label>
              <label>Amount (PHP)<input required type="number" name="amount" min="0.01" step="0.01" className={field} /></label></>}
          <label>Evidence or reason<input name="reason" required minLength={3} maxLength={400} className={field} /></label>
          <p className="text-muted-foreground">A different operator must approve. No funds are transferred. Fee changes apply to new payments.</p>
          <Button type="submit" disabled={change.isPending}>Submit for review</Button>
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
          <PolicySummary rules={row.rules}/>
          <p>{row.resource_id} {row.evidence}</p><p className="text-muted-foreground">{row.requested_by}</p></div>
        {row.approved === null ? <div className="flex gap-2">{[false, true].map(approve =>
          <Button key={String(approve)} disabled={change.isPending} variant={approve ? "default" : "outline"} size="sm"
            onClick={() => change.mutate({ kind: "decision", id: row.id, approve })}>{approve ? "Approve" : "Reject"}</Button>)}</div>
          : <span>{row.approved ? "Approved" : "Rejected"} by {row.reviewed_by}</span>}
      </div>)}
    </>}
  </Panel>;
}

function PricePreview(){
  const preview=usePricePreview();
  return <details className="mt-4"><summary className="cursor-pointer">Preview current fees</summary>
    <form className="my-3 flex flex-wrap items-end gap-3 text-sm" onChange={()=>preview.reset()} onSubmit={e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      preview.mutate({amount:Math.round(Number(data.get("amount"))*100),share:Math.round(Number(data.get("share"))*100)});
    }}>
      <label>Payment (PHP)<input className="block border rounded p-2" type="number" min="0.01" step="0.01" name="amount" required/></label>
      <label>Payee share (PHP)<input className="block border rounded p-2" type="number" min="0" max="50000" step="0.01" name="share" defaultValue="0"/></label>
      <Button type="submit" disabled={preview.isPending}>Compare methods</Button>
    </form>
    {preview.error && <ErrorPanel error={preview.error} title="Preview unavailable"/>}
    {preview.data?.quotes.map(q=><p key={q.method} className="py-1 text-sm"><strong>{q.method}</strong> · Processing {php(String(q.processing))} · Platform {php(String(q.platform))}{q.marketplaceCommission ? " · Marketplace commission "+php(String(q.marketplaceCommission)) : ""} · Payee {php(String(q.allocations[0]?.amount??0))} · Project {php(String(q.projectNet))} {q.reason && "· Blocked · "+q.reason.replaceAll("_"," ")}</p>)}
    <p className="text-xs">Estimates only. Cards use the international rate. Actual fees come from settlement.</p>
  </details>;
}
