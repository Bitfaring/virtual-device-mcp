// Small process helpers shared by the backends.
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

export interface RunResult { code: number; stdout: Buffer; stderr: string }

/** Runs a command and resolves with its output. Rejects on a non-zero exit unless allowFail is set. */
export function run(cmd: string, args: string[], opts: { allowFail?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: opts.timeoutMs ?? 120_000, env: opts.env ?? process.env },
      (err, stdout, stderr) => {
        const result: RunResult = { code: err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0, stdout, stderr: stderr.toString() };
        if (err && !opts.allowFail) {
          reject(new Error(`${cmd} ${args.join(" ")} failed (${result.code}): ${(result.stderr || stdout.toString() || err.message).trim().slice(0, 2000)}`));
        } else resolve(result);
      });
  });
}

export async function text(cmd: string, args: string[], opts: Parameters<typeof run>[2] = {}): Promise<string> {
  return (await run(cmd, args, opts)).stdout.toString();
}

/** Starts a long-lived process that outlives this one (emulators, the simulator agent). */
export function spawnDetached(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; logFile?: number } = {}): number {
  const out = opts.logFile ?? "ignore";
  const child = spawn(cmd, args, { detached: true, stdio: ["ignore", out, out], env: opts.env ?? process.env });
  child.unref();
  if (child.pid === undefined) throw new Error(`could not start ${cmd}`);
  return child.pid;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Per-user cache directory: agent builds, helper binary, running agent registry, temporary screenshots. */
export function cacheDir(...parts: string[]): string {
  const base = process.env.VIRTUAL_DEVICE_MCP_CACHE
    ?? (process.platform === "darwin" ? join(homedir(), "Library", "Caches", "VirtualDeviceMCP") : join(homedir(), ".cache", "virtual-device-mcp"));
  const dir = join(base, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function waitFor(what: string, timeoutMs: number, check: () => Promise<boolean>, everyMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
    await sleep(everyMs);
  }
}
