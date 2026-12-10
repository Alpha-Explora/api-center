import { z } from "zod";
import type { EnvironmentKind } from "../model/control-plane";
import { call, env, org, project, send } from "./http";

export const lifecycle = {
  setApplicationStatus: (organizationId: string, projectId: string, kind: EnvironmentKind, applicationId: string, status: "active" | "suspended") =>
    call(z.unknown(), `${env(organizationId, projectId, kind)}/applications/${encodeURIComponent(applicationId)}/status`, send("PUT", { status })),
  setProjectStatus: (organizationId: string, projectId: string, status: "active" | "archived") =>
    call(z.unknown(), `${project(organizationId, projectId)}/status`, send("PUT", { status })),
  deleteTeam: (organizationId: string, teamId: string) =>
    call(z.unknown(), `${org(organizationId)}/teams/${encodeURIComponent(teamId)}`, send("DELETE")),
};
