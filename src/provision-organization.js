import { Pool } from "pg";

export function parseProvisioningArgs(args) {
  const values = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!["--name", "--slug", "--owner-sub"].includes(key) || values.has(key)) {
      throw new Error(`Unknown or duplicate argument: ${key}`);
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    values.set(key, value);
    index += 1;
  }
  const input = {
    name: values.get("--name")?.trim(),
    slug: values.get("--slug")?.trim().toLowerCase(),
    ownerSubject: values.get("--owner-sub")?.trim()
  };
  if (!input.name || input.name.length > 160) throw new Error("Organization name must contain 1–160 characters");
  if (!input.slug || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(input.slug)) throw new Error("Slug must be 2–63 lowercase letters, digits, or hyphens");
  if (!input.ownerSubject || input.ownerSubject.length > 255) throw new Error("Owner subject must contain 1–255 characters");
  return Object.freeze(input);
}

export async function provisionOrganization(pool, input) {
  const { name, slug, ownerSubject } = parseProvisioningArgs([
    "--name", input.name,
    "--slug", input.slug,
    "--owner-sub", input.ownerSubject
  ]);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`organization-slug:${slug}`]
    );
    const created = await client.query(
      "INSERT INTO organizations (name, slug) VALUES ($1,$2) RETURNING id, name, slug, created_at",
      [name, slug]
    );
    await client.query(
      "INSERT INTO organization_memberships (organization_id, principal_id, role) VALUES ($1,$2,'owner')",
      [created.rows[0].id, ownerSubject]
    );
    await client.query("COMMIT");
    return created.rows[0];
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  if (!process.env.DATABASE_ADMIN_URL) {
    throw new Error("DATABASE_ADMIN_URL is required; do not use the tenant runtime connection");
  }
  const input = parseProvisioningArgs(process.argv.slice(2));
  const pool = new Pool({
    connectionString: process.env.DATABASE_ADMIN_URL,
    max: 1,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: "opengrant-atlas-org-provisioner"
  });
  try {
    const organization = await provisionOrganization(pool, input);
    process.stdout.write(JSON.stringify({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      ownerSubject: input.ownerSubject
    }) + "\n");
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  main().catch(error => {
    process.stderr.write(`organization_provisioning_failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
