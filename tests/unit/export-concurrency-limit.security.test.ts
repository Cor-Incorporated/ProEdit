// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ExportLimitPlatform,
  TEST_ANON_KEY_PLACEHOLDER,
  TEST_SERVICE_ROLE_PLACEHOLDER,
} from "./support/export-limit-platform";
import { MAX_CONCURRENT_EXPORTS, MAX_CONCURRENT_EXPORTS_PER_USER } from "@/lib/export/queue";

/**
 * Security properties for POST /api/render:
 * - Active exports across every account stay within the configured global cap,
 *   including when each request is served by a different process.
 * - Active exports for one account stay within the per-user cap when the
 *   requests overlap and each observe the count from before any of them inserts.
 *
 * GET /api/render/[jobId] only reads a job and is not part of this limit.
 * lib/media/proxy.ts starts its own FFmpeg transcode and does not consult
 * export_jobs, so it is not this bug.
 */

const workspace = process.cwd();
const vitestBin = path.join(workspace, "node_modules", "vitest", "vitest.mjs");

function sessionCookies(baseUrl: string, accessToken: string, userId: string) {
  const projectRef = new URL(baseUrl).hostname.split(".")[0];
  const storageKey = `sb-${projectRef}-auth-token`;
  const session = {
    access_token: accessToken,
    refresh_token: "test-refresh-placeholder",
    expires_in: 60 * 60,
    expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
    token_type: "bearer",
    user: {
      id: userId,
      aud: "authenticated",
      role: "authenticated",
    },
  };
  const value = `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
  return [{ name: storageKey, value }];
}

function exportTempDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("proedit-export-"));
}

function removeExportTempDirs(): void {
  for (const name of exportTempDirs()) {
    rmSync(path.join(tmpdir(), name), { recursive: true, force: true });
  }
}

type IsolateResult = { status: number; body: string; ffmpegStarts: number };

function runIsolate(env: {
  baseUrl: string;
  userId: string;
  projectId: string;
  participant: string;
}): Promise<IsolateResult> {
  const scratch = mkdtempSync(path.join(tmpdir(), "proedit-isolate-"));
  const resultFile = path.join(scratch, "result.json");
  const signalFile = path.join(scratch, "ffmpeg.log");
  const accessToken = `user:${env.userId}:${env.participant}`;
  const childEnv = {
    ...process.env,
    EXPORT_LIMIT_ISOLATE: "1",
    NEXT_PUBLIC_SUPABASE_URL: env.baseUrl,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: TEST_ANON_KEY_PLACEHOLDER,
    SUPABASE_SERVICE_ROLE_KEY: TEST_SERVICE_ROLE_PLACEHOLDER,
    TEST_PROJECT_ID: env.projectId,
    TEST_COOKIES: JSON.stringify(sessionCookies(env.baseUrl, accessToken, env.userId)),
    ISOLATE_RESULT_FILE: resultFile,
    FFMPEG_SIGNAL_FILE: signalFile,
  };

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [vitestBin, "run", "tests/unit/render-export-isolate.test.ts"],
      {
        cwd: workspace,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Isolate timed out\n${stderr.slice(-4000)}`));
    }, 90000);
    child.on("exit", () => {
      clearTimeout(timer);
      if (!existsSync(resultFile)) {
        reject(new Error(`Isolate produced no result\n${stderr.slice(-4000)}`));
        return;
      }
      const parsed = JSON.parse(readFileSync(resultFile, "utf8")) as {
        status: number;
        body: string;
      };
      const ffmpegStarts = existsSync(signalFile)
        ? readFileSync(signalFile, "utf8")
            .split("\n")
            .filter((line) => line.trim()).length
        : 0;
      rmSync(scratch, { recursive: true, force: true });
      resolve({ ...parsed, ffmpegStarts });
    });
  });
}

async function seedOwner(platform: ExportLimitPlatform, userId: string, projectId: string) {
  await platform.seedClipOwner(userId, projectId, randomUUID());
}

describe("render export concurrency limits", () => {
  let platform: ExportLimitPlatform;

  beforeAll(async () => {
    platform = new ExportLimitPlatform();
    await platform.start();
  }, 60000);

  afterAll(async () => {
    removeExportTempDirs();
    await platform.stop();
  });

  beforeEach(async () => {
    removeExportTempDirs();
    platform.disarmOverlappingCapChecks();
    await platform.clearExportJobs();
  });

  it("keeps active exports within the global cap across processes and accounts", async () => {
    const attempts = MAX_CONCURRENT_EXPORTS + 1;
    const results: IsolateResult[] = [];
    for (let index = 0; index < attempts; index += 1) {
      const userId = randomUUID();
      const projectId = randomUUID();
      await seedOwner(platform, userId, projectId);
      results.push(
        await runIsolate({
          baseUrl: platform.url,
          userId,
          projectId,
          participant: `global-${index}`,
        })
      );
    }

    const observed = {
      statuses: results.map((result) => result.status),
      bodies: results.map((result) => result.body),
      active: await platform.activeExportCount(),
      ffmpeg: results.reduce((sum, result) => sum + result.ffmpegStarts, 0),
      temps: exportTempDirs().length,
    };
    expect(observed).toMatchObject({
      active: MAX_CONCURRENT_EXPORTS,
      ffmpeg: MAX_CONCURRENT_EXPORTS,
      temps: MAX_CONCURRENT_EXPORTS,
    });
  }, 180000);

  it("keeps one account within the per-user cap when cap checks overlap", async () => {
    const userId = randomUUID();
    const projectId = randomUUID();
    await seedOwner(platform, userId, projectId);
    const attempts = MAX_CONCURRENT_EXPORTS_PER_USER + 1;
    platform.armOverlappingCapChecks(attempts);

    const results = await Promise.all(
      Array.from({ length: attempts }, (_, index) =>
        runIsolate({
          baseUrl: platform.url,
          userId,
          projectId,
          participant: `user-${index}`,
        })
      )
    );

    const observed = {
      statuses: results.map((result) => result.status),
      bodies: results.map((result) => result.body),
      active: await platform.activeExportCount(userId),
      ffmpeg: results.reduce((sum, result) => sum + result.ffmpegStarts, 0),
      temps: exportTempDirs().length,
    };
    expect(platform.overlappedExportWriters()).toBe(attempts);
    expect(observed).toMatchObject({
      active: MAX_CONCURRENT_EXPORTS_PER_USER,
      ffmpeg: MAX_CONCURRENT_EXPORTS_PER_USER,
      temps: MAX_CONCURRENT_EXPORTS_PER_USER,
    });
  }, 180000);
});
