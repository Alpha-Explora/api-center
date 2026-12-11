export type IntegrationDatabaseVariable =
  | 'LINKED_ACCOUNTS_TEST_DATABASE_URL'
  | 'MIGRATION_TEST_DATABASE_URL'
  | 'APICENTER_CONTROL_PLANE_TEST_URL';

export function describeWithDatabase(variable: IntegrationDatabaseVariable): jest.Describe {
  if (process.env[variable]) return describe;
  if (process.env.CI === 'true') {
    throw new Error(`${variable} is not set. CI must run database integration suites against a replayed database; set ${variable} in the workflow.`);
  }
  return describe.skip;
}
