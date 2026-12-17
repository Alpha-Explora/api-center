import { estimate,planCollection,pricingRules } from '../../../../apps/payments/src/shared/pricing';

const policy={bps:100,fixed:'0',rules:{}};
const items=[{payeeId:'pye_A',amount:14250}];
describe('project pricing in PHP centavos',()=>{
  it('charges the independent platform rate once and rejects already net marketplace allocations',()=>{
    const revenue={model:'marketplace' as const,commission:{bps:600,fixed:0},overrides:{pye_B:{bps:400,fixed:10}},
      refund:'retain' as const,autoReconcile:false};
    const rates={...policy,rules:{scope:'project' as const,revenue,platform:'project' as const,processing:'payees' as const}};
    const shares=[{payeeId:'pye_A',amount:6000},{payeeId:'pye_B',amount:4000}];
    expect(estimate(10000,'gcash',rates,shares)).toMatchObject({processing:250,platform:100,marketplaceCommission:530,
      projectNet:430,allocations:[{amount:5490},{amount:3730}],viable:true});
    expect(estimate(10000,'gcash',rates,[{payeeId:'pye_A',amount:9150}]).viable).toBe(false);
    expect(estimate(10000,'gcash',{...rates,rules:{...rates.rules,platform:'payees'}},shares)).toMatchObject({
      projectNet:530,allocations:[{amount:5430},{amount:3690}]});
  });
  it('distinguishes direct sales from explicit revenue shares',()=>{
    const base={commission:{bps:0,fixed:0},overrides:{},refund:'full' as const,autoReconcile:false};
    const direct={...policy,rules:{revenue:{...base,model:'direct' as const}}};
    const split={...policy,rules:{revenue:{...base,model:'split' as const}}};
    expect(estimate(15000,'gcash',direct)).toMatchObject({projectNet:14475,viable:true});
    expect(estimate(15000,'gcash',direct,items).viable).toBe(false);
    expect(estimate(15000,'gcash',split,items)).toMatchObject({projectNet:225,viable:true});
    expect(estimate(15000,'gcash',split).viable).toBe(false);
    expect(pricingRules.safeParse({...split.rules,scope:'newProjects'}).success).toBe(false);
  });
  it('keeps the six percent marketplace share inside project net without another deduction',()=>{
    const shares=[{payeeId:'pye_shop',amount:2745}];
    const quote=estimate(3000,'gcash',{bps:600,fixed:'0',marketplace:true,rules:{platform:'project',processing:'project'}},shares);
    expect(quote).toMatchObject({marketplaceCommission:180,platform:0,processing:75,projectNet:180,allocations:shares,viable:true});
  });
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
