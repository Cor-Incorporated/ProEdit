import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";

/**
 * In-process stand-in for the hosted Supabase services the render route calls.
 *
 * Row visibility is not reimplemented here. Migrations in supabase/migrations are
 * applied to Postgres, then each request runs as `authenticated` or `service_role`
 * the way Supabase Postgres defines those roles:
 * - auth.uid() reads request.jwt.claim.sub
 *   (supabase/postgres migrations/db/init-scripts/00000000000001-auth-schema.sql)
 * - service_role is created NOINHERIT BYPASSRLS
 *   (supabase/postgres migrations/db/init-scripts/00000000000000-initial-schema.sql)
 * PostgREST's switch into the JWT role is represented by SET LOCAL ROLE around
 * the SQL for that HTTP call. @supabase/supabase-js still builds the HTTP calls.
 */

export const TEST_ANON_KEY_PLACEHOLDER = "test-anon-key-placeholder";
export const TEST_SERVICE_ROLE_PLACEHOLDER = "test-service-role-placeholder";

type Tx = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  exec: (sql: string) => Promise<unknown>;
};

type Actor =
  | { kind: "service"; token: string }
  | { kind: "user"; token: string; userId: string }
  | { kind: "anon"; token: string };

type RaceGate = {
  expectedWriters: number;
  writers: Set<string>;
  waiters: Array<() => void>;
};

const RESERVED_PARAMS = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Rejected SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function parseUserToken(token: string): { userId: string } | null {
  const match = /^user:([0-9a-fA-F-]{36})(?::[A-Za-z0-9_-]+)?$/.exec(token);
  if (!match) return null;
  return { userId: match[1] };
}

function actorFromHeaders(headers: IncomingMessage["headers"]): Actor {
  const header = headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (token === TEST_SERVICE_ROLE_PLACEHOLDER) {
    return { kind: "service", token };
  }
  const user = parseUserToken(token);
  if (user) return { kind: "user", token, userId: user.userId };
  return { kind: "anon", token };
}

function splitSelectList(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of input) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

type Embed = { alias: string; columns: string[]; inner: boolean };

function parseSelect(select: string): { columns: string[]; embeds: Embed[] } {
  if (!select || select === "*") return { columns: ["*"], embeds: [] };
  const columns: string[] = [];
  const embeds: Embed[] = [];
  for (const part of splitSelectList(select)) {
    const embed = /^([A-Za-z_][A-Za-z0-9_]*)(?:!inner)?\((.*)\)$/.exec(part);
    if (embed) {
      embeds.push({
        alias: embed[1],
        columns: splitSelectList(embed[2]),
        inner: part.includes("!inner"),
      });
    } else {
      columns.push(part);
    }
  }
  return { columns, embeds };
}

/**
 * effects.media_file_id references media_files(id)
 * (supabase/migrations/001_initial_schema.sql).
 */
function embedForeignKey(table: string, alias: string): { column: string } | null {
  if (table === "effects" && alias === "media_files") return { column: "media_file_id" };
  return null;
}

function parseFilter(expression: string): { sql: string; values: unknown[] } {
  if (expression.startsWith("in.(") && expression.endsWith(")")) {
    const inner = expression.slice(4, -1);
    const values =
      inner.length === 0 ? [] : inner.split(",").map((value) => value.replace(/^"|"$/g, ""));
    return { sql: `IN (${values.map(() => "?").join(", ")})`, values };
  }
  const comparison = /^(eq|neq|gt|gte|lt|lte)\.(.*)$/.exec(expression);
  if (comparison) {
    const operator = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" }[comparison[1]];
    return { sql: `${operator} ?`, values: [comparison[2]] };
  }
  if (expression === "is.null") return { sql: "IS NULL", values: [] };
  if (expression === "is.true") return { sql: "IS TRUE", values: [] };
  if (expression === "is.false") return { sql: "IS FALSE", values: [] };
  throw new Error(`Unsupported filter: ${expression}`);
}

function filtersFromUrl(url: URL): { sql: string; values: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (RESERVED_PARAMS.has(key) || key.endsWith(".order") || key.endsWith(".limit")) continue;
    const filter = parseFilter(value);
    let sql = filter.sql;
    for (const filterValue of filter.values) {
      params.push(filterValue);
      sql = sql.replace("?", `$${params.length}`);
    }
    clauses.push(`${quoteIdent(key)} ${sql}`);
  }
  return { sql: clauses.length ? clauses.join(" AND ") : "TRUE", values: params };
}

function orderBy(url: URL): string {
  const order = url.searchParams.get("order");
  if (!order) return "";
  const parts = order.split(",").map((item) => {
    const [column, direction] = item.split(".");
    const dir = direction === "desc" ? "DESC" : "ASC";
    return `${quoteIdent(column)} ${dir}`;
  });
  return ` ORDER BY ${parts.join(", ")}`;
}

function sqlParam(value: unknown): unknown {
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function sqlPlaceholder(value: unknown, index: number): string {
  if (value !== null && typeof value === "object") return `$${index + 1}::jsonb`;
  return `$${index + 1}`;
}

function jsonRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const embeds = new Map<string, Record<string, unknown>>();
  for (const [key, value] of Object.entries(row)) {
    const splitAt = key.indexOf("__");
    if (splitAt !== -1) {
      const alias = key.slice(0, splitAt);
      const field = key.slice(splitAt + 2);
      const nested = embeds.get(alias) ?? {};
      nested[field] = value instanceof Date ? value.toISOString() : value;
      embeds.set(alias, nested);
    } else {
      out[key] = value instanceof Date ? value.toISOString() : value;
    }
  }
  for (const [alias, nested] of embeds) {
    const present = Object.values(nested).some((value) => value !== null && value !== undefined);
    out[alias] = present ? nested : null;
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra?: Record<string, string>
) {
  const payload = body === undefined || body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    ...extra,
  });
  res.end(payload);
}

function postgrestError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details = ""
) {
  sendJson(res, status, { code, message, details, hint: null });
}

export class ExportLimitPlatform {
  private db!: PGlite;
  private server!: ReturnType<typeof createServer>;
  private race: RaceGate | null = null;
  readonly blobs = new Map<string, Buffer>();

  url = "";

  async start(): Promise<void> {
    this.db = new PGlite();
    await this.bootstrap();
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) postgrestError(res, 500, "XX000", message);
        else res.end();
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Platform failed to listen");
    this.url = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve()))
    );
    await this.db.close();
  }

  /**
   * Hold each signed-in export_jobs insert until this many distinct access
   * tokens have reached that insert. Every cap read those callers already
   * finished, including a second look-up, still sees the rows from before any
   * of those inserts commit. The inserts then run one after another, so a
   * single statement that inserts only when the cap allows sees the earlier
   * commit.
   */
  armOverlappingCapChecks(expectedWriters: number): void {
    this.race = { expectedWriters, writers: new Set(), waiters: [] };
  }

  disarmOverlappingCapChecks(): void {
    const waiters = this.race?.waiters ?? [];
    this.race = null;
    for (const wake of waiters) wake();
  }

  overlappedExportWriters(): number {
    return this.race?.writers.size ?? 0;
  }

  async clearExportJobs(): Promise<void> {
    await this.db.query("DELETE FROM export_jobs");
  }

  async activeExportCount(userId?: string): Promise<number> {
    const params: unknown[] = [];
    let sql = `SELECT count(*)::int AS count FROM export_jobs WHERE status IN ('pending', 'processing')`;
    if (userId) {
      params.push(userId);
      sql += ` AND user_id = $1`;
    }
    const result = await this.db.query<{ count: number }>(sql, params);
    return Number(result.rows[0]?.count ?? 0);
  }

  async seedClipOwner(userId: string, projectId: string, mediaId: string): Promise<void> {
    await this.db.query(`INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [
      userId,
    ]);
    await this.db.query(`INSERT INTO projects (id, user_id, name) VALUES ($1, $2, $3)`, [
      projectId,
      userId,
      "Export limit fixture",
    ]);
    const storagePath = `${userId}/${mediaId}.mp4`;
    await this.db.query(
      `INSERT INTO media_files (id, user_id, file_hash, filename, file_size, mime_type, storage_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [mediaId, userId, `hash-${mediaId}`, "clip.mp4", 128, "video/mp4", storagePath]
    );
    await this.db.query(
      `INSERT INTO effects (project_id, kind, track, start_at_position, duration, start, "end", media_file_id)
       VALUES ($1, 'video', 0, 0, 1000, 0, 1000, $2)`,
      [projectId, mediaId]
    );
    this.blobs.set(`media-files/${storagePath}`, Buffer.from("fixture-media"));
  }

  private async bootstrap(): Promise<void> {
    await this.db.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
      LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY
      );
      CREATE ROLE authenticated NOLOGIN NOINHERIT;
      CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;

      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE IF NOT EXISTS storage.buckets (
        id text PRIMARY KEY,
        name text,
        public boolean,
        file_size_limit bigint,
        allowed_mime_types text[]
      );
      CREATE TABLE IF NOT EXISTS storage.objects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        bucket_id text,
        name text
      );
      CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
      LANGUAGE sql IMMUTABLE AS $$
        SELECT string_to_array(name, '/');
      $$;
    `);

    const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
    const files = readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql"))
      .sort();
    for (const file of files) {
      const sql = readFileSync(path.join(migrationsDir, file), "utf8");
      await this.db.exec(sql);
    }

    await this.db.exec(`
      GRANT USAGE ON SCHEMA public, auth TO authenticated, service_role;
      GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, service_role;
      GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
      GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;
    `);
  }

  private async withActor<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      if (actor.kind === "user") {
        await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [actor.userId]);
        await tx.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true)`);
        await tx.exec("SET LOCAL ROLE authenticated");
      } else if (actor.kind === "service") {
        await tx.exec("SET LOCAL ROLE service_role");
      } else {
        await tx.exec("SET LOCAL ROLE authenticated");
      }
      return fn(tx as Tx);
    });
  }

  private async waitForOverlappingWrites(
    token: string,
    remotePort: number | undefined
  ): Promise<void> {
    const race = this.race;
    if (!race) return;
    race.writers.add(`${token}@${remotePort ?? 0}`);
    if (race.writers.size >= race.expectedWriters) {
      const waiters = race.waiters.splice(0);
      for (const wake of waiters) wake();
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 20000);
      race.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.url);
    const actor = actorFromHeaders(req.headers);

    if (url.pathname === "/auth/v1/user" && req.method === "GET") {
      if (actor.kind !== "user") {
        sendJson(res, 401, { message: "invalid token" });
        return;
      }
      sendJson(res, 200, {
        id: actor.userId,
        aud: "authenticated",
        role: "authenticated",
        email: `${actor.userId}@example.test`,
      });
      return;
    }

    if (url.pathname.startsWith("/storage/v1/object/")) {
      const objectPath = decodeURIComponent(url.pathname.slice("/storage/v1/object/".length));
      if (req.method === "GET") {
        const blob = this.blobs.get(objectPath);
        if (!blob) {
          sendJson(res, 404, { message: "Object not found", statusCode: "404" });
          return;
        }
        res.writeHead(200, { "content-type": "video/mp4" });
        res.end(blob);
        return;
      }
      if (req.method === "POST" || req.method === "PUT") {
        await readBody(req);
        sendJson(res, 200, { Id: "fixture", Key: objectPath });
        return;
      }
    }

    if (url.pathname.startsWith("/rest/v1/rpc/")) {
      if (actor.kind !== "anon") {
        await this.waitForOverlappingWrites(actor.token, req.socket.remotePort);
      }
      await this.handleRpc(req, res, url, actor);
      return;
    }

    if (url.pathname.startsWith("/rest/v1/")) {
      await this.handleRest(req, res, url, actor);
      return;
    }

    sendJson(res, 404, { message: `No platform route for ${url.pathname}` });
  }

  private async handleRpc(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    actor: Actor
  ): Promise<void> {
    const fn = url.pathname.slice("/rest/v1/rpc/".length);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fn)) {
      postgrestError(res, 404, "PGRST202", "Unknown function");
      return;
    }
    const raw = await readBody(req);
    const args = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const keys = Object.keys(args);
    const params = keys.map((key) => args[key]);
    const call = keys.map((key, index) => `${quoteIdent(key)} := $${index + 1}`).join(", ");
    try {
      const result = await this.withActor(actor, (tx) =>
        tx.query(`SELECT * FROM ${quoteIdent(fn)}(${call})`, params)
      );
      const rows = result.rows.map((row) => jsonRow(row));
      const wantsObject = (req.headers.accept ?? "").includes("application/vnd.pgrst.object+json");
      if (wantsObject) {
        sendJson(res, 200, rows[0] ?? null);
        return;
      }
      sendJson(res, 200, rows);
    } catch (error) {
      this.sendPgError(res, error);
    }
  }

  private async handleRest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    actor: Actor
  ): Promise<void> {
    const table = url.pathname.slice("/rest/v1/".length);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) {
      postgrestError(res, 404, "PGRST205", "Unknown table");
      return;
    }
    const method = req.method ?? "GET";
    const wantsObject = (req.headers.accept ?? "").includes("application/vnd.pgrst.object+json");
    const prefer = String(req.headers.prefer ?? "");
    const wantsCount = prefer.includes("count=exact");

    try {
      if (method === "GET" || method === "HEAD") {
        const rows = await this.withActor(actor, (tx) => this.select(tx, table, url, wantsCount));
        if (wantsCount && method === "HEAD") {
          res.writeHead(200, {
            "content-range": `*/${rows.length}`,
            "content-type": "application/json",
          });
          res.end();
          return;
        }
        const payload = rows.map((row) => jsonRow(row));
        if (wantsObject) {
          if (payload.length === 1) {
            sendJson(
              res,
              200,
              payload[0],
              wantsCount ? { "content-range": `*/${payload.length}` } : undefined
            );
            return;
          }
          postgrestError(
            res,
            406,
            "PGRST116",
            "JSON object requested, multiple (or no) rows returned",
            `Results contain ${payload.length} rows`
          );
          return;
        }
        sendJson(
          res,
          200,
          payload,
          wantsCount ? { "content-range": `*/${payload.length}` } : undefined
        );
        return;
      }

      if (method === "POST") {
        if (table === "export_jobs" && actor.kind !== "anon") {
          await this.waitForOverlappingWrites(actor.token, req.socket.remotePort);
        }
        const raw = await readBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const inserted = await this.withActor(actor, (tx) => this.insert(tx, table, body, url));
        const payload = inserted.map((row) => jsonRow(row));
        if (wantsObject) {
          sendJson(res, 201, payload[0] ?? null);
          return;
        }
        sendJson(res, 201, payload);
        return;
      }

      if (method === "PATCH") {
        const raw = await readBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const updated = await this.withActor(actor, (tx) => this.update(tx, table, body, url));
        const payload = updated.map((row) => jsonRow(row));
        if (!prefer.includes("return=representation")) {
          res.writeHead(204);
          res.end();
          return;
        }
        if (wantsObject) {
          if (payload.length === 1) {
            sendJson(res, 200, payload[0]);
            return;
          }
          postgrestError(
            res,
            406,
            "PGRST116",
            "JSON object requested, multiple (or no) rows returned",
            `Results contain ${payload.length} rows`
          );
          return;
        }
        sendJson(res, 200, payload);
        return;
      }

      postgrestError(res, 405, "PGRST117", `Unsupported method ${method}`);
    } catch (error) {
      this.sendPgError(res, error);
    }
  }

  private sendPgError(res: ServerResponse, error: unknown): void {
    const code =
      typeof error === "object" && error && "code" in error
        ? String((error as { code: string }).code)
        : "XX000";
    const message = error instanceof Error ? error.message : String(error);
    const status = code === "23505" ? 409 : code === "42501" ? 401 : 400;
    postgrestError(res, status, code, message);
  }

  private async select(
    tx: Tx,
    table: string,
    url: URL,
    countOnly: boolean
  ): Promise<Record<string, unknown>[]> {
    const where = filtersFromUrl(url);
    if (countOnly) {
      const result = await tx.query(
        `SELECT 1 FROM ${quoteIdent(table)} WHERE ${where.sql}`,
        where.values
      );
      return result.rows;
    }
    const select = parseSelect(url.searchParams.get("select") ?? "*");
    const embed = select.embeds[0];
    let sql: string;
    if (!embed) {
      const cols = select.columns[0] === "*" ? "*" : select.columns.map(quoteIdent).join(", ");
      sql = `SELECT ${cols} FROM ${quoteIdent(table)} WHERE ${where.sql}${orderBy(url)}`;
    } else {
      const fk = embedForeignKey(table, embed.alias);
      if (!fk) throw new Error(`No foreign key mapping for ${table}.${embed.alias}`);
      const parentCols = select.columns.map((column) => `parent.${quoteIdent(column)}`).join(", ");
      const childCols = embed.columns
        .map(
          (column) => `child.${quoteIdent(column)} AS ${quoteIdent(`${embed.alias}__${column}`)}`
        )
        .join(", ");
      const join = embed.inner ? "INNER JOIN" : "LEFT JOIN";
      const parentWhere = where.sql.replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, 'parent."$1"');
      const parentOrder = orderBy(url).replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, 'parent."$1"');
      sql = `SELECT ${parentCols}, ${childCols} FROM ${quoteIdent(table)} parent ${join} ${quoteIdent(embed.alias)} child ON child.id = parent.${quoteIdent(fk.column)} WHERE ${parentWhere}${parentOrder}`;
    }
    const result = await tx.query(sql, where.values);
    return result.rows;
  }

  private async insert(
    tx: Tx,
    table: string,
    body: Record<string, unknown>,
    url: URL
  ): Promise<Record<string, unknown>[]> {
    const keys = Object.keys(body);
    const columns = keys.map(quoteIdent).join(", ");
    const params = keys.map((key) => sqlParam(body[key]));
    const placeholders = keys.map((key, index) => sqlPlaceholder(body[key], index)).join(", ");
    const returning = url.searchParams.get("select");
    const returningSql =
      !returning || returning === "*" ? "*" : splitSelectList(returning).map(quoteIdent).join(", ");
    const result = await tx.query(
      `INSERT INTO ${quoteIdent(table)} (${columns}) VALUES (${placeholders}) RETURNING ${returningSql}`,
      params
    );
    return result.rows;
  }

  private async update(
    tx: Tx,
    table: string,
    body: Record<string, unknown>,
    url: URL
  ): Promise<Record<string, unknown>[]> {
    const where = filtersFromUrl(url);
    const keys = Object.keys(body);
    const params = [...keys.map((key) => sqlParam(body[key])), ...where.values];
    const assignments = keys
      .map((key, index) => `${quoteIdent(key)} = ${sqlPlaceholder(body[key], index)}`)
      .join(", ");
    const shiftedWhere = where.sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + keys.length}`);
    const returning = url.searchParams.get("select");
    const returningSql =
      !returning || returning === "*" ? "*" : splitSelectList(returning).map(quoteIdent).join(", ");
    const result = await tx.query(
      `UPDATE ${quoteIdent(table)} SET ${assignments} WHERE ${shiftedWhere} RETURNING ${returningSql}`,
      params
    );
    return result.rows;
  }
}
