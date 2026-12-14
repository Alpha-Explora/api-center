import { estimate,planCollection,pricingRules } from '../../../../apps/payments/src/shared/pricing';

const policy={bps:100,fixed:'0',rules:{}};
const items=[{payeeId:'pye_A',amount:14250}];
describe('project pricing in PHP centavos',()=>{
  it('uses integer VAT-inclusive estimates and refuses to spend committed proceeds',()=>{
    expect(estimate(15000,'qrph',policy,items)).toMatchObject({platform:150,processing:225,projectNet:375,viable:true});
    expect(estimate(15000,'gcash',policy,items)).toMatchObject({processing:375,projectNet:225});
    expect(estimate(15000,'card',policy,items)).toMatchObject({viable:false,reason:'insufficient_margin'});
    expect(planCollection(15000,policy,items,['qrph','card']).channels).toEqual(['qrph']);
    expect(()=>planCollection(15000,policy,items,['card'])).toThrow();
    expect(()=>planCollection(15000,policy,items,['qrph','card'],true)).toThrow();
  });
  it('accounts for every centavo across payees and enforces method limits',()=>{
    const rules=pricingRules.parse({processing:'payees',platform:'payees',minimum:200,maximum:300,methods:{card:{enabled:true,minimum:50000}}});
    const shares=[{payeeId:'pye_A',amount:7001},{payeeId:'pye_B',amount:7999}];
    const quote=estimate(15000,'gcash',{...policy,rules},shares);
    expect(quote.projectNet).toBe(0);
    expect(quote.allocations.reduce((n,i)=>n+i.amount,0)).toBe(14425);
    expect(estimate(15000,'card',{...policy,rules},shares).reason).toBe('method_limit');
    expect(estimate(100000,'card',{...policy,rules}).platform).toBe(300);
    expect(()=>planCollection(15000,{...policy,rules},shares,['gcash','qrph'])).toThrow();
    expect(pricingRules.safeParse({minimum:20,maximum:1}).success).toBe(false);
    expect(pricingRules.safeParse({tierAt:10}).success).toBe(false);
  });
});
