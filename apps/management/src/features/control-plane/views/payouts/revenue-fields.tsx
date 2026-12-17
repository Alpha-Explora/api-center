"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

type Rate = { bps:number; fixed:number };
export type Revenue = {
  model:"direct"|"marketplace"|"split";
  commission:Rate;
  overrides:Record<string,Rate>;
  refund:"retain"|"proportional"|"full";
  autoReconcile:boolean;
  withdrawal?:{mode:string;weekday:number;threshold:number};
};

export function commissionInput(form:FormData) {
  const rate=(i:number)=>({bps:Math.round(Number(form.getAll("projectPercent")[i])*100),
    fixed:Math.round(Number(form.getAll("projectFixed")[i])*100)});
  return {commission:rate(0),overrides:Object.fromEntries(form.getAll("overridePayee").map((id,i)=>[String(id),rate(i+1)]))};
}

export function revenueInput(form:FormData) {
  const model=form.get("revenueModel");
  if(!model) return undefined;
  return {model,withdrawal:{mode:form.get("reservationMode"),weekday:Number(form.get("reservationDay")),threshold:Math.round(Number(form.get("threshold"))*100)},refund:form.get("projectRefund"),autoReconcile:form.has("automaticSettlement"),
    ...(model==="marketplace"?commissionInput(form):{commission:{bps:0,fixed:0},overrides:{}})};
}

export function CommissionFields({field,initial}:{field:string;initial?:Revenue}) {
  const [rows,setRows]=useState(()=>Object.entries(initial?.overrides??{}).map(([id,rate])=>({id,rate,key:id})));
  const fields=(rate?:Rate)=><>
    <label>Project commission (%)<input className={field} name="projectPercent" type="number" required min="0" max="100" step="0.01" defaultValue={rate?rate.bps/100:undefined}/></label>
    <label>Fixed per share (PHP)<input className={field} name="projectFixed" type="number" required min="0" step="0.01" defaultValue={rate?rate.fixed/100:0}/></label>
  </>;
  return <>
    {fields(initial?.commission)}
    <p className="sm:col-span-2">Submit each merchant’s gross share. APICenter deducts commission once per share. Overrides replace the default for that payee.</p>
    {rows.map(row=><fieldset key={row.key} className="grid gap-2 border-t py-2 sm:col-span-2 sm:grid-cols-2">
      <label>Override payee ID<input className={field} required pattern="pye_[a-zA-Z0-9]+" name="overridePayee" defaultValue={row.id}/></label>
      <Button type="button" variant="outline" onClick={()=>setRows(rows.filter(r=>r!==row))}>Remove override</Button>
      {fields(row.rate)}
    </fieldset>)}
    <Button type="button" variant="outline" onClick={()=>setRows([...rows,{id:"",rate:{bps:0,fixed:0},key:crypto.randomUUID()}])}>Add payee override</Button>
  </>;
}

export function RevenueFields({field}:{field:string}) {
  const [model,setModel]=useState("");
  return <fieldset className="grid gap-3 rounded-md border p-3 sm:col-span-2 sm:grid-cols-2">
    <legend>Project earnings</legend>
    <label>Business model<select name="revenueModel" className={field} value={model} onChange={e=>setModel(e.target.value)}>
      <option value="">Platform fees only</option><option value="direct">Direct merchant</option>
      <option value="marketplace">Marketplace</option><option value="split">Revenue sharing</option>
    </select></label>
    {model && <>
      <label>Project earnings on refunds<select name="projectRefund" className={field} defaultValue="proportional">
        <option value="retain">Retain</option><option value="proportional">Reverse proportionally</option><option value="full">Reverse on first refund</option>
      </select></label>
      {model==="marketplace" ? <CommissionFields field={field}/> : <p>{model==="direct"?"The project receives net sales. No payee allocations.":"Payees receive their specified shares. The project receives the remaining net proceeds."}</p>}
      <label className="sm:col-span-2"><input name="automaticSettlement" type="checkbox"/> Automatically reconcile verified parent deposits</label>
      <label>Withdrawal reservations<select name="reservationMode" className={field}>
        <option value="manual">Manual</option><option value="automatic">At threshold during daily check</option><option value="weekly">Weekly</option>
      </select></label>
      <label>Threshold (PHP)<input type="number" name="threshold" min="100" max="50000" step="0.01" defaultValue="110" required className={field}/></label>
      <label>Weekly reservation day (Manila)<select name="reservationDay" className={field}>
        {["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"].map((day,i)=><option key={day} value={i+1}>{day}</option>)}
      </select></label>
      <p>Every transfer still needs independent approval.</p>
      <p className="sm:col-span-2">Only for this project. Keep subsidies off. The percentage and fixed fee above are APICenter charges.</p>
    </>}
  </fieldset>;
}

export function RevenueSummary({terms}:{terms:Revenue}) {
  const label=(rate:Rate)=>rate.bps/100+"% + ₱"+(rate.fixed/100).toFixed(2);
  return <div className="text-sm"><p>Model · {terms.model} · Project refunds · {terms.refund} · Settlement review · {terms.autoReconcile?"automatic for exact matches":"manual"}</p>
    {terms.withdrawal && <p>Reservations · {terms.withdrawal.mode} · ₱{(terms.withdrawal.threshold/100).toFixed(2)} threshold {terms.withdrawal.mode==="weekly"?"· day "+terms.withdrawal.weekday+" (Monday = 1)":""}</p>}
    {terms.model==="marketplace" && <><p>Project commission · {label(terms.commission)} per gross share</p>
      {Object.entries(terms.overrides).map(([id,rate])=><p key={id}>{id} · {label(rate)}</p>)}</>}
  </div>;
}
