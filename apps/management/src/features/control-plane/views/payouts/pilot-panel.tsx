"use client";
import { useState } from "react";
import { FeatureAccess } from "@/components/patterns/feature-access";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/patterns/panel";
import { ErrorPanel } from "@/components/patterns/notices";
import { describeDestination, formatCentavos, type Payee } from "../../model/payouts";
import { usePayoutOverview, usePayoutSettings, useProjectFinance, usePilotSend } from "../../view-models/payouts";
import { ProjectPayoutSwitch } from "./project-payout-switch";

export function PilotPanel({payees,operator}:{payees:Payee[];operator:boolean}) {
  const {query}=useProjectFinance(operator);
  const send=usePilotSend();
  const overview=usePayoutOverview();
  const settings=usePayoutSettings();
  const [id,select]=useState("");
  const [amount,setAmount]=useState("100");
  const [hours,setHours]=useState(1);
  const [confirmed,confirm]=useState("");
  const eligible=payees.filter(p=>p.status==="active" && p.verification && p.destination);
  const active=query.data?.pilot;
  const gross=Math.round(Number(amount)*100);
  const valid=eligible.some(p=>p.id===id) && /^\d+(\.\d{1,2})?$/.test(amount) && gross>=10000 && gross<=5000000;
  const field="block w-full rounded-md border bg-background px-3 py-2 text-sm";
  const target=active?.gross??gross;
  const wallet=overview.data?.wallet;
  const fee=settings.data?.transferFee??0;
  const net=target-(settings.data?.feeBearer.cashOut==="payee"?fee:0);
  const available=wallet?.available;
  const policy=settings.data;
  const issue=!policy ? "Checking cash-out settings…" : !policy.onDemand
    ? "Ask a platform operator to allow cash-out under Payout settings before requesting a pilot."
    : target<policy.onDemand.minimum || target>policy.onDemand.dailyCap
      ? "Gross must fit the configured cash-out minimum and daily cap."
      : net<policy.minimumPayout ? "Payee receipt must be at least "+formatCentavos(policy.minimumPayout)+" after fees." : "";
  const blocked=!!issue || available==null || !wallet || available-wallet.lowFloatAlert<net+fee || net<=0;
  return <Panel title="One live cash-out" description="A separate operator approves one exact gross amount. Approval never starts a transfer.">
    {issue && <p className="mb-3 text-sm">{issue}</p>}
    {operator && !issue && blocked && <p className="mb-3 text-sm text-destructive">{available==null?"Cannot verify the live wallet.":"Insufficient wallet funds after fees and the minimum reserve."}</p>}
    {settings.data && net>0 && <p className="mb-3 text-sm">Estimated payee receipt {formatCentavos(net)} · transfer fee {formatCentavos(fee)} · paid by {settings.data.feeBearer.cashOut}</p>}
    {active ? <div className="space-y-3 text-sm">
      <p>{formatCentavos(active.gross)} gross · {active.payeeId} · ending {active.last4} · expires {new Date(active.expiresAt).toLocaleString()}</p>
      {!active.valid ? <p>Destination or verification changed. Revoke and request again.</p> : operator && <>
        <label><input type="checkbox" checked={confirmed===active.id} onChange={e=>confirm(e.target.checked?active.id:"")} /> I verified the destination, released balance and transfer fee. This sends real money.</label>
        <Button disabled={confirmed!==active.id || send.isPending || blocked || !settings.data || (send.isSuccess && send.variables.id===active.id)}
          onClick={()=>{confirm(""); if(Date.parse(active.expiresAt)<=Date.now()) void query.refetch(); else send.mutate(active);}}>Send approved cash-out</Button>
      </>}
      {operator && <ProjectPayoutSwitch feature="payouts_sending" title="Revoke payout access" />}
    </div> : <div className="space-y-3 text-sm">
      {eligible.length ? <div className="grid gap-3 sm:grid-cols-3">
        <label>Verified payee<select className={field} value={id} onChange={e=>select(e.target.value)}>
          <option value="">Choose payee</option>{eligible.map(p=><option key={p.id} value={p.id}>{p.legalName} · {describeDestination(p.destination)}</option>)}
        </select></label>
        <label>Exact gross (PHP)<input className={field} type="number" min="100" max="50000" step="0.01" value={amount} onChange={e=>setAmount(e.target.value)} /></label>
        <label>Approval duration<select className={field} value={hours} onChange={e=>setHours(Number(e.target.value))}>
          {[1,4,12,24].map(h=><option key={h} value={h}>{h} h</option>)}</select></label>
      </div> : <p>Register and verify a live payee with a destination before requesting a cash-out.</p>}
      <p>Use whole released allocations after holds. Resolve pending adjustments first. The cash-out fee may reduce what the payee receives.</p>
      <FeatureAccess feature="payouts.sending" change={{payeeId:id,gross,hours}} requestAccess={valid && !issue && !!query.data}/>
    </div>}
    {send.error && <ErrorPanel error={send.error} title="Check payout history before retrying" />}
    {send.data && <p role="status">Payout {send.data.id} · {send.data.status}</p>}
  </Panel>;
}
