import { createHmac } from "node:crypto";

export const SECRET_PREFIX = "whsec_";

export function signatureHeader(secrets: string[], id: string, timestamp: number, body: string): string {
  const content = `${id}.${timestamp}.${body}`;
  return secrets
    .map((secret) => {
      if (!secret.startsWith(SECRET_PREFIX)) throw new Error("Webhook secrets must start with whsec_");
      const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
      return `v1,${createHmac("sha256", key).update(content).digest("base64")}`;
    })
    .join(" ");
}
