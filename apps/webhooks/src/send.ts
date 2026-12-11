import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { publicOnlyLookup } from "./public-network";

export interface SendResult {
  status: number;
  responseSnippet: string;
}

export type Sender = (url: string, headers: Record<string, string>, body: string) => Promise<SendResult>;

export type Transport = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest;

const RESPONSE_LIMIT = 2048;

export function createHttpsSender(options: { timeoutMs?: number; transport?: Transport; lookup?: RequestOptions["lookup"] } = {}): Sender {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const transport: Transport = options.transport ?? httpsRequest;
  const lookup = options.lookup ?? publicOnlyLookup;
  return (url, headers, body) =>
    new Promise((resolve, reject) => {
      const target = new URL(url);
      if (target.protocol !== "https:") return reject(new Error("Webhook URLs must use https"));
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        outcome();
      };
      const req = transport(
        target,
        {
          method: "POST",
          headers: { ...headers, "content-length": Buffer.byteLength(body).toString() },
          lookup,
          timeout: timeoutMs,
        },
        (res) => {
          let snippet = "";
          const done = () => finish(() => resolve({ status: res.statusCode ?? 0, responseSnippet: snippet }));
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            snippet += chunk.slice(0, RESPONSE_LIMIT - snippet.length);
            if (snippet.length >= RESPONSE_LIMIT) {
              done();
              res.destroy();
            }
          });
          res.on("end", done);
          res.on("error", (error) => finish(() => reject(error)));
        },
      );
      deadline = setTimeout(() => {
        const error = new Error(`Webhook endpoint did not answer within ${timeoutMs} ms`);
        finish(() => reject(error));
        req.destroy(error);
      }, timeoutMs);
      req.on("timeout", () => req.destroy(new Error(`Webhook endpoint did not answer within ${timeoutMs} ms`)));
      req.on("error", (error) => finish(() => reject(error)));
      req.end(body);
    });
}
