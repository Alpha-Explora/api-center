import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import YAML from 'yaml';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const builds = [
  'apicenter-docs-image.json', 'apicenter-hosted-web-images.json',
  'apicenter-onboarding-gateway-image.json', 'apicenter-registration-fix-images.json',
  'apicenter-workspace-images.json',
];

test('hosted build dependencies use arrays and refer to existing steps', () => {
  for (const file of builds) {
    const build = JSON.parse(fs.readFileSync(path.join(root, 'infra/gcp/cloud-build', file), 'utf8'));
    const ids = new Set(build.steps.map(step => step.id).filter(Boolean));
    assert.equal(ids.size, build.steps.filter(step => step.id).length, file);
    for (const step of build.steps) {
      if (step.waitFor !== undefined) {
        assert.ok(Array.isArray(step.waitFor), `${file}: waitFor must be an array`);
        for (const dependency of step.waitFor) assert.ok(dependency === '-' || ids.has(dependency), `${file}: unknown dependency ${dependency}`);
      }
      assert.ok(Array.isArray(step.args), `${file}: args must be an array`);
    }
  }
});

test('build commands reference checked-in Dockerfiles and declared targets', () => {
  for (const file of builds) {
    const build = JSON.parse(fs.readFileSync(path.join(root, 'infra/gcp/cloud-build', file), 'utf8'));
    for (const step of build.steps) {
      if (step.args?.[0] !== 'build') continue;
      const filename = step.args[step.args.indexOf('-f') + 1];
      assert.ok(filename, file);
      const dockerfile = fs.readFileSync(path.join(root, filename), 'utf8');
      const targetIndex = step.args.indexOf('--target');
      if (targetIndex >= 0) assert.match(dockerfile, new RegExp(`^FROM .* AS ${step.args[targetIndex + 1]}\\s*$`, 'mi'));
    }
  }
});

for (const [environment, cap] of [['live', '2'], ['test', '1']]) {
  test(`payment ${environment} manifest preserves cost limits without exported revision metadata`, () => {
    const file = path.join(root, `infra/gcp/cloud-run/apicenter-payments.${environment}.yaml`);
    const data = YAML.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.metadata.annotations['run.googleapis.com/ingress'], 'internal');
    assert.equal(data.metadata.annotations['run.googleapis.com/maxScale'], cap);
    assert.equal(data.spec.template.metadata.annotations['autoscaling.knative.dev/maxScale'], cap);
    assert.equal(data.spec.template.metadata.annotations['autoscaling.knative.dev/minScale'], '0');
    assert.equal(data.spec.template.metadata.annotations['run.googleapis.com/cpu-throttling'], 'true');
    assert.equal(data.metadata.namespace, undefined);
    assert.equal(data.metadata.annotations['run.googleapis.com/urls'], undefined);
    assert.equal(data.spec.template.metadata.name, undefined);
    assert.equal(data.status, undefined);
    assert.doesNotMatch(data.spec.template.spec.containers[0].image, /:build-/);
  });
}

for (const environment of ['live', 'test']) {
  test(`payment event dispatcher ${environment} job manifest has only fields gcloud run jobs replace accepts`, () => {
    const data = YAML.parse(fs.readFileSync(path.join(root, `infra/gcp/cloud-run/payment-event-dispatcher.${environment}.yaml`), 'utf8'));
    assert.equal(data.kind, 'Job');
    const execution = data.spec.template.spec;
    assert.deepEqual(Object.keys(execution).sort(), ['parallelism', 'taskCount', 'template']);
    const task = execution.template.spec;
    assert.equal(task.restartPolicy, undefined);
    assert.equal(task.serviceAccountName, 'apicenter-payments-runtime@apicenter-alpha-20260623.iam.gserviceaccount.com');
    const env = Object.fromEntries(task.containers[0].env.map(item => [item.name, item]));
    assert.equal(env.PUBSUB_DISPATCHER_ENABLED, undefined);
    assert.equal(env.SHARED_SERVICES_DATABASE_URL.valueFrom.secretKeyRef.name, `apicenter-payments-${environment}-database-url`);
  });
}

test('test payment database secret does not reference a destroyed historical version', () => {
  const data = YAML.parse(fs.readFileSync(path.join(root, 'infra/gcp/cloud-run/apicenter-payments.test.yaml'), 'utf8'));
  const reference = data.spec.template.spec.containers[0].env.find(item => item.name === 'SHARED_SERVICES_DATABASE_URL').valueFrom.secretKeyRef;
  assert.deepEqual(reference, { key: '4', name: 'apicenter-payments-test-database-url' });
});

const cloudBuildYamls = fs.readdirSync(path.join(root, 'infra/gcp/cloud-build')).filter(name => name.endsWith('.yaml'));

test('every Cloud Build shell script stops at the first failing command', () => {
  for (const file of cloudBuildYamls) {
    const build = YAML.parse(fs.readFileSync(path.join(root, 'infra/gcp/cloud-build', file), 'utf8'));
    for (const step of build.steps) {
      const shell = ['sh', 'bash'].includes(step.entrypoint) && step.args?.[0] === '-c';
      if (!shell) continue;
      const lines = step.args[1].split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
      if (lines.length < 2) continue;
      assert.match(lines[0], /^set -e/, `${file} step ${step.id}: start the script with set -e`);
    }
  }
});

test('Cloud Build pipelines run every unit test and never deploy a public invoker', () => {
  for (const file of cloudBuildYamls) {
    const text = fs.readFileSync(path.join(root, 'infra/gcp/cloud-build', file), 'utf8');
    assert.doesNotMatch(text, /--testPathIgnorePatterns|\.skip\(/, `${file}: do not skip tests in a deploy pipeline`);
    assert.doesNotMatch(text, /--allow-unauthenticated/, `${file}: services are reached through the load balancer or IAM`);
  }
  for (const file of ['api-center-cloud-run.yaml', 'apicenter-payments-cloud-run.yaml', 'apicenter-shared-services-cloud-run.yaml']) {
    assert.match(fs.readFileSync(path.join(root, 'infra/gcp/cloud-build', file), 'utf8'), /npm test -- --runInBand/, `${file}: run the unit tests before building`);
  }
});

test('deployed shared runtime manifests exist and keep the invoker IAM check', () => {
  const deployed = fs.readFileSync(path.join(root, 'infra/gcp/cloud-build/apicenter-shared-services-cloud-run.yaml'), 'utf8');
  for (const [, manifest] of deployed.matchAll(/services replace (\S+)/g)) {
    assert.ok(fs.existsSync(path.join(root, manifest)), `${manifest} must exist`);
    const data = JSON.parse(fs.readFileSync(path.join(root, manifest), 'utf8'));
    assert.equal(data.metadata.annotations['run.googleapis.com/invoker-iam-disabled'], undefined, `${manifest}: keep the invoker IAM check`);
  }
  for (const legacy of ['email', 'sms', 'otp', 'geo', 'gauth']) {
    const file = path.join(root, `infra/gcp/cloud-run/${legacy}.yaml`);
    if (fs.existsSync(file)) assert.match(fs.readFileSync(file, 'utf8'), /^# NOT DEPLOYED\./, `infra/gcp/cloud-run/${legacy}.yaml`);
  }
});

function containerEnv(relPath) {
  const text = fs.readFileSync(path.join(root, relPath), 'utf8');
  const data = relPath.endsWith('.json') ? JSON.parse(text) : YAML.parse(text);
  const spec = data.kind === 'Job' ? data.spec.template.spec.template.spec : data.spec.template.spec;
  return Object.fromEntries(spec.containers[0].env.map(item => [item.name, item]));
}

test('runtimes that open Postgres pools trust the database CA from Secret Manager', () => {
  const manifests = [
    'infra/gcp/cloud-run/workspace/apicenter-email-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-sms-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-one-time-password-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-google-authentication-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-webhooks-live.json',
    ...['live', 'test'].flatMap(environment => [
      `infra/gcp/cloud-run/apicenter-payments.${environment}.yaml`,
      `infra/gcp/cloud-run/payment-event-dispatcher.${environment}.yaml`,
      `infra/gcp/cloud-run/payout-runner.${environment}.yaml`,
    ]),
  ];
  for (const manifest of manifests) {
    const env = containerEnv(manifest);
    assert.equal(env.DATABASE_SSL_CA?.valueFrom?.secretKeyRef?.name, 'apicenter-database-ssl-ca', manifest);
    assert.equal(env.DATABASE_SSL_REJECT_UNAUTHORIZED, undefined, `${manifest}: do not turn certificate verification off`);
  }
});

test('runtimes that verify signed runtime contexts read the public keys from Secret Manager', () => {
  for (const manifest of [
    'infra/gcp/cloud-run/workspace/apicenter-email-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-sms-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-one-time-password-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-google-authentication-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-geolocation-live.json',
    'infra/gcp/cloud-run/apicenter-payments.live.yaml',
    'infra/gcp/cloud-run/apicenter-payments.test.yaml',
  ]) {
    assert.equal(containerEnv(manifest).APICENTER_RUNTIME_CONTEXT_PUBLIC_KEYS?.valueFrom?.secretKeyRef?.name,
      'apicenter-runtime-context-public-keys', manifest);
  }
});

test('the gateway and the email and SMS runtimes share the delivery-events token secret', () => {
  for (const manifest of [
    'infra/gcp/cloud-run/workspace/apicenter-api-gateway-live.json',
    'infra/gcp/cloud-run/api-center.prod.yaml',
    'infra/gcp/cloud-run/api-center.staging.yaml',
    'infra/gcp/cloud-run/workspace/apicenter-email-live.json',
    'infra/gcp/cloud-run/workspace/apicenter-sms-live.json',
  ]) {
    assert.equal(containerEnv(manifest).APICENTER_DELIVERY_EVENTS_TOKEN?.valueFrom?.secretKeyRef?.name,
      'apicenter-delivery-events-token', manifest);
  }
});

test('deployed runtimes carry the provider credentials their code requires in production', () => {
  const required = {
    'infra/gcp/cloud-run/workspace/apicenter-sms-live.json':
      ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID', 'TWILIO_STATUS_CALLBACK_URL'],
    'infra/gcp/cloud-run/workspace/apicenter-one-time-password-live.json':
      ['OTP_HASH_SECRET', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID'],
    'infra/gcp/cloud-run/workspace/apicenter-google-authentication-live.json':
      ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GAUTH_SECRETS_PROJECT_ID'],
  };
  for (const [manifest, names] of Object.entries(required)) {
    const env = containerEnv(manifest);
    for (const name of names) assert.ok(env[name], `${manifest} sets ${name}`);
  }
});
