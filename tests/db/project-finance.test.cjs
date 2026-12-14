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
