import { createHash, randomUUID } from "node:crypto";
import { createPostgresPool, PostgresStore } from "./postgres-store.js";

const INTERVAL_MS = 15_000;
const MAX_PAGES = 10_000;

function requiredEnvironment(name) {
  const value = process.env[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "_required");
  return value.trim();
}

function deterministicUuid(value) {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function expirePartnerCapacityReservations({
  store, principalId, organizationId, now = () => Date.now(), requestIdFactory = randomUUID
} = {}) {
  if (!store || typeof store.listPartnerCapacityReservations !== "function"
    || typeof store.transitionPartnerCapacityReservation !== "function") {
    throw new TypeError("A configured PostgresStore is required");
  }
  if (typeof principalId !== "string" || !principalId.trim()) throw new TypeError("A worker principal is required");
  if (typeof organizationId !== "string" || !organizationId.trim()) throw new TypeError("A worker organization is required");

  let scanned = 0;
  let expired = 0;
  let skipped = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await store.listPartnerCapacityReservations(principalId, organizationId, { limit: 100, offset: page * 100 });
    const rows = result.data || [];
    scanned += rows.length;
    for (const reservation of rows) {
      if (!["requested", "provider_approved"].includes(reservation.latest_action)
        || new Date(reservation.expires_at).getTime() > now()) {
        skipped += 1;
        continue;
      }
      const idempotencyKey = deterministicUuid(`capacity-reservation-expiry:${reservation.id}:${new Date(reservation.expires_at).toISOString()}`);
      try {
        await store.transitionPartnerCapacityReservation(
          principalId, organizationId, reservation.id, "expired",
          "Reservation approval window elapsed without bilateral confirmation.",
          idempotencyKey, requestIdFactory()
        );
        expired += 1;
      } catch (error) {
        // Concurrent workers may observe the same pending row. Re-read its state;
        // only suppress a race when another actor has already advanced the ledger.
        const current = await store.listPartnerCapacityReservations(principalId, organizationId, { limit: 100, offset: page * 100 });
        const latest = current.data?.find(item => item.id === reservation.id);
        if (latest && !["requested", "provider_approved"].includes(latest.latest_action)) {
          skipped += 1;
          continue;
        }
        throw error;
      }
    }
    if (rows.length < 100) break;
  }
  return { scanned, expired, skipped };
}

async function main() {
  const command = process.argv[2] || "run-once";
  if (!["run-once", "serve"].includes(command)) throw new TypeError("Command must be run-once or serve");
  const principalId = requiredEnvironment("CAPACITY_EXPIRY_WORKER_PRINCIPAL_ID");
  const organizationIds = requiredEnvironment("CAPACITY_EXPIRY_WORKER_ORGANIZATION_IDS")
    .split(",").map(value => value.trim()).filter(Boolean);
  if (!organizationIds.length || organizationIds.length > 500) throw new TypeError("Configure between 1 and 500 worker organization IDs");
  const pool = createPostgresPool();
  const store = new PostgresStore(pool);
  const run = async () => {
    const results = [];
    for (const organizationId of organizationIds) {
      results.push({ organizationId, ...await expirePartnerCapacityReservations({ store, principalId, organizationId }) });
    }
    if (results.some(item => item.expired > 0)) process.stdout.write(JSON.stringify(results) + "\n");
  };
  try {
    if (command === "run-once") return await run();
    process.stdout.write("Partner capacity reservation expiry worker started\n");
    while (true) {
      try { await run(); }
      catch (error) { process.stderr.write(String(error?.code || error?.message || "CAPACITY_EXPIRY_WORKER_ERROR") + "\n"); }
      await sleep(INTERVAL_MS);
    }
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.code || error?.message || "CAPACITY_EXPIRY_WORKER_FAILED") + "\n");
    process.exitCode = 1;
  });
}
