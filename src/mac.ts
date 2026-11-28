// Apps running on this Mac (a game's macOS player). Screenshots come from screencapture, input from Virtual Device MCP's
// own helper (mac/vdevice-mac.swift), which posts CGEvents and needs the Accessibility permission.
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, isAlive, run, sleep, spawnDetached, text, waitFor } from "./exec.ts";
import { clamp01, filterLines } from "./types.ts";
import type { Backend, Device, LogOptions, Recording, UiElement } from "./types.ts";

const helperSource = join(dirname(fileURLToPath(import.meta.url)), "..", "mac", "vdevice-mac.swift");

export class MacBackend implements Backend {
  async list(): Promise<Device[]> {
    if (process.platform !== "darwin") return [];
    return [{ id: "mac", name: "This Mac", platform: "macos", state: "running", detail: "apps running on this computer; every call needs \"app\"" }];
  }

  async start(): Promise<string> { return "This Mac is always running. Use app_launch to open the game."; }
  async stop(): Promise<string> { return "This Mac cannot be stopped from here. Use app_stop to quit the game."; }

  /** Compiles the helper on first use and whenever its source is newer than the binary. */
  private async helper(): Promise<string> {
    const binary = join(cacheDir("bin"), "vdevice-mac");
    if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(helperSource).mtimeMs) {
      await run("swiftc", ["-O", helperSource, "-o", binary], { timeoutMs: 300_000 });
    }
    return binary;
  }

  private async call(args: string[]): Promise<string> {
    return (await text(await this.helper(), args)).trim();
  }

  private need(app: string | undefined): string {
    if (!app) throw new Error('on "mac" every call needs "app": the bundle identifier or name of the running app');
    return app;
  }

  async screenshot(_device: Device, app?: string): Promise<Buffer> {
    const window = JSON.parse(await this.call(["window", this.need(app)])) as { windowId: number };
    const file = join(cacheDir("shots"), "mac.png");
    rmSync(file, { force: true });
    // -o: no window shadow, so the image is exactly the window and matches the fractions used for clicks.
    await run("screencapture", ["-x", "-o", "-l", String(window.windowId), file]);
    if (!existsSync(file)) throw new Error("screencapture wrote no image. Allow Screen Recording for the terminal that runs Virtual Device MCP.");
    return readFileSync(file);
  }

  async tap(_device: Device, x: number, y: number, holdMs: number, app?: string): Promise<void> {
    await this.call(["click", this.need(app), String(clamp01(x, "x")), String(clamp01(y, "y")), String(holdMs)]);
  }

  async swipe(_device: Device, x1: number, y1: number, x2: number, y2: number, durationMs: number, app?: string): Promise<void> {
    await this.call(["drag", this.need(app), ...[clamp01(x1, "x1"), clamp01(y1, "y1"), clamp01(x2, "x2"), clamp01(y2, "y2")].map(String), String(durationMs)]);
  }

  async key(_device: Device, key: string, app?: string): Promise<void> {
    await this.call(["key", this.need(app), key]);
  }

  async text(_device: Device, value: string, app?: string): Promise<void> {
    await this.call(["text", this.need(app), value]);
  }

  // Native controls only (the Accessibility tree): a game that draws its own UI has none.
  async ui(_device: Device, app?: string): Promise<UiElement[]> {
    return JSON.parse(await this.call(["ui", this.need(app)])) as UiElement[];
  }

  async tapLabel(_device: Device, label: string, app?: string): Promise<string> {
    return `pressed "${await this.call(["press", this.need(app), label])}"`;
  }

  async install(): Promise<string> {
    throw new Error("nothing to install on this Mac: pass the path of the .app to app_launch");
  }

  async launch(_device: Device, app: string): Promise<string> {
    await run("open", existsSync(app) ? ["-n", app] : ["-b", app]);
    return `opened ${app}`;
  }

  async terminate(_device: Device, app: string): Promise<string> {
    await this.call(["quit", app]);
    return `quit ${app}`;
  }

  async reset(_device: Device, app: string): Promise<string> {
    if (!/^[A-Za-z0-9.-]+\.[A-Za-z0-9.-]+$/.test(app)) throw new Error("app_reset on mac needs the bundle identifier (its preferences domain)");
    const result = await run("defaults", ["delete", app], { allowFail: true });
    return result.code === 0 ? `deleted the preferences of ${app} (PlayerPrefs for a Unity game). Files it saved elsewhere are untouched.`
      : `${app} had no preferences to delete`;
  }

  async logs(_device: Device, options: LogOptions): Promise<string> {
    const args = ["show", "--style", "compact", "--last", `${Math.max(1, Math.round(options.seconds ?? 60))}s`];
    if (options.app) args.push("--predicate", `process == "${options.app.replace(/"/g, "")}" OR processImagePath CONTAINS "${options.app.replace(/"/g, "")}"`);
    return filterLines((await run("log", args, { timeoutMs: 120_000 })).stdout.toString(), options);
  }

  // screencapture records a rectangle of the screen (the app's window where it is now) until it gets an interrupt.
  async recordStart(_device: Device, file: string, app?: string): Promise<{ file: string; pid: number }> {
    const window = JSON.parse(await this.call(["window", this.need(app)])) as { x: number; y: number; w: number; h: number };
    const path = `${file}.mov`;
    const pid = spawnDetached("screencapture", ["-v", "-x", "-R", `${window.x},${window.y},${window.w},${window.h}`, path]);
    await sleep(1500);
    if (!isAlive(pid)) throw new Error("screencapture could not start recording. Allow Screen Recording for the terminal that runs Virtual Device MCP.");
    return { file: path, pid };
  }

  async recordStop(_device: Device, recording: Recording): Promise<void> {
    if (!recording.pid || !isAlive(recording.pid)) return;
    process.kill(recording.pid, "SIGINT");
    await waitFor("screencapture to finish the video", 30_000, async () => !isAlive(recording.pid!), 300);
  }
}
