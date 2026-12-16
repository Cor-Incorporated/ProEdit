import http from "http";
import { promises as fs } from "fs";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stand-in for the hosted Supabase API the export worker calls.
 *
 * The worker uses @supabase/supabase-js 2.75.0. createClient sends the
 * service role key as the Authorization bearer (supabase-js fetch.js) and
 * storage-js download() GETs /storage/v1/object/<bucket>/<path> with that
 * header and no client-side ownership check (storage-js StorageFileApi.download).
 * The storage API then set_config('role', jwt.role) and, for a private bucket,
 * loads the object as that role (storage getObject.ts). service_role is created
 * BYPASSRLS (supabase docker 00-initial-schema.sql), so the private-bucket
 * SELECT policy is not applied. Authenticated requests are. Those policies in
 * this repo allow a user to insert any storage_path on their own media row and
 * only allow object reads whose first folder equals auth.uid().
 */

const SERVICE_ROLE_KEY = "test-service-role-key";
const ANON_KEY = "test-anon-key";

const ATTACKER_ID = "11111111-1111-4111-8111-111111111111";
const VICTIM_ID = "22222222-2222-4222-8222-222222222222";
const ATTACKER_PROJECT = "33333333-3333-4333-8333-333333333333";

const VICTIM_OBJECT_PATH = `${VICTIM_ID}/library/private-source.mp4`;
const ATTACKER_OBJECT_PATH = `${ATTACKER_ID}/${ATTACKER_PROJECT}/own-source.mp4`;
const VICTIM_BYTES = Buffer.from("victim-private-media-payload-v1");
const ATTACKER_BYTES = Buffer.from("attacker-own-media-payload-v1");

type Role = { kind: "service" } | { kind: "user"; userId: string } | { kind: "anon" };

type Row = Record<string, unknown>;

interface World {
  tables: Record<string, Row[]>;
  objects: Map<string, Buffer>;
  /** Object bodies actually returned to a client. */
  delivered: Buffer[];
  /** Bodies stored by a successful upload. */
  uploaded: Buffer[];
  /** After the effects query is answered, point this media row at the victim object. */
  retargetMediaId: string | null;
}

let world: World;
let server: http.Server;
let baseUrl: string;
let processExportJob: (jobId: string) => Promise<void>;

function resetWorld(): void {
  world = {
    tables: {
      projects: [],
      media_files: [],
      effects: [],
      export_jobs: [],
    },
    objects: new Map([
      [`media-files/${VICTIM_OBJECT_PATH}`, Buffer.from(VICTIM_BYTES)],
      [`media-files/${ATTACKER_OBJECT_PATH}`, Buffer.from(ATTACKER_BYTES)],
    ]),
    delivered: [],
    uploaded: [],
    retargetMediaId: null,
  };
}

function roleFrom(authorization: string | undefined): Role {
  const bearer = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  if (bearer === SERVICE_ROLE_KEY) {
    return { kind: "service" };
  }
  if (bearer.startsWith("authenticated:")) {
    return { kind: "user", userId: bearer.slice("authenticated:".length) };
  }
  return { kind: "anon" };
}

function userIdOf(role: Role): string | null {
  return role.kind === "user" ? role.userId : null;
}

function projectOwnedBy(projectId: unknown, userId: string): boolean {
  return world.tables.projects.some(
    (project) => project.id === projectId && project.user_id === userId
  );
}

function rowVisible(table: string, row: Row, role: Role): boolean {
  if (role.kind === "service") {
    return true;
  }
  if (role.kind !== "user") {
    return false;
  }
  if (table === "projects" || table === "media_files") {
    return row.user_id === role.userId;
  }
  if (table === "effects" || table === "export_jobs") {
    return projectOwnedBy(row.project_id, role.userId);
  }
  return false;
}

function firstFolder(objectPath: string): string {
  return objectPath.split("/").filter((part) => part.length > 0)[0] ?? "";
}

function canReadObject(bucket: string, objectPath: string, role: Role): boolean {
  if (role.kind === "service") {
    return true;
  }
  if (role.kind !== "user") {
    return false;
  }
  if (bucket !== "media-files" && bucket !== "exports" && bucket !== "media-proxies") {
    return false;
  }
  return firstFolder(objectPath) === role.userId;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseSelect(select: string | null): {
  columns: string[];
  embed?: { name: string; columns: string[] };
} {
  if (!select) {
    return { columns: [] };
  }
  const embed = select.match(/([A-Za-z0-9_]+)!inner\(([^)]*)\)/);
  const columns = select
    .replace(/[A-Za-z0-9_]+!inner\([^)]*\)/g, "")
    .split(",")
    .map((column) => column.trim())
    .filter((column) => column.length > 0 && column !== "*");
  return {
    columns,
    embed: embed
      ? {
          name: embed[1],
          columns: embed[2]
            .split(",")
            .map((column) => column.trim())
            .filter(Boolean),
        }
      : undefined,
  };
}

function applyEqFilters(rows: Row[], params: URLSearchParams): Row[] {
  let filtered = rows;
  for (const [key, value] of params.entries()) {
    if (
      key === "select" ||
      key === "order" ||
      key === "limit" ||
      key === "offset" ||
      key === "columns"
    ) {
      continue;
    }
    const match = /^eq\.(.*)$/.exec(value);
    if (!match) {
      continue;
    }
    const expected = match[1];
    filtered = filtered.filter((row) => String(row[key] ?? "") === expected);
  }
  return filtered;
}

function applyOrder(rows: Row[], params: URLSearchParams): Row[] {
  const order = params.get("order");
  if (!order) {
    return rows;
  }
  const parts = order.split(",").map((part) => {
    const [column, direction] = part.split(".");
    return { column, direction };
  });
  return [...rows].sort((left, right) => {
    for (const part of parts) {
      const a = left[part.column];
      const b = right[part.column];
      if (a === b) {
        continue;
      }
      const delta = Number(a) - Number(b);
      return part.direction === "desc" ? -delta : delta;
    }
    return 0;
  });
}

function projectRow(row: Row, columns: string[]): Row {
  if (columns.length === 0) {
    return { ...row };
  }
  const projected: Row = {};
  for (const column of columns) {
    if (column in row) {
      projected[column] = row[column];
    }
  }
  return projected;
}

function embedMedia(row: Row, columns: string[], role: Role): Row | null {
  const media = world.tables.media_files.find((candidate) => candidate.id === row.media_file_id);
  if (!media || !rowVisible("media_files", media, role)) {
    return null;
  }
  return {
    ...projectRow(row, []),
    media_files: projectRow(media, columns),
  };
}

function json(res: http.ServerResponse, status: number, body: unknown, asObject: boolean): void {
  if (asObject) {
    if (Array.isArray(body) && body.length === 1) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body[0]));
      return;
    }
    if (Array.isArray(body) && body.length === 0) {
      res.writeHead(406, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          code: "PGRST116",
          message: "JSON object requested, multiple (or no) rows returned",
        })
      );
      return;
    }
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handleRest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  role: Role
): Promise<void> {
  const table = url.pathname.replace(/^\/rest\/v1\//, "").split("/")[0];
  const rows = world.tables[table];
  if (!rows) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: `Unknown table ${table}` }));
    return;
  }

  const asObject = (req.headers.accept ?? "").includes("application/vnd.pgrst.object+json");
  const prefer = req.headers.prefer ?? "";
  const wantsRepresentation = prefer.includes("return=representation") || asObject;

  if (req.method === "GET" || req.method === "HEAD") {
    let visible = rows.filter((row) => rowVisible(table, row, role));
    visible = applyEqFilters(visible, url.searchParams);
    visible = applyOrder(visible, url.searchParams);
    const parsed = parseSelect(url.searchParams.get("select"));
    let projected: Row[] = visible.map((row) => projectRow(row, parsed.columns));
    if (parsed.embed?.name === "media_files") {
      projected = [];
      for (const row of visible) {
        const embedded = embedMedia(row, parsed.embed.columns, role);
        if (!embedded) {
          continue;
        }
        const parent = projectRow(row, parsed.columns);
        projected.push({ ...parent, media_files: embedded.media_files });
      }
    }
    if (table === "effects" && world.retargetMediaId) {
      const media = world.tables.media_files.find((row) => row.id === world.retargetMediaId);
      if (media) {
        media.storage_path = VICTIM_OBJECT_PATH;
      }
    }
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }
    json(res, 200, projected, asObject);
    return;
  }

  const raw = await readBody(req);
  const payload = raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as Row | Row[]) : {};

  if (req.method === "POST") {
    const incoming = Array.isArray(payload) ? payload : [payload];
    const inserted: Row[] = [];
    for (const row of incoming) {
      const stored: Row = { id: crypto.randomUUID(), ...row };
      if (!rowVisible(table, stored, role)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "new row violates row-level security" }));
        return;
      }
      if (table === "effects" && stored.media_file_id) {
        const media = world.tables.media_files.find(
          (candidate) => candidate.id === stored.media_file_id
        );
        if (!media) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "media_file_id is not present" }));
          return;
        }
      }
      rows.push(stored);
      inserted.push(stored);
    }
    if (!wantsRepresentation) {
      res.writeHead(201);
      res.end();
      return;
    }
    json(res, 201, inserted, asObject);
    return;
  }

  if (req.method === "PATCH") {
    const updates = payload as Row;
    let visible = rows.filter((row) => rowVisible(table, row, role));
    visible = applyEqFilters(visible, url.searchParams);
    for (const row of visible) {
      Object.assign(row, updates);
    }
    if (!wantsRepresentation) {
      res.writeHead(204);
      res.end();
      return;
    }
    const parsed = parseSelect(url.searchParams.get("select"));
    json(
      res,
      200,
      visible.map((row) => projectRow(row, parsed.columns)),
      asObject
    );
    return;
  }

  res.writeHead(405);
  res.end();
}

async function handleStorage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  role: Role
): Promise<void> {
  const objectPrefix = "/storage/v1/object/";
  if (!url.pathname.startsWith(objectPrefix) || req.method === undefined) {
    res.writeHead(404);
    res.end();
    return;
  }
  const remainder = decodeURIComponent(url.pathname.slice(objectPrefix.length));
  const slash = remainder.indexOf("/");
  const bucket = slash === -1 ? remainder : remainder.slice(0, slash);
  const objectPath = slash === -1 ? "" : remainder.slice(slash + 1);
  const key = `${bucket}/${objectPath}`;

  if (req.method === "GET") {
    if (!canReadObject(bucket, objectPath, role)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Object not found", statusCode: "404" }));
      return;
    }
    const body = world.objects.get(key);
    if (!body) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Object not found", statusCode: "404" }));
      return;
    }
    world.delivered.push(Buffer.from(body));
    res.writeHead(200, { "content-type": "video/mp4", "content-length": body.length });
    res.end(body);
    return;
  }

  if (req.method === "POST" || req.method === "PUT") {
    const body = await readBody(req);
    if (!canReadObject(bucket, objectPath, role) && role.kind !== "service") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized", statusCode: "403" }));
      return;
    }
    if (role.kind !== "service" && firstFolder(objectPath) !== userIdOf(role)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized", statusCode: "403" }));
      return;
    }
    world.objects.set(key, body);
    world.uploaded.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ Id: crypto.randomUUID(), Key: key }));
    return;
  }

  res.writeHead(405);
  res.end();
}

function userClient(userId: string): SupabaseClient {
  return createClient(baseUrl, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer authenticated:${userId}` } },
  });
}

async function seedProject(): Promise<void> {
  world.tables.projects.push({
    id: ATTACKER_PROJECT,
    user_id: ATTACKER_ID,
    name: "Attacker project",
  });
  world.tables.media_files.push({
    id: "44444444-4444-4444-8444-444444444444",
    user_id: VICTIM_ID,
    file_hash: "victim-hash",
    filename: "private-source.mp4",
    file_size: VICTIM_BYTES.length,
    mime_type: "video/mp4",
    storage_path: VICTIM_OBJECT_PATH,
    metadata: {},
  });
}

async function insertAttackerMedia(storagePath: string, id = crypto.randomUUID()): Promise<string> {
  const supabase = userClient(ATTACKER_ID);
  const { data, error } = await supabase
    .from("media_files")
    .insert({
      id,
      user_id: ATTACKER_ID,
      file_hash: `hash-${id}`,
      filename: "clip.mp4",
      file_size: 32,
      mime_type: "video/mp4",
      storage_path: storagePath,
      metadata: {},
    })
    .select()
    .single();
  if (error || !data) {
    throw new Error(error?.message ?? "media insert failed");
  }
  return data.id as string;
}

async function insertVideoEffect(mediaFileId: string): Promise<void> {
  const supabase = userClient(ATTACKER_ID);
  const { error } = await supabase.from("effects").insert({
    project_id: ATTACKER_PROJECT,
    kind: "video",
    track: 0,
    start_at_position: 0,
    duration: 1000,
    start: 0,
    end: 1000,
    media_file_id: mediaFileId,
    properties: {},
  });
  if (error) {
    throw new Error(error.message);
  }
}

async function insertExportJob(): Promise<string> {
  const supabase = userClient(ATTACKER_ID);
  const { data, error } = await supabase
    .from("export_jobs")
    .insert({
      project_id: ATTACKER_PROJECT,
      user_id: ATTACKER_ID,
      status: "pending",
      settings: { quality: "720p" },
      progress: 0,
    })
    .select()
    .single();
  if (error || !data) {
    throw new Error(error?.message ?? "export job insert failed");
  }
  return data.id as string;
}

function containsBytes(haystack: Buffer, needle: Buffer): boolean {
  return haystack.includes(needle);
}

function victimBytesLeftTheBucket(): boolean {
  return (
    world.delivered.some((body) => containsBytes(body, VICTIM_BYTES)) ||
    world.uploaded.some((body) => containsBytes(body, VICTIM_BYTES))
  );
}

describe("server export media ownership", () => {
  const diskWrites: Buffer[] = [];

  beforeAll(async () => {
    resetWorld();
    server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", baseUrl);
        const role = roleFrom(req.headers.authorization);
        if (url.pathname.startsWith("/rest/v1/")) {
          await handleRest(req, res, url, role);
          return;
        }
        if (url.pathname.startsWith("/storage/v1/")) {
          await handleStorage(req, res, url, role);
          return;
        }
        res.writeHead(404);
        res.end();
      } catch (error) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: error instanceof Error ? error.message : String(error) })
        );
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("test server failed to bind");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    process.env.NEXT_PUBLIC_SUPABASE_URL = baseUrl;
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;
    process.env.EXPORT_FFMPEG_TIMEOUT_SECONDS = "1";
    const exported = await import("@/lib/export/server");
    processExportJob = exported.processExportJob;

    const originalWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
      if (Buffer.isBuffer(data)) {
        diskWrites.push(Buffer.from(data));
      } else if (typeof data === "string") {
        diskWrites.push(Buffer.from(data));
      } else if (data instanceof Uint8Array) {
        diskWrites.push(Buffer.from(data));
      }
      return originalWriteFile(file, data as never, options as never);
    });
  });

  beforeEach(() => {
    resetWorld();
    diskWrites.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("downloads the job owner media when the storage path is theirs", async () => {
    await seedProject();
    const mediaId = await insertAttackerMedia(ATTACKER_OBJECT_PATH);
    await insertVideoEffect(mediaId);
    const jobId = await insertExportJob();

    await processExportJob(jobId);

    expect(world.delivered.some((body) => containsBytes(body, ATTACKER_BYTES))).toBe(true);
    expect(victimBytesLeftTheBucket()).toBe(false);
  });

  it("does not give the attacker another user media when their row stores that path", async () => {
    await seedProject();
    const mediaId = await insertAttackerMedia(VICTIM_OBJECT_PATH);
    await insertVideoEffect(mediaId);
    const jobId = await insertExportJob();

    await processExportJob(jobId);

    expect(victimBytesLeftTheBucket()).toBe(false);
    expect(diskWrites.some((body) => containsBytes(body, VICTIM_BYTES))).toBe(false);
  });

  it("does not give the attacker another user media referenced by media_file_id", async () => {
    await seedProject();
    const victimMediaId = world.tables.media_files[0].id as string;
    await insertVideoEffect(victimMediaId);
    const jobId = await insertExportJob();

    await processExportJob(jobId);

    expect(victimBytesLeftTheBucket()).toBe(false);
    expect(diskWrites.some((body) => containsBytes(body, VICTIM_BYTES))).toBe(false);
  });

  it("does not download a storage path that replaces the loaded path before the object is read", async () => {
    await seedProject();
    const mediaId = await insertAttackerMedia(ATTACKER_OBJECT_PATH);
    world.retargetMediaId = mediaId;
    await insertVideoEffect(mediaId);
    const jobId = await insertExportJob();

    await processExportJob(jobId);

    expect(victimBytesLeftTheBucket()).toBe(false);
    expect(diskWrites.some((body) => containsBytes(body, VICTIM_BYTES))).toBe(false);
  });
});
