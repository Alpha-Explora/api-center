const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
require('ts-node/register/transpile-only');
const { funded, operationLabel, financeStatement } = require('../../apps/payments/src/shared/project-finance.ts');

test('project reporting, reconciliation and transfer reservations', async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  const context = { environment: 'live', projectId: 'financeA', tribeId: 'org', consumerServiceId: 'app' };
  try {
    await client.query('BEGIN');
    await client.query("SELECT shared_payment.register_project('financeA','prism'),shared_payment.register_project('financeB','prism')");
    const codes = await client.query("SELECT code FROM shared_payment.project_codes WHERE project_id IN ('financeA','financeB')");
    assert.equal(new Set(codes.rows.map(row => row.code)).size, 2);
    assert.notEqual(operationLabel('PRISM',context,'1'),operationLabel('PRISM',{...context,consumerServiceId:'other'},'1'));
    await client.query(`INSERT INTO shared_payment.resource_owners
      (resource_type,resource_id,environment,tribe_id,consumer_service_id,project_id,amount_minor,currency,status,merchant_account_id,provider_resource_id,created_at)
      VALUES ('payment','p1','live','org','app','financeA',2000000,'PHP','paid','parent','pay_report','2026-11-30T16:00Z'),
      ('payment','p2','live','org','app','financeB',8000000,'PHP','paid','parent','pay_other','2026-11-30T16:00Z')`);
    const project = await financeStatement(client,context,'2026-12',false);
    assert.equal(project.records.length,1);
    assert.equal(project.records[0].provider,null);
    assert.equal((await financeStatement(client,context,'2026-12',true)).records[0].provider,'pay_report');
    assert.equal((await financeStatement(client,context,'2026-11',true)).records.length,0);
    await assert.rejects(financeStatement(client,context,'2026-13',true));
    const item = await client.query(`INSERT INTO shared_payment.finance_imports
      (environment,merchant_account_id,provider_payment_id,source_id,kind,amount,currency,effective_at,evidence,requested_by)
      VALUES ('live','parent','pay_report','line1','settlement',2000000,'PHP',now(),'report','another_operator') RETURNING id`);
    await client.query('SELECT shared_payment.approve_finance_import($1)',[item.rows[0].id]);
    assert.equal(await funded(client,'financeA','parent',1500000,10000000),false);
    await client.query("INSERT INTO shared_payment.finance_controls VALUES ('live','financeA','parent',now()+interval '1 hour',false)");
    assert.equal(await funded(client,'financeA','parent',1500000,10000000),true);
    assert.equal(await funded(client,'financeA','parent',3000000,10000000),false);
    assert.equal(await funded(client,'financeA','parent',1500000,500000),false);
    await client.query(`INSERT INTO shared_payment.payees(id,environment,organization_id,project_id,consumer_service_id,external_ref,legal_name)
      VALUES ('pye_finance','live','org','financeA','app','fixture','Test');
      UPDATE shared_payment.payees SET verified_at=now(),verified_by='verifier',verification_method='other',
        destination='{"accountNumber":"12345678"}' WHERE id='pye_finance';
      UPDATE shared_payment.merchant_accounts SET wallet_account_name='Test Wallet',wallet_account_number='12345678'
        WHERE environment='live' AND id='parent'`);
    const grant = (id,reviewer='operator')=>client.query(`SELECT shared_payment.approve_pilot('financeA',$1,id,1500000,
      shared_payment.pilot_fingerprint(p),'requester',$2,1) FROM shared_payment.payees p WHERE id='pye_finance'`,[id,reviewer]);
    const refuse = async (fn) => {
      await client.query('SAVEPOINT rejected');
      await assert.rejects(fn);
      await client.query('ROLLBACK TO rejected');
    };
    await refuse(()=>grant('self','requester'));
    await grant('first');
    await refuse(()=>grant('duplicate'));
    const cashOut = (id,amount=1500000)=>client.query(`INSERT INTO shared_payment.payouts(id,environment,organization_id,project_id,consumer_service_id,merchant_account_id,payee_id,gross,fee,net,trigger,status,destination)
      VALUES ($1,'live','org','financeA','app','parent','pye_finance',$2,0,$2,'cash_out','draft','{"accountNumber":"12345678"}')`,[id,amount]);
    await refuse(()=>cashOut('po_wrong',1499999));
    await client.query("UPDATE shared_payment.payees SET verified_by='changed' WHERE id='pye_finance'");
    await refuse(()=>cashOut('po_changed'));
    await client.query("UPDATE shared_payment.payees SET verified_by='verifier' WHERE id='pye_finance'");
    await client.query('SAVEPOINT testing');
    await client.query(`UPDATE shared_payment.payees SET destination_hold_until=now()+interval '24 hours' WHERE id='pye_finance';
      UPDATE shared_payment.payout_pilots SET revoked_at=now() WHERE request_id='first';
      INSERT INTO shared_payment.project_payout_settings(environment,project_id,immediate,on_demand_minimum,on_demand_daily_cap,
        scheduled_fee_bearer,cash_out_fee_bearer,minimum_payout,transfer_fee,updated_by,require_payee_verification,testing_max)
      VALUES ('live','financeA',false,10000,50000,'platform','payee',10000,1000,'admin',true,50000)`);
    const exception = (id,amount,requester='requester') => client.query(`SELECT shared_payment.approve_hold_exception(
      'financeA',$1,id,$2,shared_payment.pilot_fingerprint(p),$3,'reviewer',24)
      FROM shared_payment.payees p WHERE id='pye_finance'`,[id,amount,requester]);
    await refuse(()=>exception('large',50001));
    await refuse(()=>exception('net',10000));
    await refuse(()=>exception('self_verified',20000,'verifier'));
    await client.query('SAVEPOINT normal');
    await grant('normal');
    await refuse(()=>cashOut('po_held'));
    await client.query('ROLLBACK TO normal');
    await exception('exception',20000);
    await client.query('SAVEPOINT disable');
    await client.query("UPDATE shared_payment.project_payout_settings SET testing_max=NULL WHERE project_id='financeA'");
    await refuse(()=>cashOut('po_disabled',20000));
    await client.query('ROLLBACK TO disable');
    await cashOut('po_testing',20000);
    await refuse(()=>exception('repeat',20000));
    await client.query('ROLLBACK TO testing');
    await cashOut('po_finance');
    await refuse(()=>cashOut('po_repeat'));
    await client.query("UPDATE shared_payment.payouts SET status='unknown' WHERE id='po_finance'");
    await grant('second');
    assert.equal(await funded(client,'financeA','parent',1500000,10000000),false);
    await client.query("UPDATE shared_payment.payouts SET status='failed' WHERE id='po_finance'");
    assert.equal(await funded(client,'financeA','parent',1500000,10000000),true);
    await assert.rejects(client.query('SELECT shared_payment.approve_finance_import($1)',[item.rows[0].id]), /exceeds verified/);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

test('finance review separates operators, preserves historical fees and rejects over-release', async () => {
  const { financeConsole } = require('../../apps/payments/src/shared/finance-console.ts');
  const { syncSettlements } = require('../../apps/payments/src/shared/finance-sync.ts');
  const { randomUUID } = require('node:crypto');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = await pool.connect();
  const scope = { environment: 'live', projectId: 'reviewproject', consumerServiceId: 'console' };
  const a = 'a@example.test';
  const b = 'b@example.test';
  const issue = (actor, item) => financeConsole(db,scope,true,{actor,item});
  const action = (kind, amount) => ({ kind, amount, source: randomUUID(), resourceId: 'paymentReview', evidence: 'review evidence' });
  const approve = (id, actor=b) => issue(actor,{ kind: 'decision', id, approve: true });
  const reject = async (fn) => {
    await db.query('SAVEPOINT expected_error');
    await assert.rejects(fn);
    await db.query('ROLLBACK TO expected_error');
  };
  try {
    await db.query("BEGIN; SELECT shared_payment.register_project('reviewproject','pilot'); SET LOCAL ROLE payments_runtime");
    const policy = await issue(a,{kind:'policy',source:randomUUID(),bps:100,fixed:200,rules:{refund:'proportional',minimum:100,maximum:1400},evidence:'agreement'});
    await reject(() => approve(policy.requests[0].id,a));
    await approve(policy.requests[0].id);
    await db.query(`INSERT INTO shared_payment.resource_owners
      (resource_type,resource_id,environment,tribe_id,consumer_service_id,project_id,amount_minor,currency,status,merchant_account_id,provider_resource_id,created_at)
      VALUES ('payment','paymentReview','live','org','app','reviewproject',100000,'PHP','paid','parent','pay_review',clock_timestamp())`);
    const get = async path => ({data: path.includes('/transactions') ?
      [{type:'payment',id:'pay_review',attributes:{payment_id:'pay_review',payout_id:'po_sample',livemode:true,currency:'PHP',amount:100000,fee:3000,net_amount:97000}}] :
      [{type:'payout',id:'po_sample',attributes:{status:'deposited',currency:'PHP',updated_at:1700000000}}]});
    assert.equal((await syncSettlements(db,get)).staged,1);
    assert.equal((await syncSettlements(db,get)).repeated,1);
    const pending = await financeConsole(db,scope,true);
    assert.equal(pending.balance,'0');
    const posted = await approve(pending.requests[0].id);
    assert.equal(posted.balance,'95800');
    await db.query('SAVEPOINT fee_refund');
    const { projectReport } = require('../../apps/payments/src/shared/project-report.ts');
    const refund = await issue(a,action('refund',25000));
    const refunded = await approve(refund.requests.find(row=>row.kind==='refund').id);
    assert.equal(refunded.commission,'900');
    assert.equal(refunded.processing,'3000');
    assert.equal(refunded.balance,'71100');
    const month = (await db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Manila','YYYY-MM') AS month")).rows[0].month;
    const report = await projectReport(db,scope,{month,paymentId:'paymentReview'});
    assert.equal(report.balance,'71100');
    assert.ok(report.entries.some(e=>e.kind==='commission' && e.delta==='300'));
    assert.equal((await projectReport(db,{...scope,projectId:'different'},{month})).entries.length,0);
    await db.query('ROLLBACK TO fee_refund');
    const hold = await issue(a,action('reserve',5000));
    assert.equal((await approve(hold.requests.find(row => row.kind === 'reserve').id)).reserved,'5000');
    const release = await issue(a,action('release',5001));
    await reject(() => approve(release.requests.find(row => row.kind === 'release').id));
    const dispute = await issue(a,action('dispute',99000));
    assert.equal((await approve(dispute.requests.find(row => row.kind === 'dispute').id)).balance,'-8200');
    const recovery = await issue(a,action('recovery',9000));
    assert.equal((await approve(recovery.requests.find(row => row.kind === 'recovery').id)).balance,'800');
    assert.deepEqual((await financeConsole(db,scope,false)).requests,[]);
    const { WebhooksService } = require('../../apps/payments/src/features/webhooks/webhooks.service.ts');
    const { createHmac } = require('node:crypto');
    const previous = process.env.PAYMONGO_TEST_WEBHOOK_SECRET;
    const secret = randomUUID();
    process.env.PAYMONGO_TEST_WEBHOOK_SECRET = secret;
    try {
      const webhook = new WebhooksService({databasePool:db});
      const payload = {data:{id:'evt_finance',attributes:{livemode:false,type:'dispute.created',
        data:{id:'dsp_case',attributes:{status:'under_review',amount:5000,currency:'PHP'}}}}};
      const rawBody = Buffer.from(JSON.stringify(payload));
      const t = Math.floor(Date.now()/1000);
      const signature = createHmac('sha256', secret).update(t + '.' + rawBody).digest('hex');
      const options = {environment:'test',rawBody,signatureHeader:'t=' + t + ',te=' + signature};
      assert.equal((await webhook.processWebhook(payload,options)).data.updated,1);
      assert.equal((await webhook.processWebhook(payload,options)).data.updated,0);
      assert.equal((await financeConsole(db,{...scope,environment:'test'},true)).disputes.length,1);
      assert.deepEqual((await financeConsole(db,{...scope,environment:'test'},false)).disputes,[]);
    } finally {
      if (previous === undefined) delete process.env.PAYMONGO_TEST_WEBHOOK_SECRET;
      else process.env.PAYMONGO_TEST_WEBHOOK_SECRET = previous;
    }
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
});
test('marketplace ownership, deposit verification and withdrawal reservations are project scoped', async () => {
  const { financeConsole } = require('../../apps/payments/src/shared/finance-console.ts');
  const { syncSettlements, refreshAvailability } = require('../../apps/payments/src/shared/finance-sync.ts');
  const { earnings } = require('../../apps/payments/src/shared/earnings.ts');
  const { randomUUID } = require('node:crypto');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = await pool.connect();
  const scope = {environment:'live',projectId:'market',tribeId:'org',consumerServiceId:'console'};
  const summary = () => earnings(db,scope,'/payments/earnings',{});
  const reject = async fn => {
    await db.query('SAVEPOINT rejected');
    await assert.rejects(fn);
    await db.query('ROLLBACK TO rejected');
  };
  try {
    await db.query("BEGIN; SELECT shared_payment.register_project('market','market')");
    const policy = await financeConsole(db,scope,true,{actor:'a@example.test',item:{kind:'policy',source:randomUUID(),
      bps:600,fixed:0,rules:{scope:'project',refund:'retain',platform:'project',processing:'project'},evidence:'commission contract'}});
    const id=policy.requests[0].id;
    await financeConsole(db,scope,true,{actor:'b@example.test',item:{kind:'decision',id,approve:true}});
    await db.query(`INSERT INTO shared_payment.resource_owners
      (resource_type,resource_id,environment,tribe_id,consumer_service_id,project_id,amount_minor,currency,status,merchant_account_id,provider_resource_id,created_at)
      SELECT 'payment','order'||n,'live','org','app','market',n,'PHP','paid','parent','pay_'||n,clock_timestamp()
      FROM unnest(ARRAY[3000,200,200000]) n`);
    await db.query("INSERT INTO shared_payment.marketplace_policies(policy_id,evidence,auto_reconcile) VALUES($1,'market contract',true)",[id]);
    await db.query(`INSERT INTO shared_payment.payees(id,environment,organization_id,project_id,consumer_service_id,external_ref,legal_name)
      VALUES ('pye_owner','live','org','market','app','fixture','Owner');
      UPDATE shared_payment.payees SET verified_at=now(),verified_by='reviewer',verification_method='other',
        destination='{"accountNumber":"12345678"}' WHERE id='pye_owner';
      INSERT INTO shared_payment.project_payout_settings(environment,project_id,immediate,on_demand_minimum,on_demand_daily_cap,
        scheduled_fee_bearer,cash_out_fee_bearer,minimum_payout,transfer_fee,updated_by,require_payee_verification)
        VALUES('live','market',false,10000,5000000,'payee','payee',10000,0,'admin',true);
      INSERT INTO shared_payment.payees(id,environment,organization_id,project_id,consumer_service_id,external_ref,legal_name)
        VALUES ('pye_store','live','org','market','app','shop','Store');
      SET LOCAL ROLE payments_runtime`);
    const get = async path => {
      const attrs = n => ({payment_id:'pay_'+n,payout_id:'po_market',livemode:true,currency:'PHP',amount:n,fee:n/40,net_amount:n-n/40});
      if(path.startsWith('/payments/')) {
        const n=Number(path.split('_')[1]);
        return {data:{id:'pay_'+n,attributes:{...attrs(n),status:'paid',available_at:1700000000,payout:n===200000?'different':'po_market'}}};
      }
      return {data:path.includes('/transactions')?[3000,200,200000].map(n=>({type:'payment',id:'tx_'+n,attributes:attrs(n)})):
        [{type:'payout',id:'po_market',attributes:{status:'deposited',currency:'PHP',updated_at:1700000000}}]};
    };
    assert.equal((await summary()).pending,'12192');
    await refreshAvailability(db,get);
    assert.ok((await summary()).nextAvailability);
    const deposit=async path=>path==='/payouts/po_market'?{data:(await get('/payouts')).data[0]}:get(path);
    await assert.rejects(syncSettlements(db,deposit,'po_wrong'));
    const scan = await syncSettlements(db,deposit,'po_market');
    assert.equal(scan.reconciled,2);
    assert.equal(scan.staged,1);
    assert.equal((await syncSettlements(db,get)).repeated,3);
    assert.equal((await summary()).earned,'192');
    assert.equal((await summary()).available,'192');
    const finance=await financeConsole(db,scope,true);
    assert.equal(finance.commission,'0');
    assert.equal(finance.processing,'80');
    assert.equal(finance.balance,'3120');
    assert.equal((await earnings(db,{...scope,projectId:'another'},'/payments/settlements',{})).records.length,0);
    const input={requestId:randomUUID(),payeeId:'pye_owner',amount:10000};
    const reserve = (body=input) => earnings(db,scope,'/payments/earnings/withdrawals',{},body);
    await reject(()=>reserve());
    const request=finance.requests.find(r=>r.resource_id==='order200000');
    await financeConsole(db,scope,true,{actor:'b@example.test',item:{kind:'decision',id:request.id,approve:true}});
    await reject(()=>reserve({...input,payeeId:'pye_other'}));
    await reject(()=>reserve());
    const beneficiary=randomUUID();
    await db.query("SELECT shared_payment.review_beneficiary('live','market','owner',$1,'pye_owner','ownership proof',null)",[beneficiary]);
    await reject(()=>db.query("SELECT shared_payment.review_beneficiary('live','market','owner',$1,null,null,true)",[beneficiary]));
    await db.query("SELECT shared_payment.review_beneficiary('live','market','reviewer',$1,null,null,true)",[beneficiary]);
    assert.equal((await summary()).beneficiary.payeeId,'pye_owner');
    const first=await reserve();
    assert.deepEqual(await reserve(),first);
    await reject(()=>reserve({...input,amount:11000}));
    await reject(()=>reserve({...input,requestId:randomUUID()}));
    assert.equal((await summary()).reserved,'10000');
    assert.equal((await summary()).available,'2192');
    assert.equal((await earnings(db,scope,'/payments/earnings/withdrawals',{})).records.length,1);
    await db.query(`RESET ROLE;
      UPDATE shared_payment.merchant_accounts SET wallet_account_name='Test Wallet',wallet_account_number='12345678'
      WHERE environment='live' AND id='parent';
      SET LOCAL ROLE payments_runtime;
      SELECT shared_payment.approve_pilot('market','req_market',id,10000,
        shared_payment.pilot_fingerprint(p),'requester','reviewer',1) FROM shared_payment.payees p WHERE id='pye_owner';
      INSERT INTO shared_payment.payouts(id,environment,organization_id,project_id,consumer_service_id,merchant_account_id,
        payee_id,gross,fee,net,trigger,status,destination)
        VALUES ('po_market','live','org','market','app','parent','pye_owner',10000,0,10000,'cash_out','draft','{"accountNumber":"12345678"}')`);
    const poolFunds=()=>db.query("UPDATE shared_payment.payout_allocations SET status='pooled',payout_id='po_market' WHERE id=$1",[first.allocationId]);
    await reject(async()=>{
      await db.query("UPDATE shared_payment.payees SET verified_by='replacement' WHERE id='pye_owner'");
      await poolFunds();
    });
    await reject(async()=>{
      await db.query(`INSERT INTO shared_payment.payout_allocations(id,environment,organization_id,project_id,consumer_service_id,
        merchant_account_id,payee_id,resource_type,resource_id,reference_id,amount,gross_amount,status)
        VALUES ('pal_other','live','org','market','app','parent','pye_store','intent','test','test',190000,195000,'held')`);
      await poolFunds();
    });
    await poolFunds();
    assert.equal((await summary()).reserved,'10000');
    await db.query("UPDATE shared_payment.payouts SET status='paid' WHERE id='po_market'");
    await db.query("UPDATE shared_payment.payout_allocations SET status='paid' WHERE id=$1",[first.allocationId]);
    assert.equal((await summary()).withdrawn,'10000');
    assert.equal((await summary()).reserved,'0');
    assert.equal((await summary()).available,'2192');
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
});
test('independent fees, project changes, settlement holds and merchant requests across tenants',async()=>{
  const {randomUUID}=require('node:crypto');
  const {financeConsole}=require('../../apps/payments/src/shared/finance-console.ts');
  const {earnings}=require('../../apps/payments/src/shared/earnings.ts');
  const {currentPolicy,planCollection}=require('../../apps/payments/src/shared/pricing.ts');
  const {syncSettlements,pendingReviews}=require('../../apps/payments/src/shared/finance-sync.ts');
  const {PostgresPayoutStore}=require('../../apps/payments/src/features/payouts/postgres-payout-store.ts');
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  const db=await pool.connect();
  const scope={environment:'live',projectId:'independent',consumerServiceId:'console',tribeId:'org'};
  const repo=new PostgresPayoutStore(db,()=>new Date());
  const issue=(item,actor='operator@example.test')=>financeConsole(db,scope,true,{actor,item});
  const approve=id=>issue({kind:'decision',id,approve:true},'reviewer@example.test');
  const request=()=>({source:randomUUID(),evidence:'separate agreement'});
  const waiting=async()=>{
    const row=(await pendingReviews(db)).find(r=>r.projectId==='independent');
    return row&&{payee:row.payee,project:row.project,beneficiary:row.beneficiary,expires:row.nextExpiryAt!==null};
  };
  const reject=async fn=>{
    await db.query('SAVEPOINT rejected');
    await assert.rejects(fn);
    await db.query('ROLLBACK TO rejected');
  };
  try {
    await db.query(`BEGIN; SELECT shared_payment.register_project('independent','example');
      INSERT INTO shared_payment.payees(id,environment,organization_id,project_id,consumer_service_id,external_ref,legal_name)
        VALUES ('pye_merchant','live','org','independent','app','merchant','Store'),
               ('pye_treasury','live','org','independent','app','company','Company');
      UPDATE shared_payment.payees SET verified_at=now(),verified_by='reviewer',verification_method='other',
        destination='{"accountNumber":"12345678"}' WHERE project_id='independent';
      INSERT INTO shared_payment.project_payout_settings(environment,project_id,immediate,on_demand_minimum,on_demand_daily_cap,
        scheduled_fee_bearer,cash_out_fee_bearer,minimum_payout,transfer_fee,updated_by,require_payee_verification,settlement_hold_days)
        VALUES('live','independent',false,10000,5000000,'payee','payee',10000,1000,'admin',true,0);
      SET LOCAL ROLE payments_runtime`);
    const rules={scope:'project',processing:'payees',platform:'project',refund:'retain',
      revenue:{model:'marketplace',commission:{bps:600,fixed:0},overrides:{},refund:'proportional',autoReconcile:true,
        withdrawal:{mode:'automatic',weekday:1,threshold:11000}}};
    const proposal=await issue({kind:'policy',bps:100,fixed:0,rules,...request()});
    await approve(proposal.requests[0].id);
    const price=await currentPolicy(db,scope);
    const planned=planCollection(300000,price,[{payeeId:'pye_merchant',amount:300000}],['gcash']);
    const [share]=planned.allocations;
    assert.equal(share.amount,274507);
    await repo.insertAllocations({...scope,organizationId:'org'},[{...share,merchantAccountId:'parent',resourceType:'intent',
      resourceId:'pi_shop',referenceId:'order',template:false,paymentId:null,grossAmount:300000,status:'awaiting_payment'}],db);
    const edited=await issue({kind:'projectCommission',commission:{bps:500,fixed:0},overrides:{},...request()},'project@example.test');
    await approve(edited.requests.find(r=>r.approved===null).id);
    const active=await currentPolicy(db,scope);
    assert.equal(active.bps,100);
    assert.equal(active.rules.revenue.commission.bps,500);
    await db.query(`INSERT INTO shared_payment.resource_owners
      (resource_type,resource_id,environment,tribe_id,consumer_service_id,project_id,amount_minor,currency,status,merchant_account_id,provider_resource_id,created_at)
      VALUES('payment','orderA','live','org','app','independent',300000,'PHP','paid','parent','pay_shop',clock_timestamp());
      UPDATE shared_payment.payout_allocations SET status='released',payment_id='orderA',held_at=now()-interval '2 hours'
        WHERE project_id='independent' AND resource_id='pi_shop'`);
    const balances=()=>earnings(db,scope,'/payments/earnings',{});
    assert.equal((await balances()).pending,'15000');
    assert.equal((await repo.earnings('live','pye_merchant',new Date())).available,0);
    const cashout={payeeId:'pye_merchant',amount:share.amount,requestId:randomUUID()};
    const merchant=()=>earnings(db,scope,'/payments/payee-withdrawals',{},cashout);
    await reject(merchant);
    const tx={payment_id:'pay_shop',payout_id:'po_shop',livemode:true,currency:'PHP',amount:300000,fee:7500,net_amount:292500};
    const get=async path=>({data:path.startsWith('/payments/')?{id:'pay_shop',attributes:{...tx,payout:'po_shop',status:'paid'}}:
      path.includes('/transactions')?[{type:'payment',id:'tx_shop',attributes:tx}]:
      [{type:'payout',id:'po_shop',attributes:{status:'deposited',currency:'PHP',updated_at:1700000000}}]});
    assert.equal((await syncSettlements(db,get)).reconciled,1);
    const row=(await earnings(db,scope,'/payments/settlements',{})).records[0];
    assert.deepEqual((await financeConsole(db,scope,false)).revenueByPayee,
      [{payeeId:'pye_merchant',gross:'300000',payments:1,commission:'18000',proceeds:'274507'}]);
    assert.equal(row.platformFee,'3000');
    assert.equal(row.projectCommission,'18000');
    assert.equal(row.earnings,'14993');
    assert.equal(Number(row.payeeTotal)+Number(row.earnings)+Number(row.processing)+Number(row.platformFee),300000);
    assert.equal((await repo.earnings('live','pye_merchant',new Date())).available,share.amount);
    const eligibility=()=>earnings(db,scope,'/payments/withdrawal-eligibility/pye_merchant',{});
    const history=async()=> (await earnings(db,scope,'/payments/payee-withdrawals',{})).records[0];
    assert.equal((await eligibility()).minimumGross,11000);
    assert.equal((await eligibility()).available,String(share.amount));
    assert.equal((await eligibility()).weekly,null);
    await reject(()=>earnings(db,{...scope,projectId:'another'},'/payments/withdrawal-eligibility/pye_merchant',{}));
    await db.query(`SAVEPOINT weekly;
      RESET ROLE;
      UPDATE shared_payment.merchant_accounts SET wallet_account_name='Test Wallet',wallet_account_number='12345678'
        WHERE environment='live' AND id='parent';
      UPDATE shared_payment.project_payout_settings SET sponsored_weekday=extract(isodow FROM now() AT TIME ZONE 'Asia/Manila'),
        sponsored_hour=0,sponsor_limit=999,scheduled_fee_bearer='platform' WHERE project_id='independent';
      SET LOCAL ROLE payments_runtime`);
    const weekly=async()=> (await db.query('SELECT shared_payment.prepare_weekly_cashouts() AS n')).rows[0].n;
    assert.equal(await weekly(),0);
    await db.query(`RESET ROLE; UPDATE shared_payment.project_payout_settings SET sponsor_limit=1000 WHERE project_id='independent'; SET LOCAL ROLE payments_runtime`);
    assert.equal(await waiting(),undefined);
    assert.equal(await weekly(),1);
    assert.equal(await weekly(),0);
    assert.deepEqual(await waiting(),{payee:1,project:0,beneficiary:0,expires:true});
    assert.equal((await eligibility()).weekly.minimumGross,10000);
    assert.equal((await history()).sponsored,true);
    const review=async(id,accept,actor='reviewer')=>db.query(`SELECT shared_payment.review_withdrawal('independent',$1,p.id,$2,
      shared_payment.pilot_fingerprint(p),'requester',$3,4,$4,false,$5) FROM shared_payment.payees p WHERE id='pye_merchant'`,
      ['approval'+id,share.amount,actor,id,accept]);
    const weeklyId=(await history()).requestId;
    await reject(()=>review(weeklyId,true,'requester'));
    await review(weeklyId,true);
    assert.equal(await waiting(),undefined);
    assert.equal((await history()).status,'approved');
    await db.query(`INSERT INTO shared_payment.payouts(id,environment,organization_id,project_id,consumer_service_id,merchant_account_id,
      payee_id,gross,fee,net,trigger,status,destination)
      SELECT 'po_weekly','live','org','independent','app','parent',id,$1,1000,$1,'cash_out','draft',destination
      FROM shared_payment.payees WHERE id='pye_merchant'`,[share.amount]);
    assert.equal((await history()).status,'draft');
    assert.equal((await db.query("SELECT sponsored_fee FROM shared_payment.payouts WHERE id='po_weekly'")).rows[0].sponsored_fee,'1000');
    await db.query("UPDATE shared_payment.payout_allocations SET status='pooled',payout_id='po_weekly' WHERE payment_id='orderA'");
    assert.equal((await balances()).available,'14993');
    assert.equal(await weekly(),0);
    await db.query('ROLLBACK TO weekly');
    assert.deepEqual(await merchant(),await merchant());
    assert.equal((await eligibility()).reason,'open_request');
    assert.deepEqual(await waiting(),{payee:1,project:0,beneficiary:0,expires:true});
    await review(cashout.requestId,false);
    assert.equal(await waiting(),undefined);
    assert.equal((await history()).status,'rejected');
    assert.equal((await eligibility()).reason,null);
    await reject(()=>issue({kind:'beneficiary',payeeId:'pye_merchant',...request()}));
    const proof=request();
    await issue({kind:'beneficiary',payeeId:'pye_treasury',...proof});
    assert.deepEqual(await waiting(),{payee:0,project:0,beneficiary:1,expires:false});
    await reject(()=>issue({kind:'beneficiaryDecision',id:proof.source,approve:true},'OPERATOR@example.test'));
    await reject(()=>financeConsole(db,scope,true,{actor:'project@example.test',projectProposal:true,
      item:{kind:'beneficiaryDecision',id:proof.source,approve:true}}));
    await issue({kind:'beneficiaryDecision',id:proof.source,approve:true},'reviewer@example.test');
    await db.query(`SAVEPOINT project_fee;
      RESET ROLE;
      UPDATE shared_payment.project_payout_settings SET cash_out_fee_bearer='platform' WHERE project_id='independent';
      SET LOCAL ROLE payments_runtime`);
    const reserveProject=amount=>earnings(db,scope,'/payments/earnings/withdrawals',{},
      {payeeId:'pye_treasury',amount,requestId:randomUUID()});
    await reject(()=>reserveProject(13993));
    const renewed=request();
    await issue({kind:'beneficiary',payeeId:'pye_treasury',...renewed});
    await issue({kind:'beneficiaryDecision',id:renewed.source,approve:true},'reviewer@example.test');
    await reject(()=>reserveProject(14993));
    await reserveProject(13993);
    assert.equal((await balances()).reserved,'13993');
    const reserved=(await earnings(db,scope,'/payments/earnings/withdrawals',{})).records[0];
    await db.query(`SELECT shared_payment.review_withdrawal('independent','projectdecision',p.id,13993,
      shared_payment.pilot_fingerprint(p),'requester','reviewer',4,$1,true,false)
      FROM shared_payment.payees p WHERE id='pye_treasury'`,[reserved.requestId]);
    assert.equal((await balances()).reserved,'0');
    assert.equal((await earnings(db,scope,'/payments/earnings/withdrawals',{})).records[0].reviewStatus,'rejected');
    await db.query('ROLLBACK TO project_fee');
    await reject(()=>earnings(db,scope,'/payments/earnings/withdrawals',{},
      {payeeId:'pye_treasury',amount:10000,requestId:randomUUID()}));
    const prepare=async()=> (await db.query('select shared_payment.prepare_project_withdrawals() as n')).rows[0].n;
    assert.equal(await prepare(),1);
    assert.equal(await prepare(),0);
    assert.deepEqual(await waiting(),{payee:0,project:1,beneficiary:0,expires:false});
    assert.equal((await balances()).reserved,'14993');
    assert.equal((await balances()).available,'0');
    const refund=await issue({kind:'refund',amount:150000,resourceId:'orderA',...request()});
    await approve(refund.requests.find(r=>r.approved===null).id);
    assert.equal((await balances()).earned,'7497');
    assert.equal((await balances()).available,'0');
  } finally {
    await db.query('ROLLBACK');
    db.release();
    await pool.end();
  }
});
