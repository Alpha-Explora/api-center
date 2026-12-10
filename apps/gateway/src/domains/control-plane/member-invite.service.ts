import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "@database/prisma.service";
import { AuditEventsService } from "@audit/audit-events.service";
import { consoleUrlFrom, INVITE_COOLDOWN_MS, inviteMessage, type InviteFailure, type InviteOutcome } from "./member-invite";
import type { FetchLike } from "./capability-configuration.service";
import { withTenant } from "./tenant-transaction";
import { PlatformMailService } from "./platform-mail.service";

const INVITE_SENT = "control_plane.member.invite_sent";

@Injectable()
export class MemberInviteService {
  private readonly mail: PlatformMailService;
  private readonly recentlySent = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditEventsService,
    @Optional() mail?: PlatformMailService,
  ) {
    this.mail = mail ?? new PlatformMailService();
  }

  useFetch(fetchImpl: FetchLike) {
    this.mail.useFetch(fetchImpl);
  }

  async invite(input: { organizationId: string; email: string; role: string; invitedBy: string; invitedByName?: string }): Promise<InviteOutcome> {
    const consoleUrl = consoleUrlFrom(process.env.MANAGEMENT_CONSOLE_URL);
    let text = "";
    let outcome: InviteOutcome;
    try {
      const { organizationName, expiresAt, projects } = await this.details(input.organizationId, input.email);
      const message = inviteMessage({ ...input, organizationName, consoleUrl, expiresAt, projects });
      text = message.text;
      const replyTo = /^[^\s@:]+@[^\s@]+$/.test(input.invitedBy) ? input.invitedBy : undefined;
      const failure = (await this.sentRecently(input)) ? recentlyInvited : await this.mail.deliver(input.email, message, replyTo);
      outcome = failure ? { status: "not_sent", ...failure, consoleUrl, text } : { status: "sent", consoleUrl, text };
    } catch {
      outcome = { status: "not_sent", reason: "INVITE_FAILED", detail: "The invite could not be prepared", consoleUrl, text };
    }
    if (outcome.status === "sent") this.recentlySent.set(inviteKey(input), Date.now());
    await this.record(input, outcome);
    return outcome;
  }

  private async details(organizationId: string, email: string) {
    return withTenant(this.prisma, { organizationId }, async (db) => {
      const [organization, member, assignments] = await Promise.all([
        db.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
        db.organizationMember.findUnique({ where: { organization_members_pkey: { organizationId, email } }, select: { inviteExpiresAt: true } }),
        db.cpProjectRoleAssignment.findMany({ where: { organizationId, memberEmail: email }, select: { projectId: true, role: true } }),
      ]);
      const names = assignments.length
        ? await db.cpProject.findMany({ where: { organizationId, id: { in: assignments.map((row) => row.projectId) } }, select: { id: true, name: true } })
        : [];
      const nameOf = new Map(names.map((project) => [project.id, project.name]));
      return {
        organizationName: organization?.name ?? "an organization",
        expiresAt: member?.inviteExpiresAt ?? undefined,
        projects: assignments.flatMap((row) => (nameOf.has(row.projectId) ? [{ name: nameOf.get(row.projectId) as string, role: row.role }] : [])),
      };
    });
  }

  private async sentRecently(input: { organizationId: string; email: string }): Promise<boolean> {
    const key = inviteKey(input);
    const since = Date.now() - INVITE_COOLDOWN_MS;
    for (const [entry, sentAt] of this.recentlySent) if (sentAt < since) this.recentlySent.delete(entry);
    if (this.recentlySent.has(key)) return true;
    return this.audit.hasEventSince({ action: INVITE_SENT, resourceType: "member", resourceId: key, since: new Date(since) });
  }

  private async record(input: { organizationId: string; email: string; invitedBy: string }, outcome: InviteOutcome) {
    await this.audit.record({
      type: outcome.status === "sent" ? INVITE_SENT : "control_plane.member.invite_not_sent",
      actionFamily: "registration",
      actor: input.invitedBy,
      organizationId: input.organizationId,
      resourceType: "member",
      resourceId: inviteKey(input),
      severity: outcome.status === "sent" ? "info" : "warning",
      message: outcome.status === "sent" ? "member invite sent" : `member invite not sent: ${outcome.reason}`,
      payload: outcome.status === "sent" ? { consoleUrl: outcome.consoleUrl } : { reason: outcome.reason, detail: outcome.detail },
    }).catch(() => undefined);
  }
}

const recentlyInvited: { reason: InviteFailure; detail: string } = {
  reason: "RECENTLY_INVITED",
  detail: "An invite to this email for this organization was sent in the last 24 hours",
};

function inviteKey(input: { organizationId: string; email: string }): string {
  return `${input.organizationId}:${input.email}`;
}
