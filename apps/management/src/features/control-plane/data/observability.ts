import type { EnvironmentKind } from "../model/control-plane";
import {
  auditPageSchema,
  quotaMetersSchema,
  requestLogPageSchema,
  sharedCeilingMetersSchema,
  usageSeriesSchema,
  type UsageRange,
} from "../model/observability";
import { call, env, org } from "./http";

export const observability = {
  requests: (organizationId: string, projectId: string, kind: EnvironmentKind, search: string) =>
    call(requestLogPageSchema, `${env(organizationId, projectId, kind)}/requests?${search}`),
  usageSeries: (organizationId: string, projectId: string, kind: EnvironmentKind, range: UsageRange) =>
    call(usageSeriesSchema, `${env(organizationId, projectId, kind)}/usage/series?range=${range}`),
  quotaUsage: (organizationId: string, projectId: string, kind: EnvironmentKind) =>
    call(quotaMetersSchema, `${env(organizationId, projectId, kind)}/quota-usage`),
  sharedQuotaUsage: (organizationId: string) => call(sharedCeilingMetersSchema, `${org(organizationId)}/quota-usage`),
  auditEvents: (organizationId: string, search: string) => call(auditPageSchema, `${org(organizationId)}/audit-events?${search}`),
};
