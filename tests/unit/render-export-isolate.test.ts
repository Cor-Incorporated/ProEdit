// @vitest-environment node
import { writeFileSync } from "node:fs";

/**
 * One server process. The parent suite starts several of these so each has
 * its own in-memory export queue, matching one Vercel instance.
 */
const isolate = process.env.EXPORT_LIMIT_ISOLATE === "1";

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => JSON.parse(process.env.TEST_COOKIES ?? "[]") as { name: string; value: string }[],
    set: () => undefined,
  }),
}));

describe.skipIf(!isolate)("render export isolate", () => {
  it("posts one render request", async () => {
    const resultFile = process.env.ISOLATE_RESULT_FILE;
    const signalFile = process.env.FFMPEG_SIGNAL_FILE;
    if (!resultFile || !signalFile) {
      throw new Error("Isolate result paths are missing");
    }
    try {
      const { installFfmpegHold } = await import("./support/ffmpeg-hold");
      installFfmpegHold(signalFile);
      const { POST } = await import("@/app/api/render/route");
      const response = await POST(
        new Request("http://127.0.0.1/api/render", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId: process.env.TEST_PROJECT_ID,
            quality: "720p",
          }),
        })
      );
      const body = await response.text();
      if (response.status === 200) {
        const deadline = Date.now() + 15000;
        const { existsSync } = await import("node:fs");
        while (Date.now() < deadline && !existsSync(signalFile)) {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
      writeFileSync(resultFile, JSON.stringify({ status: response.status, body }));
    } catch (error) {
      writeFileSync(
        resultFile,
        JSON.stringify({
          status: 0,
          body: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
        })
      );
    }
    process.exit(0);
  }, 30000);
});
