import { createHash } from "node:crypto";

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function verifyAuditEvents(rows, totalCount = rows.length) {
  let previousHash = null;
  let expectedSequence = 1n;
  for (const row of rows) {
    const sequence = BigInt(row.sequence_no);
    if (sequence !== expectedSequence || row.previous_hash !== previousHash) {
      return {
        valid: false,
        complete: false,
        checked: Number(expectedSequence - 1n),
        total: totalCount,
        firstInvalidSequence: String(sequence),
        reason: sequence !== expectedSequence ? "sequence_gap" : "previous_hash_mismatch"
      };
    }
    const event = {
      organizationId: row.organization_id,
      sequence: sequence.toString(),
      principalId: row.actor_principal_id,
      action: row.action,
      resourceType: row.resource_type,
      resourceId: String(row.resource_id),
      requestId: row.request_id,
      payload: row.payload,
      previousHash: row.previous_hash,
      occurredAt: new Date(row.occurred_at).toISOString()
    };
    const calculated = createHash("sha256").update(canonicalJson(event)).digest("hex");
    if (calculated !== row.event_hash) {
      return {
        valid: false,
        complete: false,
        checked: Number(expectedSequence - 1n),
        total: totalCount,
        firstInvalidSequence: String(sequence),
        reason: "event_hash_mismatch"
      };
    }
    previousHash = row.event_hash;
    expectedSequence += 1n;
  }
  return {
    valid: true,
    complete: rows.length === totalCount,
    checked: rows.length,
    total: totalCount,
    lastSequence: rows.length ? String(expectedSequence - 1n) : "0",
    lastHash: previousHash
  };
}
