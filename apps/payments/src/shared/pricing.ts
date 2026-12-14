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
export const pricingRules = z.strictObject({
  name:z.string().trim().min(1).max(80).optional(), scope:z.enum(['project','newProjects']).optional(),
  start:z.string().datetime().optional(), end:z.string().datetime().optional(),
  minimum:minor.optional(), maximum:minor.optional(), tierAt:minor.positive().optional(),
  tierBps:z.number().int().min(0).max(10000).optional(),
  processing:payer.optional(), platform:payer.optional(), refund:z.enum(['retain','proportional']).optional(),
  minimumNet:minor.optional(), allowDeficit:z.boolean().optional(),
  methods:z.strictObject({qrph:windowRule,gcash:windowRule,paymaya:windowRule,card:windowRule}).partial().optional(),
}).refine(r=>(r.maximum===undefined || r.maximum>=(r.minimum??0))
  && (r.tierAt===undefined)===(r.tierBps===undefined) && (!r.end || Date.parse(r.end)>Date.parse(r.start??new Date().toISOString())));
type Rules=z.infer<typeof pricingRules>;
export type Policy={id?:string;bps:number;fixed:string;rules:Rules};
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
  let cumulative=0,charged=0;
  const allocations=items.map(item=>{
    cumulative+=item.amount;
    const share=rounded(BigInt(cost)*BigInt(cumulative),BigInt(total));
    const net=item.amount-(share-charged);
    charged=share;
    return {payeeId:item.payeeId,amount:net};
  });
  const rule=r.methods?.[method];
  const projectNet=amount-total+cost-platform-processing;
  const reason=rule && (!rule.enabled || amount<rule.minimum || amount>(rule.maximum??Infinity)) ? 'method_limit'
    : total>amount || allocations.some(a=>a.amount<=0) ? 'invalid_allocation'
    : platform+processing>amount ? 'fees_exceed_payment'
    : projectNet<(r.minimumNet??0) && !r.allowDeficit ? 'insufficient_margin' : null;
  return {method,processing,platform,projectNet,allocations,viable:!reason,reason};
}

export async function currentPolicy(pool:Pool|undefined,ctx:PaymentContext):Promise<Policy>{
  const result=await pool?.query('SELECT shared_payment.pricing_at($1,$2,clock_timestamp()) AS policy',[ctx.environment,ctx.projectId]);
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
  return {channels:allowed.map(q=>q.method),allocations:items?allowed[0].allocations:undefined};
}
