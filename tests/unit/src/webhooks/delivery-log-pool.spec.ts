import { createDeliveryLogPool } from "../../../../apps/webhooks/src/delivery-log";

const URL = "postgres://webhooks:secret-password@db.example.test:5432/postgres";
const KEYS = ["NODE_ENV", "DATABASE_SSL_CA", "DATABASE_SSL_REJECT_UNAUTHORIZED"] as const;

// The delivery-history pool used { rejectUnauthorized: false } in production and swallowed pool errors.
describe("webhook delivery-history pool", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const key of KEYS) { saved[key] = process.env[key]; delete process.env[key]; } });
  afterEach(() => {
    for (const key of KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    jest.restoreAllMocks();
  });

  it("verifies the database certificate in production unless explicitly opted out", async () => {
    process.env.NODE_ENV = "production";
    const verified = createDeliveryLogPool(URL);
    expect((verified as unknown as { options: { ssl?: unknown } }).options.ssl).toEqual({ rejectUnauthorized: true });
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = "false";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const optedOut = createDeliveryLogPool(URL);
    expect((optedOut as unknown as { options: { ssl?: unknown } }).options.ssl).toEqual({ rejectUnauthorized: false });
    await Promise.all([verified.end(), optedOut.end()]);
  });

  it("logs idle-client errors without the connection string", async () => {
    const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = createDeliveryLogPool(URL);
    pool.emit("error", Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" }));
    expect(JSON.parse(String(logged.mock.calls[0][0]))).toMatchObject({ type: "apicenter_postgres_pool_error", pool: "webhook-deliveries", code: "57P01" });
    expect(String(logged.mock.calls[0][0])).not.toContain("secret-password");
    await pool.end();
  });
});
