// A fetch for tenant-chosen upstreams that connects only to addresses it has checked. Checking a
// host's addresses and then calling fetch() resolves the name twice, so a tenant controlling DNS
// could answer the check with a public address and the connection with a private one (DNS
// rebinding). Here the address check runs inside the socket's own lookup, so the address that
// passed is the address connected to.

import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { AppError } from "../errors";
import { assertUpstreamUrlShape, defaultAddressResolver, isPrivateAddress, type AddressResolver } from "./upstream-guard";
import type { FetchLike } from "./signed-forward";

export interface PinnedFetchOptions {
  allowHttp?: boolean;
  /** Local development only: skip the address checks (see upstreamGuardOptions). */
  allowPrivateForTesting?: boolean;
  resolve?: AddressResolver;
  /** Which resolved addresses are refused; private, loopback, link-local and metadata by default. */
  isBlocked?: (address: string) => boolean;
}

const NO_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function createPinnedFetch(options: PinnedFetchOptions = {}): FetchLike {
  const resolve = options.resolve ?? defaultAddressResolver;
  const isBlocked = options.allowPrivateForTesting ? () => false : (options.isBlocked ?? isPrivateAddress);

  const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
    resolve(hostname)
      .then((addresses) => {
        if (addresses.length === 0) throw new AppError("Upstream host does not resolve", 400, "UPSTREAM_NOT_ALLOWED");
        if (addresses.some(isBlocked)) throw new AppError("Upstream address is not publicly routable", 400, "UPSTREAM_NOT_ALLOWED");
        const entries = addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
        if (lookupOptions.all) callback(null, entries);
        else callback(null, entries[0].address, entries[0].family);
      })
      .catch((error: Error) => callback(error as NodeJS.ErrnoException, ""));
  };

  return async (url, init) => {
    // IP literals never reach `lookup`, so their shape check here is the address check.
    const target = assertUpstreamUrlShape(url, options);
    const client = target.protocol === "https:" ? https : http;
    const signal = init.signal ?? undefined;
    return new Promise<globalThis.Response>((resolvePromise, reject) => {
      const fail = (error: unknown) => reject(signal?.aborted ? signal.reason : error);
      const request = client.request(
        target,
        { method: init.method ?? "GET", headers: init.headers as http.OutgoingHttpHeaders, lookup, ...(signal ? { signal } : {}) },
        (upstream) => {
          const chunks: Buffer[] = [];
          upstream.on("data", (chunk: Buffer) => chunks.push(chunk));
          upstream.on("error", fail);
          upstream.on("end", () => {
            try {
              const status = upstream.statusCode ?? 502;
              const headers = new Headers();
              for (const [name, value] of Object.entries(upstream.headers)) {
                if (value === undefined) continue;
                for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
              }
              resolvePromise(new Response(NO_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks), { status, headers }));
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      request.on("error", fail);
      if (init.body !== undefined && init.body !== null) request.write(init.body as string | Buffer);
      request.end();
    });
  };
}
