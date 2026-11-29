// iOS, tvOS and visionOS simulators. Lifecycle, screenshots and logs go through simctl; touches, remote buttons and
// labelled elements go through Virtual Device MCP's own XCUITest agent (agent/), which runs inside the simulator.
import { createHash } from "node:crypto";
import { cpSync, existsSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, freePort, isAlive, run, spawnDetached, text, waitFor } from "./exec.ts";
import { clamp01, filterLines } from "./types.ts";
import type { Backend, Device, LogOptions, Platform, Recording, UiElement } from "./types.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const agentProject = join(root, "agent");
const padSource = join(root, "mac", "vdevice-pad.m");
const hubSource = join(root, "mac", "vdevice-mac.swift");

// Apple TV: what the remote's buttons are on the controller a game sees (Unity maps the remote the same way).
const tvPad: Record<string, string> = { up: "up", down: "down", left: "left", right: "right", select: "a", enter: "a", menu: "b", back: "b", playpause: "x" };

interface AgentRecord { port: number; pid: number; sources: string }

function platformOf(runtime: string): Platform | null {
  if (/SimRuntime\.iOS-/.test(runtime)) return "ios";
  if (/SimRuntime\.tvOS-/.test(runtime)) return "tvos";
  if (/SimRuntime\.xrOS-/.test(runtime)) return "visionos";
  return null; // watchOS and anything else is out of scope
}

export class AppleBackend implements Backend {
  /** The app last launched on each simulator: touches without "app" are placed on its frame when it is landscape. */
  private readonly frontApp = new Map<string, string>();

  private simctl(args: string[], opts: { allowFail?: boolean; timeoutMs?: number } = {}) {
    return run("xcrun", ["simctl", ...args], opts);
  }

  async list(): Promise<Device[]> {
    if (process.platform !== "darwin") return [];
    const result = await this.simctl(["list", "devices", "--json"], { allowFail: true });
    if (result.code !== 0) return [];
    const devices: Device[] = [];
    const runtimes = JSON.parse(result.stdout.toString()).devices as Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>>;
    for (const [runtime, entries] of Object.entries(runtimes)) {
      const platform = platformOf(runtime);
      if (!platform) continue;
      const version = /-(\d+(?:-\d+)*)(?:-[A-Za-z].*)?$/.exec(runtime.replace(/^.*SimRuntime\.[A-Za-z]+/, ""))?.[1]?.replace(/-/g, ".") ?? "";
      for (const entry of entries) {
        if (entry.isAvailable === false) continue;
        devices.push({ id: entry.udid, name: entry.name, platform, state: entry.state === "Booted" ? "running" : "stopped",
          detail: `${platform === "visionos" ? "visionOS" : platform === "tvos" ? "tvOS" : "iOS"} ${version}`.trim() });
      }
    }
    return devices;
  }

  async start(device: Device): Promise<string> {
    if (device.state !== "running") await this.simctl(["boot", device.id]);
    await this.simctl(["bootstatus", device.id], { timeoutMs: 300_000 });
    return `${device.name} booted (no window: open Simulator.app to watch it)`;
  }

  async stop(device: Device): Promise<string> {
    await this.stopAgent(device);
    if (device.state !== "running") return `${device.name} is not running`;
    await this.simctl(["shutdown", device.id]);
    return `${device.name} shut down`;
  }

  async screenshot(device: Device): Promise<Buffer> {
    const file = join(cacheDir("shots"), `sim-${device.id}.png`);
    rmSync(file, { force: true });
    await this.simctl(["io", device.id, "screenshot", "--type=png", file], { timeoutMs: 60_000 });
    return readFileSync(file);
  }

  // ---------------------------------------------------------------- agent

  private get registryFile(): string { return join(cacheDir(), "agents.json"); }

  private registry(): Record<string, AgentRecord> {
    try { return JSON.parse(readFileSync(this.registryFile, "utf8")); } catch { return {}; }
  }

  private saveRegistry(registry: Record<string, AgentRecord>): void {
    writeFileSync(this.registryFile, JSON.stringify(registry, null, 2));
  }

  /** A hash of the agent's sources: a changed agent is rebuilt and a running old one is replaced. */
  private sourcesHash(): string {
    const hash = createHash("sha256");
    const dir = join(agentProject, "AgentUITests");
    for (const file of readdirSync(dir).sort()) hash.update(file).update(readFileSync(join(dir, file)));
    hash.update(readFileSync(join(agentProject, "VirtualDeviceAgent.xcodeproj", "project.pbxproj")));
    return hash.digest("hex").slice(0, 16);
  }

  private async post(port: number, command: Record<string, unknown>, timeoutMs = 60_000): Promise<any> {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command), signal: AbortSignal.timeout(timeoutMs),
    });
    return response.json();
  }

  /** Returns the port of a live agent on the simulator, building and starting one when needed (about 30 s the first time). */
  private async agent(device: Device): Promise<number> {
    if (device.state !== "running") throw new Error(`${device.name} is not booted. Call device_start first.`);
    const sources = this.sourcesHash();
    const registry = this.registry();
    const known = registry[device.id];
    if (known && known.sources === sources && isAlive(known.pid)) {
      const health = await this.post(known.port, { op: "health" }, 5000).catch(() => null);
      if (health?.ok) return known.port;
    }
    if (known) { await this.stopAgent(device); }

    const derived = cacheDir("agent", device.platform);
    const destination = ["-project", join(agentProject, "VirtualDeviceAgent.xcodeproj"), "-scheme", "VirtualDeviceAgent",
      "-destination", `id=${device.id}`, "-derivedDataPath", derived];
    const marker = join(derived, "built-sources");
    if (!existsSync(marker) || readFileSync(marker, "utf8") !== sources) {
      const build = await run("xcodebuild", ["build-for-testing", ...destination], { allowFail: true, timeoutMs: 600_000 });
      if (build.code !== 0) {
        const errors = build.stdout.toString().split("\n").filter((line) => /error:/.test(line)).slice(0, 10).join("\n");
        throw new Error(`building the Virtual Device MCP agent for ${device.platform} failed:\n${errors || build.stderr.slice(-1500)}`);
      }
      writeFileSync(marker, sources);
    }

    const port = await freePort();
    const log = join(cacheDir("logs"), `agent-${device.id}.log`);
    // xcodebuild passes TEST_RUNNER_<NAME> to the test runner as <NAME>.
    const pid = spawnDetached("xcodebuild", ["test-without-building", ...destination],
      { env: { ...process.env, TEST_RUNNER_AGENT_PORT: String(port) }, logFile: openSync(log, "w") });
    try {
      await waitFor(`the Virtual Device MCP agent on ${device.name}`, 180_000, async () => {
        if (!isAlive(pid)) throw new Error("agent exited");
        return (await this.post(port, { op: "health" }, 2000)).ok === true;
      }, 1000);
    } catch (error) {
      const tail = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => /error|fail/i.test(line)).slice(-8).join("\n") : "";
      throw new Error(`${(error as Error).message}. Agent log: ${log}\n${tail}`);
    }
    registry[device.id] = { port, pid, sources };
    this.saveRegistry(registry);
    return port;
  }

  async stopAgent(device: Device): Promise<void> {
    const registry = this.registry();
    const known = registry[device.id];
    if (!known) return;
    await this.post(known.port, { op: "stop" }, 3000).catch(() => null);
    await waitFor("the agent to exit", 10_000, async () => !isAlive(known.pid), 300).catch(() => {
      try { process.kill(-known.pid, "SIGTERM"); } catch { /* already gone */ }
    });
    delete registry[device.id];
    this.saveRegistry(registry);
  }

  private async command(device: Device, command: Record<string, unknown>): Promise<any> {
    const port = await this.agent(device);
    const reply = await this.post(port, command).catch(async (error) => {
      // XCUITest ends the agent's test when an action fails hard. Start a fresh agent right away, so the next call
      // does not pay for it; the action itself is not repeated, since it may have half happened.
      const log = readFileSync(join(cacheDir("logs"), `agent-${device.id}.log`), "utf8").split("\n").filter((line) => /error:|failed:/i.test(line)).slice(-3).join("\n");
      const restarted = await this.agent(device).then(() => "A fresh agent is running; the action was not repeated.", () => "Starting a fresh agent failed too.");
      throw new Error(`the agent on ${device.name} stopped while running "${command.op}" (${(error as Error).message}). ${restarted}${log ? `\n${log}` : ""}`);
    });
    if (!reply.ok) throw new Error(String(reply.error ?? "the agent refused the command"));
    return reply;
  }

  // ---------------------------------------------------------------- input

  /** Compiles a helper from mac/ on first use and whenever its source is newer than the binary. */
  private async helper(name: "vdevice-pad" | "vdevice-mac"): Promise<string> {
    const source = name === "vdevice-pad" ? padSource : hubSource;
    const binary = join(cacheDir("bin"), name);
    if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs) {
      if (name === "vdevice-pad") await run("clang", ["-fobjc-arc", "-O2", "-framework", "Foundation", "-framework", "GameController", source, "-o", binary], { timeoutMs: 300_000 });
      else await run("swiftc", ["-O", source, "-o", binary], { timeoutMs: 300_000 });
    }
    return binary;
  }

  /** A virtual game controller, forwarded to the simulator like a controller connected to the Mac. */
  async gamepad(device: Device, buttons: string[], holdMs: number): Promise<void> {
    if (device.state !== "running") throw new Error(`${device.name} is not booted. Call device_start first.`);
    await run(await this.helper("vdevice-pad"), [device.id, buttons.join(","), String(holdMs > 0 ? holdMs : 150)], { timeoutMs: 60_000 });
  }

  /**
   * visionOS: XCUITest cannot touch a window that has no accessibility scene (a Unity game), so the pointer goes
   * through DeviceHub, Xcode's simulator window: a click on its display is a look-and-pinch at that spot. The
   * display shows the same scene as the screenshot, so positions keep meaning fractions of the screenshot.
   */
  private async hub(device: Device, args: string[]): Promise<void> {
    // DeviceHub lists simulators by name only: with two booted ones of the same name the click could land on the other.
    const twins = (await this.list()).filter((other) => other.id !== device.id && other.name === device.name && other.state === "running");
    if (twins.length > 0) throw new Error(`another booted simulator is also called "${device.name}" (${twins.map((twin) => twin.id).join(", ")}). Shut it down or rename one (xcrun simctl rename), so the right display gets the touch.`);
    const helper = await this.helper("vdevice-mac");
    const open = await run("pgrep", ["-x", "DeviceHub"], { allowFail: true });
    if (open.code !== 0) {
      await run("open", ["-b", "com.apple.dt.Devices"]);
      await waitFor("DeviceHub to open", 30_000, async () => (await run(helper, ["hub", "frame"], { allowFail: true })).code === 0 || (await run("pgrep", ["-x", "DeviceHub"], { allowFail: true })).code === 0, 1000);
    }
    await run(helper, ["hub", "select", device.name]);
    await run(helper, ["hub", ...args]);
  }

  async tap(device: Device, x: number, y: number, holdMs: number, app?: string): Promise<void> {
    if (device.platform === "visionos") return this.hub(device, ["click", String(clamp01(x, "x")), String(clamp01(y, "y")), String(holdMs)]);
    await this.command(device, { op: "tap", x: clamp01(x, "x"), y: clamp01(y, "y"), holdMs, app: app ?? this.frontApp.get(device.id) ?? "" });
  }

  async swipe(device: Device, x1: number, y1: number, x2: number, y2: number, durationMs: number, app?: string): Promise<void> {
    if (device.platform === "visionos") return this.hub(device, ["drag", ...[clamp01(x1, "x1"), clamp01(y1, "y1"), clamp01(x2, "x2"), clamp01(y2, "y2")].map(String), String(durationMs)]);
    await this.command(device, { op: "swipe", x1: clamp01(x1, "x1"), y1: clamp01(y1, "y1"), x2: clamp01(x2, "x2"), y2: clamp01(y2, "y2"), durationMs, app: app ?? this.frontApp.get(device.id) ?? "" });
  }

  async pinch(device: Device, _x: number, _y: number, scale: number, rotateDeg: number, durationMs: number): Promise<string> {
    if (device.platform !== "ios") throw new Error(`two-finger gestures are only available on iOS simulators and Android emulators, not on ${device.platform}`);
    if (!(scale > 0)) throw new Error(`scale must be greater than 0, got ${scale}`);
    await this.command(device, { op: "pinch", scale, rotateDeg, durationMs });
    return `two fingers at the centre of the screen (XCUITest cannot place them elsewhere): scale ${scale}${rotateDeg ? `, rotated ${rotateDeg} degrees` : ""}`;
  }

  async key(device: Device, key: string): Promise<void> {
    const name = key.toLowerCase();
    // Apple TV: the remote goes out as a game controller, which both tvOS and games follow. Home stays a remote
    // button, since a controller has none. visionOS has no keys, but a controller's d-pad moves a game's focus.
    if (device.platform === "tvos" && tvPad[name]) return this.gamepad(device, [tvPad[name]], 150);
    if (device.platform === "visionos") {
      if (["up", "down", "left", "right"].includes(name)) return this.gamepad(device, [name], 150);
      throw new Error("Apple Vision Pro has no keys. Use tap, or key with up, down, left, right (sent as a game controller's d-pad).");
    }
    await this.command(device, { op: "key", key });
  }

  async text(device: Device, value: string, app?: string): Promise<void> {
    await this.command(device, { op: "text", text: value, app: app ?? "" });
  }

  async ui(device: Device, app?: string): Promise<UiElement[]> {
    return (await this.command(device, { op: "ui", app: app ?? "" })).elements as UiElement[];
  }

  async tapLabel(device: Device, label: string, app?: string): Promise<string> {
    return `tapped "${(await this.command(device, { op: "tapLabel", label, app: app ?? "" })).tapped}"`;
  }

  // ---------------------------------------------------------------- apps

  async install(device: Device, path: string): Promise<string> {
    if (!existsSync(path)) throw new Error(`no such app bundle: ${path}`);
    await this.simctl(["install", device.id, path], { timeoutMs: 300_000 });
    return `installed ${basename(path)}`;
  }

  async launch(device: Device, app: string): Promise<string> {
    const output = (await this.simctl(["launch", device.id, app])).stdout.toString().trim();
    this.frontApp.set(device.id, app);
    return `launched ${output}`;
  }

  async terminate(device: Device, app: string): Promise<string> {
    await this.simctl(["terminate", device.id, app], { allowFail: true });
    return `stopped ${app}`;
  }

  private async bundlePath(device: Device, app: string): Promise<string> {
    return (await text("xcrun", ["simctl", "get_app_container", device.id, app, "app"])).trim();
  }

  /** Back to first-launch state. Permission answers only reset when the app is removed, so it is reinstalled from a copy. */
  async reset(device: Device, app: string): Promise<string> {
    const installed = await this.bundlePath(device, app);
    const copy = join(cacheDir("reset", device.id), basename(installed));
    rmSync(copy, { recursive: true, force: true });
    cpSync(installed, copy, { recursive: true, verbatimSymlinks: true });
    await this.simctl(["terminate", device.id, app], { allowFail: true });
    await this.simctl(["uninstall", device.id, app]);
    await this.simctl(["install", device.id, copy], { timeoutMs: 300_000 });
    rmSync(copy, { recursive: true, force: true });
    return `reinstalled ${app}: its data and its permission answers are gone (first launch state)`;
  }

  async logs(device: Device, options: LogOptions): Promise<string> {
    const args = ["spawn", device.id, "log", "show", "--style", "compact", "--last", `${Math.max(1, Math.round(options.seconds ?? 60))}s`];
    if (options.app) {
      const bundle = basename(await this.bundlePath(device, options.app));
      // VirtualDeviceAgent's own queries are logged inside the app's process by XCTest: leave that chatter out.
      args.push("--predicate", `processImagePath CONTAINS "/${bundle}/" AND subsystem != "com.apple.dt.xctest"`);
    }
    const output = (await this.simctl(args, { timeoutMs: 120_000 })).stdout.toString();
    return filterLines(output, options);
  }

  // simctl records until it gets an interrupt, which is also when it finalizes the file.
  async recordStart(device: Device, file: string): Promise<{ file: string; pid: number }> {
    if (device.state !== "running") throw new Error(`${device.name} is not booted. Call device_start first.`);
    const path = `${file}.mp4`;
    const log = join(cacheDir("logs"), `record-${device.id}.log`);
    const pid = spawnDetached("xcrun", ["simctl", "io", device.id, "recordVideo", "--codec", "h264", "--force", path], { logFile: openSync(log, "w") });
    await waitFor("the recording to start", 20_000, async () => {
      if (!isAlive(pid)) throw new Error("simctl recordVideo exited");
      return /Recording started/.test(readFileSync(log, "utf8"));
    }, 300).catch((error) => { throw new Error(`${(error as Error).message}: ${readFileSync(log, "utf8").trim().slice(0, 400)}`); });
    return { file: path, pid };
  }

  async recordStop(_device: Device, recording: Recording): Promise<void> {
    if (!recording.pid || !isAlive(recording.pid)) return;
    process.kill(recording.pid, "SIGINT");
    await waitFor("simctl to finish the video", 30_000, async () => !isAlive(recording.pid!), 300);
  }
}
