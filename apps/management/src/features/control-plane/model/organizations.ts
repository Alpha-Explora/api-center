import { z } from "zod";

export const organizationSummarySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  status: z.string(),
  createdAt: z.string(),
  projectCount: z.number(),
  memberCount: z.number(),
});
export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const organizationSchema = organizationSummarySchema.omit({ projectCount: true, memberCount: true });

export const inviteSchema = z.object({
  status: z.enum(["sent", "not_sent"]),
  reason: z.string().optional(),
  detail: z.string().optional(),
  consoleUrl: z.string(),
  text: z.string(),
});
export type Invite = z.infer<typeof inviteSchema>;

export const createdOrganizationSchema = organizationSchema.extend({
  owner: z.object({ email: z.string(), role: z.string(), invite: inviteSchema }).nullable(),
});

export const memberChangeSchema = z.object({
  email: z.string(),
  role: z.string(),
  previousRole: z.string().nullable().optional(),
  invite: inviteSchema.nullable().optional(),
});
export type MemberChange = z.infer<typeof memberChangeSchema>;

const INVITE_FAILURES: Record<string, string> = {
  EMAIL_NOT_CONFIGURED: "Email is not configured on the gateway.",
  EMAIL_PROVIDER_NOT_CONFIGURED: "The email service has no provider configured.",
  EMAIL_UNAVAILABLE: "The email service could not be reached.",
  EMAIL_REJECTED: "The email service refused the message.",
  RECENTLY_INVITED: "An invite to this email went out in the last 24 hours.",
  INVITE_FAILED: "The invite could not be prepared.",
};

export function inviteFailureText(invite: Invite): string {
  return (invite.reason && INVITE_FAILURES[invite.reason]) ?? "The invite email could not be sent.";
}
