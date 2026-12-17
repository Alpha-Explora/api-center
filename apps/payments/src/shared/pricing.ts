import { z } from 'zod';
import type { Pool } from 'pg';
import { PayMongoError } from './payment-errors';
import type { PaymentContext } from './payment-owner-store';
import type { AllocationInput } from '../features/payouts/allocations';

const minor = z.number().int().min(0).max(2_000_000_000);
const windowRule = z.strictObject({ enabled:z.boolean(), minimum:minor, maximum:minor.optional() })
  .refine(v=>v.maximum===undefined || v.minimum<=v.maximum);
const payer = z.enum(['project','payees']);
export const methods = ['qrph','gcash','paymaya','card'] as const;
const commission = z.strictObject({bps:z.number().int().min(0).max(10000),fixed:minor});
export const revenueRules = z.strictObject({
  model:z.enum(['direct','marketplace','split']),
  commission,
  overrides:z.record(z.string().regex(/^pye_[A-Za-z0-9]+$/),commission),
  refund:z.enum(['retain','proportional','full']),
  autoReconcile:z.boolean(),
  withdrawal:z.strictObject({mode:z.enum(['manual','automatic','weekly']),weekday:z.number().int().min(1).max(7),
    threshold:z.number().int().min(10000).max(5000000)}).optional(),
}).refine(r=>r.model==='marketplace' || (!r.commission.bps && !r.commission.fixed && !Object.keys(r.overrides).length));
export const pricingRules = z.strictObject({
  revenue:revenueRules.optional(),
  name:z.string().trim().min(1).max(80).optional(), scope:z.enum(['project','newProjects']).optional(),
  start:z.string().datetime().optional(), end:z.string().datetime().optional(),
  minimum:minor.optional(), maximum:minor.optional(), tierAt:minor.positive().optional(),
  tierBps:z.number().int().min(0).max(10000).optional(),
  processing:payer.optional(), platform:payer.optional(), refund:z.enum(['retain','proportional']).optional(),
  minimumNet:minor.optional(), allowDeficit:z.boolean().optional(),
  methods:z.strictObject({qrph:windowRule,gcash:windowRule,paymaya:windowRule,card:windowRule}).partial().optional(),
 }).refine(r=>!r.revenue || (r.scope==='project' && !r.allowDeficit
  && (r.revenue.model!=='direct' || (r.processing!=='payees' && r.platform!=='payees'))))
  .refine(r=>(r.maximum===undefined || r.maximum>=(r.minimum??0))
  && (r.tierAt===undefined)===(r.tierBps===undefined) && (!r.end || Date.parse(r.end)>Date.parse(r.start??new Date().toISOString())));
type Rules=z.infer<typeof pricingRules>;
export type Policy={marketplace?:boolean;id?:string;bps:number;fixed:string;rules:Rules};
type Method=typeof methods[number];

const standardRatesWithInternationalCards:Record<Method,[number,number]>={qrph:[1340,0],gcash:[2230,0],paymaya:[1790,0],card:[4020,1339]};
function rounded(n:bigint,d:bigint) { return Number((n+d/2n)/d); }
export function estimate(amount:number,method:Method,policy:Policy,items:AllocationInput=[]) {
  if(!Number.isSafeInteger(amount)||amount<=0||amount>2_000_000_000 || !methods.includes(method)) {
    throw new PayMongoError('Invalid quote amount or method',400,'INVALID_QUOTE');
  }
  const r=policy.rules;
  const [rate,fixed]=standardRatesWithInternationalCards[method];
  const processing=rounded((BigInt(amount)*BigInt(rate)+BigInt(fixed)*100000n)*112n,10000000n);
  const platform=Math.min(r.maximum??Number.MAX_SAFE_INTEGER,Math.max(r.minimum??0,
    rounded(BigInt(amount)*BigInt(policy.bps),10000n)+Number(policy.fixed)));
  const total=items.reduce((sum,x)=>sum+x.amount,0);
  const cost=total ? (r.processing==='payees'?processing:0)+(r.platform==='payees'?platform:0) : 0;
  const revenue=r.revenue;
  const marketplace=revenue?.model==='marketplace';
  let cumulative=0,charged=0,commissionTotal=0;
  const allocations=items.map(item=>{
    cumulative+=item.amount;
    const share=rounded(BigInt(cost)*BigInt(cumulative),BigInt(total));
    const rate=revenue?.overrides[item.payeeId] ?? revenue?.commission;
    const deduction=marketplace && rate ? rounded(BigInt(item.amount)*BigInt(rate.bps),10000n)+rate.fixed : 0;
    commissionTotal+=deduction;
    const net=item.amount-(share-charged)-deduction;
    charged=share;
    return {payeeId:item.payeeId,amount:net};
  });
  const rule=r.methods?.[method];
  const projectNet=amount-total+cost-platform-processing+commissionTotal;
  const mismatch=(marketplace && total!==amount) || (revenue?.model==='direct' && items.length>0)
    || (revenue?.model==='split' && !items.length);
  const reason=rule && (!rule.enabled || amount<rule.minimum || amount>(rule.maximum??Infinity)) ? 'method_limit'
    : mismatch || total>amount || allocations.some(a=>a.amount<=0) ? 'invalid_allocation'
    : platform+processing>amount ? 'fees_exceed_payment'
    : projectNet<(r.minimumNet??0) && !r.allowDeficit ? 'insufficient_margin' : null;
  return {method,processing,platform:policy.marketplace?0:platform,marketplaceCommission:policy.marketplace?platform:commissionTotal,
    projectNet:policy.marketplace?projectNet+platform:projectNet,allocations,viable:!reason,reason};
}

export async function currentPolicy(pool:Pool|undefined,ctx:PaymentContext):Promise<Policy>{
  const result=await pool?.query(`WITH selected AS MATERIALIZED (SELECT shared_payment.pricing_at($1,$2,clock_timestamp()) AS price)
    SELECT price || jsonb_build_object('marketplace',EXISTS(SELECT FROM shared_payment.marketplace_policies
      WHERE policy_id::text=price->>'id')) AS policy FROM selected`,[ctx.environment,ctx.projectId]);
  return result?.rows[0]?.policy ?? {bps:0,fixed:'0',rules:{}};
}

export function planCollection(amount:number,policy:Policy,items:AllocationInput|undefined,channels:readonly Method[],link=false) {
  const quotes=channels.map(m=>estimate(amount,m,policy,items));
  const allowed=quotes.filter(q=>q.viable);
  if (!allowed.length || (link && (allowed.length!==channels.length || Object.keys(policy.rules.methods??{}).length))) {
    throw new PayMongoError('Payment method or expected proceeds outside policy',409,'PAYMENT_POLICY_REJECTED');
  }
  if(items && allowed.some(q=>q.allocations.some((a,i)=>a.amount!==allowed[0].allocations[i].amount))){
    throw new PayMongoError('Choose one method when payee charges differ',409,'SINGLE_METHOD_REQUIRED');
  }
  const allocations=items?allowed[0].allocations.map((item,i)=>policy.rules.revenue
    ? {...item,price:{...policy,share:items[i].amount,estimatedNet:allowed[0].projectNet,
        grossCommission:allowed[0].marketplaceCommission,estimatedProcessing:allowed[0].processing}}
    : item):undefined;
  return {channels:allowed.map(q=>q.method),allocations};
}
