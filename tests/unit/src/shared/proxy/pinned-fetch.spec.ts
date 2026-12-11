import http from "node:http";
import type { AddressInfo } from "node:net";
import { createPinnedFetch } from "../../../../../apps/gateway/src/shared/proxy/pinned-fetch";
import { assertPublicUpstream } from "../../../../../apps/gateway/src/shared/proxy/upstream-guard";

describe("createPinnedFetch", () => {
  let server: http.Server;
  let port: number;
  let received: Array<{ method?: string; url?: string; host?: string; body: string }>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ method: req.method, url: req.url, host: req.headers.host, body });
        res.setHeader("content-type", "application/json");
        res.setHeader("x-upstream", "yes");
        res.statusCode = 201;
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received = [];
  });

  it("refuses to connect when the name resolves to a private address at connection time (DNS rebinding)", async () => {
    // The first answer is public, so the registration-style check passes; the second is loopback.
    const answers = [["93.184.216.34"], ["127.0.0.1"]];
    const resolve = jest.fn(async () => answers.shift() ?? ["127.0.0.1"]);
    const url = `http://rebind.tenant.test:${port}/orders`;

    await expect(assertPublicUpstream(url, { allowHttp: true, resolve })).resolves.toBeInstanceOf(URL);
    const fetchPinned = createPinnedFetch({ allowHttp: true, resolve });
    await expect(fetchPinned(url, { method: "GET", headers: {} })).rejects.toMatchObject({ code: "UPSTREAM_NOT_ALLOWED" });
    expect(received).toHaveLength(0);
  });

  it("refuses a name with any private address among its answers", async () => {
    const fetchPinned = createPinnedFetch({ allowHttp: true, resolve: async () => ["93.184.216.34", "10.0.0.7"] });
    await expect(fetchPinned(`http://mixed.tenant.test:${port}/`, { method: "GET", headers: {} })).rejects.toMatchObject({
      code: "UPSTREAM_NOT_ALLOWED",
    });
    expect(received).toHaveLength(0);
  });

  it("refuses private IP literals, which never go through a lookup", async () => {
    const fetchPinned = createPinnedFetch({ allowHttp: true });
    await expect(fetchPinned(`http://127.0.0.1:${port}/`, { method: "GET", headers: {} })).rejects.toMatchObject({
      code: "UPSTREAM_NOT_ALLOWED",
    });
    expect(received).toHaveLength(0);
  });

  it("connects to the address it checked and returns the upstream response", async () => {
    // The name does not exist in DNS: the request can only arrive through the checked address.
    const fetchPinned = createPinnedFetch({ allowHttp: true, resolve: async () => ["127.0.0.1"], isBlocked: () => false });
    const response = await fetchPinned(`http://api.tenant.test:${port}/orders?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1 }),
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("x-upstream")).toBe("yes");
    expect(await response.json()).toEqual({ ok: true });
    expect(received).toEqual([{ method: "POST", url: "/orders?x=1", host: `api.tenant.test:${port}`, body: '{"id":1}' }]);
  });

  it("rejects with the timeout reason when the signal fires", async () => {
    const slow = http.createServer(() => undefined);
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const fetchPinned = createPinnedFetch({ allowHttp: true, resolve: async () => ["127.0.0.1"], isBlocked: () => false });
      const slowPort = (slow.address() as AddressInfo).port;
      await expect(
        fetchPinned(`http://slow.tenant.test:${slowPort}/`, { method: "GET", headers: {}, signal: AbortSignal.timeout(100) }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });
});
