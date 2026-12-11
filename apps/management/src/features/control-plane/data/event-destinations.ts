import { z } from "zod";
import type { EnvironmentKind } from "../model/control-plane";
import { createdWebhookSchema, eventDestinationSchema, rotatedSecretSchema, type WebhookBody } from "../model/event-destinations";
import { eventTypeSchema } from "../model/event-types";
import { call, env, org, send } from "./http";

type Scope = { organizationId: string; projectId: string; kind: EnvironmentKind };

const base = ({ organizationId, projectId, kind }: Scope) => `${env(organizationId, projectId, kind)}/event-destinations`;

export const eventDestinations = {
  list: (scope: Scope) => call(z.array(eventDestinationSchema), base(scope)),
  createWebhook: (scope: Scope, body: WebhookBody) => call(createdWebhookSchema, `${base(scope)}/webhooks`, send("POST", body)),
  rotateSecret: (scope: Scope, destinationId: string) =>
    call(rotatedSecretSchema, `${base(scope)}/${encodeURIComponent(destinationId)}/rotate-secret`, send("POST", {})),
  disable: (scope: Scope, destinationId: string) =>
    call(eventDestinationSchema, `${base(scope)}/${encodeURIComponent(destinationId)}/disable`, send("POST", {})),
  setEventTypes: (scope: Scope, destinationId: string, eventTypes: string[]) =>
    call(eventDestinationSchema, `${base(scope)}/${encodeURIComponent(destinationId)}/event-types`, send("PUT", { eventTypes })),
  eventTypes: (organizationId: string) => call(z.array(eventTypeSchema), `${org(organizationId)}/event-types`),
};
