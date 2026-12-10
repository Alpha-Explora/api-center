import { auditPageSchema } from "../model/observability";
import { call } from "./http";

export const platformAudit = {
  events: (search: string) => call(auditPageSchema, `audit-events?${search}`),
};
