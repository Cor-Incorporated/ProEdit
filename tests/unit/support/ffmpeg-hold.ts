import { createRequire } from "node:module";
import { appendFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

/**
 * Replace child_process.spawn before fluent-ffmpeg captures it.
 * A held process is the transcode the export worker started; the test counts
 * those starts without running FFmpeg.
 */
export function installFfmpegHold(signalFile: string): void {
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  const original = childProcess.spawn;
  if ((original as { __exportLimitHeld?: boolean }).__exportLimitHeld) return;

  const held = function (command: string, args?: readonly string[], options?: object) {
    const rendered = [command, ...(args ?? [])].join(" ");
    if (!rendered.includes("ffmpeg")) {
      return original.call(childProcess, command, args as string[], options as never);
    }
    appendFileSync(signalFile, `${JSON.stringify({ command, args })}\n`);
    const proc = new EventEmitter() as NodeJS.Process & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: (signal?: NodeJS.Signals) => boolean;
      pid: number;
    };
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = new PassThrough();
    proc.pid = process.pid;
    proc.kill = () => {
      proc.emit("exit", null, "SIGKILL");
      proc.stdout.end();
      proc.stderr.end();
      return true;
    };
    return proc;
  };
  (held as { __exportLimitHeld?: boolean }).__exportLimitHeld = true;
  childProcess.spawn = held as typeof childProcess.spawn;
}
