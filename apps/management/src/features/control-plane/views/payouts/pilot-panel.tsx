"use client";
import { useEffect, useState } from "react";
import { FeatureAccess } from "@/components/patterns/feature-access";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/patterns/panel";
import { ErrorPanel } from "@/components/patterns/notices";
import { describeDestination, formatCentavos, type Payee } from "../../model/payouts";
import { usePayee, useEarningsWithdrawal, usePayoutOverview, usePayoutSettings, useProjectFinance, usePilotSend } from "../../view-models/payouts";
import { ProjectPayoutSwitch } from "./project-payout-switch";

export function PilotPanel({payees,operator,canManage=false}:{payees:Payee[];operator:boolean;canManage?:boolean}) {
  const {query,change}=useProjectFinance(operator);
  const beneficiary=query.data?.earnings?.beneficiary;
  const [proof,setProof]=useState("");
  const send=usePilotSend();
  const overview=usePayoutOverview();
  const settings=usePayoutSettings();
  const [id,select]=useState("");
  const [amount,setAmount]=useState("100");
  const [hours,setHours]=useState(4);
  const [exception,setException]=useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  const [confirmed,confirm]=useState("");
  const [typed,setTyped]=useState("");
  const [lookup,setLookup]=useState<string|null>(null);
  const verified=usePayee(lookup);
  const withdrawal=useEarningsWithdrawal();
  const recipient=verified.data;
  const eligible=payees.filter(p=>p.status==="active" && p.verification && p.destination);
  const matched=recipient && recipient.id===lookup && !verified.error && recipient.status==="active" && recipient.verification && recipient.destination ? recipient : undefined;
  if(matched && !eligible.some(p=>p.id===matched.id)) eligible.push(matched);
  const active=query.data?.pilot;
  const gross=Math.round(Number(amount)*100);
  const valid=(typed ? matched?.id===id && !verified.isFetching : eligible.some(p=>p.id===id)) && /^\d+(\.\d{1,2})?$/.test(amount) && gross>=10000 && gross<=5000000;
  const field="block w-full rounded-md border bg-background px-3 py-2 text-sm";
  const target=active?.gross??gross;
  const wallet=overview.data?.wallet;
  const fee=settings.data?.transferFee??0;
  const request=query.data?.cashouts?.find(r=>r.payeeId===id && Number(r.amount)===gross);
  const sponsored=active?active.sponsored:request?.sponsored;
  const net=target-(!sponsored && settings.data?.feeBearer.cashOut==="payee"?fee:0);
  const available=wallet?.available;
  const policy=settings.data;
  const selected = typed ? matched : eligible.find(p => p.id === id);
  const held = selected?.destinationHoldUntil && Date.parse(selected.destinationHoldUntil) > now;
  const windowOpen = policy?.testingUntil && Date.parse(policy.testingUntil) > now && policy.testingMax;
  const holdException = !!(held && windowOpen && exception);
  const issue=windowOpen && target > windowOpen ? "Amount exceeds the live testing limit."
    : !policy ? "Checking cash-out settings…" : !policy.onDemand
    ? "Ask a platform operator to allow cash-out under Payout settings before requesting a pilot."
    : target<policy.onDemand.minimum || target>policy.onDemand.dailyCap
      ? "Gross must fit the configured cash-out minimum and daily cap."
      : net<policy.minimumPayout ? "Payee receipt must be at least "+formatCentavos(policy.minimumPayout)+" after fees." : "";
  const blocked=!!issue || available==null || !wallet || available-wallet.lowFloatAlert<net+fee || net<=0;
  return <Panel title="One live cash-out" description="A separate operator approves one exact gross amount. Approval never starts a transfer.">
    {windowOpen && <p className="mb-3 text-sm">Live testing · one hold exception up to {formatCentavos(windowOpen)} through {new Date(policy!.testingUntil!).toLocaleString()}.</p>}
    {active?.holdException && <p className="mb-3 text-sm">Approved live test · destination hold waived for this transfer only.</p>}
    {issue && <p className="mb-3 text-sm">{issue}</p>}
    {operator && !issue && blocked && <p className="mb-3 text-sm text-destructive">{available==null?"Cannot verify the live wallet.":"Insufficient wallet funds after fees and the minimum reserve."}</p>}
    {settings.data && net>0 && <p className="mb-3 text-sm">Estimated payee receipt {formatCentavos(net)} · transfer fee {formatCentavos(fee)} · paid by {sponsored?"APICenter (weekly)":settings.data.feeBearer.cashOut}</p>}
    {active ? <div className="space-y-3 text-sm">
      <p>{formatCentavos(active.gross)} gross · {active.payeeId} · ending {active.last4} · expires {new Date(active.expiresAt).toLocaleString()}</p>
      {!active.valid ? <p>Destination or verification changed. Revoke and request again.</p> : operator && <>
        <label><input type="checkbox" checked={confirmed===active.id} onChange={e=>confirm(e.target.checked?active.id:"")} /> I verified the destination, released balance and transfer fee. This sends real money.</label>
        <Button disabled={confirmed!==active.id || send.isPending || blocked || !settings.data || (send.isSuccess && send.variables.id===active.id)}
          onClick={()=>{confirm(""); if(Date.parse(active.expiresAt)<=Date.now()) void query.refetch(); else send.mutate(active);}}>Send approved cash-out</Button>
      </>}
      {operator && <ProjectPayoutSwitch feature="payouts_sending" title="Revoke payout access" />}
    </div> : <div className="space-y-3 text-sm">
      {query.data?.cashouts?.map(r=><div className="flex flex-wrap items-center gap-2" key={r.payeeId}>
        <span>{r.projectWithdrawal?"Project reservation":r.sponsored?"Weekly · fee covered by APICenter":"Merchant request"} · {r.payeeId} · {formatCentavos(Number(r.amount))}{r.expiresAt?" · expires "+new Date(r.expiresAt).toLocaleString():""}</span>
        <Button variant="outline" size="sm" onClick={()=>{setTyped(r.payeeId);setLookup(r.payeeId);select(r.payeeId);
          setAmount(String(Number(r.amount)/100));setException(false);setProof("");withdrawal.reset();}}>Review payee</Button>
      </div>)}
      <div className="flex items-end gap-2">
        <label className="grow">Payee ID<input className={field} placeholder="pye_…" value={typed}
          onChange={e=>{setProof("");setTyped(e.target.value.trim());setLookup(null);select("");setException(false);withdrawal.reset();}} /></label>
        <Button variant="outline" disabled={!/^pye_[a-zA-Z0-9]+$/.test(typed) || verified.isFetching}
          onClick={()=>{if(lookup===typed) void verified.refetch();setLookup(typed);select(typed);}}>Verify payee</Button>
      </div>
      {lookup && <p role="status">{verified.isFetching ? "Checking payee…" : matched
        ? "Verified · "+matched.legalName+" · "+describeDestination(matched.destination)
        : "No active verified payee with a destination found for this project."}</p>}
      {eligible.length ? <div className="grid gap-3 sm:grid-cols-3">
        <label>Verified payee<select className={field} value={id} onChange={e=>{select(e.target.value);setTyped("");setLookup(null);setException(false);withdrawal.reset();}}>
          <option value="">Choose payee</option>{eligible.map(p=><option key={p.id} value={p.id}>{p.legalName} · {describeDestination(p.destination)}</option>)}
        </select></label>
        <label>Exact gross (PHP)<input className={field} type="number" min="100" max="50000" step="0.01" value={amount} onChange={e=>setAmount(e.target.value)} /></label>
        <label>Approval duration<select className={field} value={hours} onChange={e=>setHours(Number(e.target.value))}>
          {[1,4,12,24].map(h=><option key={h} value={h}>{h} h</option>)}</select></label>
      </div> : <p>Register and verify a live payee with a destination before requesting a cash-out.</p>}
      <p>Use whole released allocations after holds. Resolve pending adjustments first. The cash-out fee may reduce what the payee receives.</p>
      {held && windowOpen && <label className="block">
        <input type="checkbox" checked={exception} onChange={e=>setException(e.target.checked)} /> Request a one-time exception to the destination hold. Someone else must verify this destination after the change.
      </label>}
      {held && !holdException && <p>The destination hold applies until {new Date(selected!.destinationHoldUntil!).toLocaleString()}.</p>}
      {query.data?.earnings && (query.data.earnings.marketplace || ["direct","split"].includes(query.data.earnings.model??"") || query.data.earnings.available!=="0") && <div className="space-y-2 rounded-md border p-3">
        {canManage && matched && (!beneficiary?.valid || beneficiary.payeeId!==id) && !query.data.beneficiaries?.some(b=>b.approved===null) && <>
          <label>Project ownership evidence<input className={field} maxLength={400} value={proof} onChange={e=>setProof(e.target.value)}/></label>
          <Button variant="outline" disabled={proof.trim().length<3 || change.isPending || verified.isFetching}
            onClick={()=>change.mutate({kind:"beneficiary",payeeId:id,source:crypto.randomUUID(),evidence:proof.trim()})}>Request beneficiary approval</Button>
          {change.error && <ErrorPanel error={change.error} title="A dedicated verified recipient and ownership evidence are required"/>}
        </>}
        <p>Available project earnings · {formatCentavos(Number(query.data.earnings.available))}</p>
        <p>Reserve earnings only for the approved project beneficiary before requesting cash-out approval. The settlement hold still applies.</p>
        <Button disabled={!beneficiary?.valid || beneficiary.payeeId!==id || !valid || !!issue || !!held || gross>Number(query.data.earnings.available) || withdrawal.isPending || withdrawal.isSuccess}
          onClick={()=>withdrawal.mutate({payeeId:id,amount:gross,requestId:crypto.randomUUID()})}>Reserve project earnings</Button>
        {withdrawal.isSuccess && <p role="status">Project earnings reserved. Request separate approval below when eligible.</p>}
        {withdrawal.error && <ErrorPanel title="Check the payee and available commission" error={withdrawal.error}/>}
      </div>}
      <FeatureAccess feature="payouts.sending" change={{payeeId:id,gross,hours,...(request?{withdrawalId:request.withdrawalId,projectWithdrawal:request.projectWithdrawal}:{}),...(holdException ? {holdException:true} : {})}} requestAccess={valid && !issue && !!query.data}/>
    </div>}
    {send.error && <ErrorPanel error={send.error} title="Check payout history before retrying" />}
    {send.data && <p role="status">Payout {send.data.id} · {send.data.status}</p>}
  </Panel>;
}
