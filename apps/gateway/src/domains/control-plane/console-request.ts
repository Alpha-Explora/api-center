// Request parsing shared by the console controllers: schemas for path and body values, the route
// prefixes of an environment and an application, and the environment access check.

import { z } from "zod";
import { ValidationError } from "@shared/errors";
import type { ConsoleActor } from "./console-access.policy";
import type { ConsoleAccessService } from "./console-access.service";
import type { ConsoleRequest } from "./console-actor.guard";
import type { EnvironmentScope } from "./control-plane-admin.service";

export const slugSchema = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/, "must be lowercase letters, digits and hyphens");
// Names appear in invite subjects and headers, so control characters such as newlines are refused.
export const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}]*$/u, "must not contain control characters");
export const emailSchema = z.string().trim().toLowerCase().email().max(320);
export const organizationIdSchema = z.string().uuid();
/** A project, application or team name as the resource routes accept it. */
export const displayNameSchema = z.string().trim().min(1).max(128);
/** Who a platform caller acts for, recorded in the audit trail. */
export const onBehalfOfSchema = z.string().trim().min(1).max(200);
export const environmentSchema = z.enum(["test", "live"]);
export const resourceIdSchema = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{24}$`), `must be a ${prefix}_ identifier`);

/** Route prefix of one project environment. */
export const ENV = "organizations/:organizationId/projects/:projectId/environments/:environment";
/** Route prefix of one application in a project environment. */
export const APP = `${ENV}/applications/:applicationId`;

export function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${label}.${issue.path.join(".")}` : label;
    throw new ValidationError(`${path} ${issue?.message ?? "is invalid"}`);
  }
  return result.data;
}

export function actorOf(req: ConsoleRequest): ConsoleActor {
  if (!req.consoleActor) throw new ValidationError("Console actor is missing");
  return req.consoleActor;
}

export function projectScope(params: Record<string, string>) {
  return {
    organizationId: parse(organizationIdSchema, params.organizationId, "organizationId"),
    projectId: parse(resourceIdSchema("prj"), params.projectId, "projectId"),
  };
}

export function scopeFrom(params: Record<string, string>): EnvironmentScope {
  return { ...projectScope(params), environmentKind: parse(environmentSchema, params.environment, "environment") };
}

export function applicationIdFrom(params: Record<string, string>): string {
  return parse(resourceIdSchema("app"), params.applicationId, "applicationId");
}

/** Parses the environment in the path and checks the actor may read or write it. */
export async function authorizeEnvironment(
  access: ConsoleAccessService,
  params: Record<string, string>,
  req: ConsoleRequest,
  action: "environment.read" | "environment.write",
) {
  const scope = scopeFrom(params);
  const actor = actorOf(req);
  await access.require(actor, scope.organizationId, action, { projectId: scope.projectId, environmentKind: scope.environmentKind });
  return { scope, actor };
}
