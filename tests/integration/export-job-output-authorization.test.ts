import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { spawnSync } from "child_process";
import { readFileSync, readdirSync } from "fs";
import path from "path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Placeholder signing key for the local stand-in of PostgREST and Storage.
 * It is not a credential for any deployed service.
 */
const TEST_JWT_SECRET = "test-jwt-secret";

const ATTACKER_ID = "11111111-1111-4111-8111-111111111111";
const VICTIM_ID = "22222222-2222-4222-8222-222222222222";
const DB_NAME = `export_authz_${process.pid}`;

const VICTIM_BYTES = Buffer.from("victim-private-export-bytes");
const OWNER_BYTES = Buffer.from("owner-canonical-export-bytes");

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => {
        const userId = (globalThis as { __exportAuthUserId?: string }).__exportAuthUserId;
        return {
          data: { user: userId ? { id: userId } : null },
          error: null,
        };
      },
    },
  }),
}));

interface StartedApi {
  origin: string;
  close: () => Promise<void>;
}

interface SessionClaims {
  role: string;
  sub?: string;
  exp?: number;
  url?: string;
}

let origin = "";
let attacker: SupabaseClient;
let serviceJwt = "";
let attackerJwt = "";
let victimProjectId = "";
let victimJobId = "";
let victimPath = "";
const objectBytes = new Map<string, Buffer>();
const swapAfterFirstRead = new Map<string, string>();
const readsByJob = new Map<string, number>();
let exportColumns = new Set<string>();

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString("base64url");
}

function signJwt(payload: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac("sha256", TEST_JWT_SECRET).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token: string): SessionClaims {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("malformed token");
  }
  const [header, body, sig] = parts;
  const expected = createHmac("sha256", TEST_JWT_SECRET).update(`${header}.${body}`).digest();
  const actual = Buffer.from(sig, "base64url");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error("bad signature");
  }
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SessionClaims;
  if (typeof payload.exp === "number" && payload.exp < Date.now() / 1000) {
    throw new Error("expired");
  }
  if (
    payload.role !== "anon" &&
    payload.role !== "authenticated" &&
    payload.role !== "service_role"
  ) {
    throw new Error("role is not granted to authenticator");
  }
  return payload;
}

function psql(database: string, sql: string): string {
  const result = spawnSync(
    "sudo",
    ["-u", "postgres", "psql", "-d", database, "-v", "ON_ERROR_STOP=1", "-t", "-A", "-q"],
    { input: sql, encoding: "utf8" }
  );
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `psql exited ${result.status}`);
  }
  return result.stdout.trim();
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  if (typeof value === "object") {
    return `${quoteText(JSON.stringify(value))}::jsonb`;
  }
  return quoteText(String(value));
}

function quoteText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteIdent(name: string): string {
  if (!exportColumns.has(name)) {
    throw new Error(`unknown export_jobs column ${name}`);
  }
  return `"${name}"`;
}

function runAs(role: string, claims: SessionClaims, query: string): unknown {
  const tag = `q${randomUUID().replace(/-/g, "")}`;
  const claimsJson = JSON.stringify({ ...claims, role });
  const sql = `SELECT public.test_api_exec(${quoteText(role)}, ${quoteText(claimsJson)}, $${tag}$${query}$${tag}$);`;
  const raw = psql(DB_NAME, sql);
  return JSON.parse(raw);
}

function parseFilters(search: URLSearchParams): string[] {
  const clauses: string[] = [];
  for (const [key, value] of search.entries()) {
    if (key === "select" || key === "on_conflict" || key === "columns" || key === "order") {
      continue;
    }
    const eq = /^eq\.(.*)$/.exec(value);
    if (eq) {
      clauses.push(`${quoteIdent(key)} = ${sqlLiteral(eq[1])}`);
      continue;
    }
    const inn = /^in\.\((.*)\)$/.exec(value);
    if (inn) {
      const items = inn[1].length === 0 ? [] : inn[1].split(",").map((item) => sqlLiteral(item));
      clauses.push(`${quoteIdent(key)} IN (${items.join(", ")})`);
      continue;
    }
    throw new Error(`unsupported filter ${key}=${value}`);
  }
  return clauses;
}

function selectList(search: URLSearchParams): string {
  const raw = search.get("select") ?? "*";
  if (raw.trim() === "*") {
    return "*";
  }
  return raw
    .split(",")
    .map((column) => quoteIdent(column.trim()))
    .join(", ");
}

function rememberRead(search: URLSearchParams): void {
  const idFilter = search.get("id");
  const eq = idFilter ? /^eq\.(.*)$/.exec(idFilter) : null;
  const jobId = eq?.[1];
  if (!jobId || !swapAfterFirstRead.has(jobId)) {
    return;
  }
  const seen = (readsByJob.get(jobId) ?? 0) + 1;
  readsByJob.set(jobId, seen);
  if (seen === 1) {
    const replacement = swapAfterFirstRead.get(jobId)!;
    psql(
      DB_NAME,
      `UPDATE export_jobs SET output_url = ${sqlLiteral(replacement)}, status = 'completed' WHERE id = ${sqlLiteral(jobId)};`
    );
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function claimsFrom(req: IncomingMessage): SessionClaims {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    throw new Error("missing bearer");
  }
  return verifyJwt(match[1]);
}

function objectExists(role: string, claims: SessionClaims, objectName: string): boolean {
  const rows = runAs(
    role,
    claims,
    `SELECT coalesce(json_agg(row_to_json(t)), '[]'::json) FROM (
      SELECT id FROM storage.objects
      WHERE bucket_id = 'exports' AND name = ${sqlLiteral(objectName)}
    ) t`
  ) as unknown[];
  return rows.length > 0;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", origin);
  try {
    if (url.pathname === "/rest/v1/export_jobs") {
      const claims = claimsFrom(req);
      if (req.method === "GET" || req.method === "HEAD") {
        const where = parseFilters(url.searchParams);
        const rows = runAs(
          claims.role,
          claims,
          `SELECT coalesce(json_agg(row_to_json(t)), '[]'::json) FROM (
            SELECT ${selectList(url.searchParams)} FROM export_jobs
            ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ) t`
        );
        rememberRead(url.searchParams);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(req.method === "HEAD" ? undefined : JSON.stringify(rows));
        return;
      }
      if (req.method === "PATCH") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const assignments = Object.entries(body).map(
          ([column, value]) => `${quoteIdent(column)} = ${sqlLiteral(value)}`
        );
        if (assignments.length === 0) {
          res.writeHead(204);
          res.end();
          return;
        }
        const where = parseFilters(url.searchParams);
        const prefer = req.headers.prefer ?? "";
        const returning = String(prefer).includes("return=representation")
          ? `status, output_url, ${selectList(url.searchParams) === "*" ? "*" : selectList(url.searchParams)}`
          : "1";
        const rows = runAs(
          claims.role,
          claims,
          `WITH updated AS (
            UPDATE export_jobs SET ${assignments.join(", ")}
            ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
            RETURNING ${returning}
          )
          SELECT coalesce(json_agg(row_to_json(updated)), '[]'::json) FROM updated`
        ) as unknown[];
        if (String(prefer).includes("return=representation")) {
          const accept = req.headers.accept ?? "";
          const payload = accept.includes("application/vnd.pgrst.object+json")
            ? (rows[0] ?? null)
            : rows;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const signPrefix = "/storage/v1/object/sign/exports/";
    if (url.pathname.startsWith(signPrefix)) {
      const objectName = decodeURIComponent(url.pathname.slice(signPrefix.length));
      if (req.method === "POST") {
        const claims = claimsFrom(req);
        if (!objectExists(claims.role, claims, objectName)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ statusCode: "404", error: "not_found", message: "Object not found" })
          );
          return;
        }
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const token = signJwt({ url: `exports/${objectName}`, exp, role: "authenticated" });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ signedURL: `/object/sign/exports/${objectName}?token=${token}` }));
        return;
      }
      if (req.method === "GET") {
        const token = url.searchParams.get("token") ?? "";
        const payload = verifyJwt(token);
        const pathClaim = `exports/${objectName}`;
        if (payload.url !== pathClaim) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Invalid signature" }));
          return;
        }
        if (!objectExists("service_role", { role: "service_role" }, objectName)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Object not found" }));
          return;
        }
        const bytes = objectBytes.get(objectName);
        if (!bytes) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(bytes);
        return;
      }
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ message, code: "PGRST000" }));
  }
}

function listen(): Promise<StartedApi> {
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("failed to bind the local API");
      }
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, reject) => {
            server.close((error) => (error ? reject(error) : done()));
          }),
      });
    });
  });
}

function bootstrapDatabase(): void {
  psql(
    "postgres",
    `
    DO $$ BEGIN CREATE ROLE anon NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated NOLOGIN NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    ALTER ROLE service_role BYPASSRLS;
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${quoteText(DB_NAME)} AND pid <> pg_backend_pid();
    DROP DATABASE IF EXISTS ${DB_NAME};
    CREATE DATABASE ${DB_NAME};
    `
  );

  psql(
    DB_NAME,
    `
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT nullif(
        coalesce(
          current_setting('request.jwt.claim.sub', true),
          (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
        ),
        ''
      )::uuid;
    $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE storage.buckets (
      id text PRIMARY KEY,
      name text,
      public boolean,
      file_size_limit bigint,
      allowed_mime_types text[]
    );
    CREATE TABLE storage.objects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      bucket_id text REFERENCES storage.buckets(id),
      name text
    );
    CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
    LANGUAGE plpgsql AS $$
    DECLARE
      _parts text[];
    BEGIN
      SELECT string_to_array(name, '/') INTO _parts;
      RETURN _parts[1:array_length(_parts,1)-1];
    END $$;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
    GRANT ALL ON storage.buckets TO anon, authenticated, service_role;
    GRANT ALL ON storage.objects TO anon, authenticated, service_role;

    GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
    `
  );

  const migrationDir = path.join(process.cwd(), "supabase/migrations");
  const files = readdirSync(migrationDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = readFileSync(path.join(migrationDir, file), "utf8");
    psql(DB_NAME, sql);
  }

  psql(
    DB_NAME,
    `
    GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
    CREATE OR REPLACE FUNCTION public.test_api_exec(p_role text, p_claims text, p_sql text)
    RETURNS json
    LANGUAGE plpgsql
    AS $$
    DECLARE
      result json;
    BEGIN
      PERFORM set_config('request.jwt.claims', p_claims, true);
      PERFORM set_config('role', p_role, true);
      EXECUTE p_sql INTO result;
      RETURN result;
    END;
    $$;
    `
  );
}

function storeExport(objectName: string, bytes: Buffer): void {
  objectBytes.set(objectName, bytes);
  psql(
    DB_NAME,
    `INSERT INTO storage.objects (bucket_id, name) VALUES ('exports', ${sqlLiteral(objectName)});`
  );
}

function canonicalPath(userId: string, projectId: string, jobId: string): string {
  return `${userId}/${projectId}/${jobId}.mp4`;
}

function seedProject(userId: string, name: string): string {
  const id = randomUUID();
  psql(
    DB_NAME,
    `INSERT INTO projects (id, user_id, name) VALUES (${sqlLiteral(id)}, ${sqlLiteral(userId)}, ${sqlLiteral(name)});`
  );
  return id;
}

function seedJob(
  projectId: string,
  userId: string,
  status: string,
  outputUrl: string | null,
  id = randomUUID()
): string {
  psql(
    DB_NAME,
    `INSERT INTO export_jobs (id, project_id, user_id, status, settings, progress, output_url)
     VALUES (
       ${sqlLiteral(id)},
       ${sqlLiteral(projectId)},
       ${sqlLiteral(userId)},
       ${sqlLiteral(status)},
       '{}'::jsonb,
       0,
       ${sqlLiteral(outputUrl)}
     );`
  );
  return id;
}

async function downloadedBytes(downloadUrl: string | undefined): Promise<Buffer | null> {
  if (!downloadUrl) {
    return null;
  }
  const response = await fetch(downloadUrl);
  if (!response.ok) {
    return null;
  }
  return Buffer.from(await response.arrayBuffer());
}

function isVictimExport(bytes: Buffer | null): boolean {
  return Boolean(bytes && bytes.equals(VICTIM_BYTES));
}

describe("export job output authorization", () => {
  let api: StartedApi;

  beforeAll(async () => {
    bootstrapDatabase();
    exportColumns = new Set(
      psql(
        DB_NAME,
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'export_jobs';`
      )
        .split("\n")
        .map((column) => column.trim())
        .filter(Boolean)
    );

    psql(
      DB_NAME,
      `INSERT INTO auth.users (id) VALUES (${sqlLiteral(ATTACKER_ID)}), (${sqlLiteral(VICTIM_ID)});`
    );
    victimProjectId = seedProject(VICTIM_ID, "victim project");
    victimJobId = randomUUID();
    victimPath = canonicalPath(VICTIM_ID, victimProjectId, victimJobId);
    storeExport(victimPath, VICTIM_BYTES);

    api = await listen();
    origin = api.origin;
    process.env.NEXT_PUBLIC_SUPABASE_URL = origin;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    serviceJwt = signJwt({ role: "service_role", exp: Math.floor(Date.now() / 1000) + 3600 });
    process.env.SUPABASE_SERVICE_ROLE_KEY = serviceJwt;
    attackerJwt = signJwt({
      role: "authenticated",
      sub: ATTACKER_ID,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    attacker = createClient(origin, "test-anon-key", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${attackerJwt}` } },
    });
    (globalThis as { __exportAuthUserId?: string }).__exportAuthUserId = ATTACKER_ID;
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    psql(
      "postgres",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${quoteText(DB_NAME)} AND pid <> pg_backend_pid();
       DROP DATABASE IF EXISTS ${DB_NAME};`
    );
  });

  it("still signs the export stored at the server-generated key for that job", async () => {
    const { getExportJob } = await import("@/lib/export/server");
    const projectId = seedProject(ATTACKER_ID, "owner project");
    const jobId = randomUUID();
    const ownedPath = canonicalPath(ATTACKER_ID, projectId, jobId);
    storeExport(ownedPath, OWNER_BYTES);
    seedJob(projectId, ATTACKER_ID, "completed", ownedPath, jobId);

    const job = await getExportJob(jobId, ATTACKER_ID);
    const bytes = await downloadedBytes(job?.downloadUrl);

    expect(bytes?.equals(OWNER_BYTES)).toBe(true);
    expect(isVictimExport(bytes)).toBe(false);
  });

  it("does not return another user export after the owner rewrites status and output path", async () => {
    const { getExportJob } = await import("@/lib/export/server");
    const projectId = seedProject(ATTACKER_ID, "attacker project");
    const jobId = seedJob(projectId, ATTACKER_ID, "pending", null);

    await attacker
      .from("export_jobs")
      .update({ status: "completed", output_url: victimPath, error_message: null })
      .eq("id", jobId)
      .eq("user_id", ATTACKER_ID);

    let leaked = false;
    try {
      const job = await getExportJob(jobId, ATTACKER_ID);
      leaked = isVictimExport(await downloadedBytes(job?.downloadUrl));
    } catch {
      leaked = false;
    }

    expect(leaked).toBe(false);
  });

  it("does not return another user export from the render status route", async () => {
    const { GET } = await import("@/app/api/render/[jobId]/route");
    const projectId = seedProject(ATTACKER_ID, "route project");
    const jobId = seedJob(projectId, ATTACKER_ID, "pending", null);

    await attacker
      .from("export_jobs")
      .update({ status: "completed", output_url: victimPath })
      .eq("id", jobId);

    const response = await GET(new Request(`${origin}/api/render/${jobId}`), {
      params: Promise.resolve({ jobId }),
    });
    const body = (await response.json()) as { downloadUrl?: string };
    const bytes = await downloadedBytes(body.downloadUrl);

    expect(isVictimExport(bytes)).toBe(false);
  });

  it("does not sign a path that changes between the authorization read and the signature", async () => {
    const { getExportJob } = await import("@/lib/export/server");
    const projectId = seedProject(ATTACKER_ID, "toctou project");
    const jobId = randomUUID();
    const ownedPath = canonicalPath(ATTACKER_ID, projectId, jobId);
    storeExport(ownedPath, OWNER_BYTES);
    seedJob(projectId, ATTACKER_ID, "completed", ownedPath, jobId);
    swapAfterFirstRead.set(jobId, victimPath);
    readsByJob.set(jobId, 0);

    let leaked = false;
    try {
      const job = await getExportJob(jobId, ATTACKER_ID);
      leaked = isVictimExport(await downloadedBytes(job?.downloadUrl));
    } catch {
      leaked = false;
    }

    expect(leaked).toBe(false);
  });

  it("does not give the user JWT a signed URL for another user export object", async () => {
    const { data } = await attacker.storage.from("exports").createSignedUrl(victimPath, 60);
    const bytes = await downloadedBytes(data?.signedUrl);
    expect(isVictimExport(bytes)).toBe(false);
  });
});
