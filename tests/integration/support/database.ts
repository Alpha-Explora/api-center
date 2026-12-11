/**
 * Database-backed integration suites run only when their database variable is set.
 *
 * Locally a missing variable skips the suite. In CI (CI=true) it fails instead, so a workflow that forgets
 * the variable reports red rather than a green run that tested nothing. The PR checks database job and the
 * full CI migrations job set every variable listed here.
 */
export type IntegrationDatabaseVariable =
  // A migrated (replayed) database on 127.0.0.1 that the payments and linked-account suites write to.
  | 'LINKED_ACCOUNTS_TEST_DATABASE_URL'
  // A superuser URL on 127.0.0.1; the migration suites create and drop their own databases through it.
  | 'MIGRATION_TEST_DATABASE_URL'
  // A migrated (replayed) database on localhost/127.0.0.1 with superuser access for the control plane suite.
  | 'APICENTER_CONTROL_PLANE_TEST_URL';

export function describeWithDatabase(variable: IntegrationDatabaseVariable): jest.Describe {
  if (process.env[variable]) return describe;
  if (process.env.CI === 'true') {
    throw new Error(`${variable} is not set. CI must run database integration suites against a replayed database; set ${variable} in the workflow.`);
  }
  return describe.skip;
}
