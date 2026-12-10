import { z } from "zod";

export const smsSenderSchema = z.object({
  configured: z.boolean(),
  senderId: z.string().nullable(),
  platformSenderConfigured: z.boolean(),
  dailyLimit: z.number().nullable().optional(),
  allowedPrefixes: z.array(z.string()).nullable().optional(),
  defaults: z.object({ dailyLimit: z.number(), allowedPrefixes: z.array(z.string()) }).optional(),
});
export type SmsSender = z.infer<typeof smsSenderSchema>;

export type SmsSenderForm = { senderId: string };
export type SmsSenderBody = { senderId: string };

const E164 = /^\+[1-9]\d{6,14}$/;
const ALPHANUMERIC_SENDER = /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/;

export const smsSenderFormSchema = z.object({
  senderId: z
    .string()
    .trim()
    .min(1, "Enter a phone number or sender name.")
    .refine(
      (value) => E164.test(value) || ALPHANUMERIC_SENDER.test(value),
      "Use a phone number like +639171234567, or 1–11 letters, digits or spaces with at least one letter.",
    ),
});

export function smsSenderBody(form: SmsSenderForm): SmsSenderBody {
  return { senderId: smsSenderFormSchema.parse(form).senderId };
}

export function smsSenderSummary(current: SmsSender): { tone: "success" | "warning" | "neutral"; label: string } {
  if (current.senderId) return { tone: "success", label: `Pinned to ${current.senderId}` };
  if (current.platformSenderConfigured) return { tone: "neutral", label: "Platform sender" };
  return { tone: "warning", label: "No sender" };
}
