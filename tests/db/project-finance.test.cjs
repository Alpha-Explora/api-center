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
      INSERT INTO shared_payment.payouts(id,environment,organization_id,project_id,consumer_service_id,merchant_account_id,payee_id,gross,fee,net,trigger,status,destination)
      VALUES ('po_finance','live','org','financeA','app','parent','pye_finance',1500000,0,1500000,'schedule','unknown','{}')`);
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
