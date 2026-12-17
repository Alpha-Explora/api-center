import { RevenueFields, RevenueSummary, revenueInput, type Revenue } from "./revenue-fields";

const methods = ["qrph","gcash","paymaya","card"];
const names = ["QR Ph","GCash","Maya","Cards"];
export function policyRules(values:FormData){
  const number=(key:string)=>values.get(key)?Math.round(Number(values.get(key))*100):undefined;
  const date=(key:string)=>values.get(key)?new Date(String(values.get(key))).toISOString():undefined;
  return {revenue:revenueInput(values),name:values.get("profile")||undefined,scope:values.get("scope"),start:date("start"),end:date("end"),
    minimum:number("min"),maximum:number("max"),minimumNet:number("margin"),
    tierAt:number("volume"),tierBps:number("discount"),refund:values.get("refund"),
    processing:values.get("processing"),platform:values.get("platform"),allowDeficit:values.has("subsidy"),
    methods:Object.fromEntries(methods.flatMap(m=>{
      const minimum=number(m+"Min"),maximum=number(m+"Max"),enabled=!values.has(m+"Off");
      return enabled && !minimum && maximum===undefined?[]:[[m,{enabled,minimum:minimum??0,maximum}]];
    }))};
}

export function PolicyFields({field}:{field:string}){
  const amount=(key:string,label:string)=><label key={key}>{label}<input name={key} type="number" className={field} step="0.01" min={key==="volume"?0.01:0} max={key==="discount"?100:20000000}/></label>;
  return <>
    <RevenueFields field={field}/>
    <label>Fee profile name<input className={field} name="profile" maxLength={80}/></label>
    <label>Apply to<select name="scope" className={field}><option value="project">This project</option>
      <option value="newProjects">All future projects in this environment</option></select></label>
    <label>Starts (local time)<input name="start" className={field} type="datetime-local"/></label>
    <label>Expires (local time)<input name="end" className={field} type="datetime-local"/></label>
    {amount("min","Minimum platform fee (PHP)")}{amount("max","Maximum platform fee (PHP)")}
    {amount("volume","Monthly settled volume threshold (PHP)")}{amount("discount","Rate after threshold (%)")}
    {["processing","platform"].map(k=><label key={k}>{k==="processing"?"Processing":"Platform"} fee paid by
      <select name={k} className={field}><option value="project">Project</option><option value="payees">Payees, proportional to shares</option></select></label>)}
    <label>APICenter fee on refunds<select className={field} name="refund"><option value="retain">Retain</option>
      <option value="proportional">Return proportionally</option></select></label>
    {amount("margin","Minimum project proceeds (PHP)")}
    <label className="sm:col-span-2"><input type="checkbox" name="subsidy"/> Allow project-funded losses and waive minimum proceeds</label>
    <p className="sm:col-span-2">Payee deductions use estimates. The project covers settlement differences. Method limits disable unrestricted payment links.</p>
    {methods.map((m,i)=><fieldset key={m} className="grid grid-cols-2 gap-2 border-t pt-2 sm:col-span-2">
      <label className="col-span-2"><input type="checkbox" name={m+"Off"}/> Disable {names[i]}</label>
      {amount(m+"Min",names[i]+" minimum (PHP)")}{amount(m+"Max",names[i]+" maximum (PHP)")}</fieldset>)}
  </>;
}

export function PolicySummary({rules}:{rules?:Record<string,unknown>}){
  if (!rules || !Object.keys(rules).length) return null;
  return <div className="text-sm">
    <strong>{rules.scope==="newProjects"?"Global default for future projects":"Project profile"} · {String(rules.name??"Standard")}</strong>
    <p>{String(rules.start??"On approval")} to {String(rules.end??"no expiry")} · Processing paid by {String(rules.processing??"project")} · Platform fee paid by {String(rules.platform??"project")}</p>
    {!!rules.revenue && <RevenueSummary terms={rules.revenue as Revenue}/>}
    <p>APICenter refunds · {String(rules.refund??"retain")} {rules.allowDeficit?"· Project losses allowed":""}</p>
    {["minimum","maximum","minimumNet","tierAt","tierBps"].map((k,i)=>typeof rules[k]==="number"?
      <p key={k}>{["Minimum fee","Maximum fee","Minimum proceeds","Volume threshold","Tier rate"][i]} · {k==="tierBps"?rules[k]/100+"%":"₱"+(rules[k]/100).toFixed(2)}</p>:null)}
    {Object.entries((rules.methods??{}) as Record<string,{enabled:boolean;minimum:number;maximum?:number}>).map(([k,v])=>
      <p key={k}>{k} · {v.enabled?"₱"+v.minimum/100+" to "+(v.maximum===undefined?"no maximum":"₱"+v.maximum/100):"disabled"}</p>)}
  </div>;
}
