// Android emulators, driven with the SDK's own tools: adb and the emulator binary.
import { existsSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, cpus } from "node:os";
import { join } from "node:path";
import { cacheDir, run, sleep, spawnDetached, text, waitFor } from "./exec.ts";
import { clamp01, filterLines, twoFingerFrames } from "./types.ts";
import type { Backend, Device, LogOptions, Recording, UiElement } from "./types.ts";

const KEYS: Record<string, string> = {
  up: "DPAD_UP", down: "DPAD_DOWN", left: "DPAD_LEFT", right: "DPAD_RIGHT", select: "DPAD_CENTER",
  enter: "ENTER", escape: "ESCAPE", back: "BACK", home: "HOME", menu: "MENU", space: "SPACE", tab: "TAB",
  delete: "DEL", playpause: "MEDIA_PLAY_PAUSE", recents: "APP_SWITCH", power: "POWER",
  volumeup: "VOLUME_UP", volumedown: "VOLUME_DOWN",
};

export function androidKeycode(key: string): string {
  const name = key.toLowerCase();
  if (KEYS[name]) return `KEYCODE_${KEYS[name]}`;
  if (/^[a-z0-9]$/.test(name)) return `KEYCODE_${name.toUpperCase()}`;
  if (/^keycode_\w+$/i.test(key)) return key.toUpperCase();
  throw new Error(`unknown key "${key}". Use one of: ${Object.keys(KEYS).join(", ")}, a letter, a digit or a raw KEYCODE_ name`);
}

/** Parses `uiautomator dump` XML into labelled elements with frames normalized to the screen size. */
export function parseUiDump(xml: string, width: number, height: number): UiElement[] {
  const elements: UiElement[] = [];
  for (const match of xml.matchAll(/<node\b([^>]*)>/g)) {
    const attr = (name: string) => {
      const found = new RegExp(`\\b${name}="([^"]*)"`).exec(match[1]);
      return found ? found[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#10;/g, " ") : "";
    };
    const label = attr("text") || attr("content-desc");
    const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attr("bounds"));
    if (!label || !bounds) continue;
    const [left, top, right, bottom] = bounds.slice(1).map(Number);
    if (right <= left || bottom <= top) continue;
    const pkg = attr("package");
    elements.push({
      label,
      type: (attr("class").split(".").pop() ?? "View") + (attr("clickable") === "true" ? " (clickable)" : ""),
      x: left / width, y: top / height, w: (right - left) / width, h: (bottom - top) / height,
      source: /^(android|com\.android\.|com\.google\.android\.(permissioncontroller|gms|packageinstaller))/.test(pkg) ? "system" : "app",
    });
  }
  return elements;
}

export class AndroidBackend implements Backend {
  private sdk: string | null | undefined;

  private findSdk(): string | null {
    if (this.sdk !== undefined) return this.sdk;
    const candidates = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk"),
      join(homedir(), "Android", "Sdk"), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Android", "Sdk")];
    const exe = process.platform === "win32" ? ".exe" : "";
    this.sdk = candidates.find((dir) => dir && existsSync(join(dir, "platform-tools", `adb${exe}`))) ?? null;
    return this.sdk;
  }

  private tool(kind: "adb" | "emulator"): string {
    const sdk = this.findSdk();
    if (!sdk) throw new Error("Android SDK not found. Set ANDROID_HOME, or install it with Android Studio.");
    const exe = process.platform === "win32" ? ".exe" : "";
    return kind === "adb" ? join(sdk, "platform-tools", `adb${exe}`) : join(sdk, "emulator", `emulator${exe}`);
  }

  /** Running emulators as AVD name -> adb serial. Real phones (serials that are not emulator-NNNN) are never touched. */
  private async running(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const output = await text(this.tool("adb"), ["devices"], { allowFail: true });
    for (const line of output.split("\n")) {
      const match = /^(emulator-\d+)\s+device\b/.exec(line.trim());
      if (!match) continue;
      const name = (await text(this.tool("adb"), ["-s", match[1], "emu", "avd", "name"], { allowFail: true, timeoutMs: 5000 })).split("\n")[0].trim();
      if (name && name !== "OK") result.set(name, match[1]);
    }
    return result;
  }

  async list(): Promise<Device[]> {
    if (!this.findSdk()) return [];
    const running = await this.running();
    const avds = (await text(this.tool("emulator"), ["-list-avds"], { allowFail: true }))
      .split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("INFO") && !line.includes(" "));
    for (const name of running.keys()) if (!avds.includes(name)) avds.push(name);
    return avds.map((name) => ({
      id: name, name: name.replace(/_/g, " "), platform: "android" as const,
      state: running.has(name) ? "running" as const : "stopped" as const,
      detail: running.get(name),
    }));
  }

  private async serial(device: Device): Promise<string> {
    const serial = (await this.running()).get(device.id);
    if (!serial) throw new Error(`Android emulator "${device.id}" is not running. Call device_start first.`);
    return serial;
  }

  private async adb(device: Device, args: string[], opts: { allowFail?: boolean; timeoutMs?: number } = {}) {
    return run(this.tool("adb"), ["-s", await this.serial(device), ...args], opts);
  }

  private async shell(device: Device, command: string, opts: { allowFail?: boolean } = {}): Promise<string> {
    return (await this.adb(device, ["shell", command], opts)).stdout.toString().replace(/\r/g, "");
  }

  async start(device: Device): Promise<string> {
    if ((await this.running()).has(device.id)) return `${device.id} is already running`;
    const log = join(cacheDir("logs"), `emulator-${device.id}.log`);
    // Cold boot on the host GPU: Unity 6 games need ANGLE, which the emulator only offers that way.
    spawnDetached(this.tool("emulator"), ["-avd", device.id, "-gpu", "host", "-no-snapshot", "-no-boot-anim", "-no-metrics",
      "-crash-report-mode", "never", "-cores", String(Math.min(4, cpus().length))], { logFile: openSync(log, "w") });
    await waitFor(`emulator ${device.id} to appear in adb`, 120_000, async () => (await this.running()).has(device.id), 2000);
    await waitFor(`Android to finish booting on ${device.id}`, 240_000,
      async () => (await this.shell(device, "getprop sys.boot_completed", { allowFail: true })).trim() === "1", 2000);
    return `${device.id} booted (${(await this.running()).get(device.id)}). Emulator log: ${log}`;
  }

  async stop(device: Device): Promise<string> {
    const serial = (await this.running()).get(device.id);
    if (!serial) return `${device.id} is not running`;
    await run(this.tool("adb"), ["-s", serial, "emu", "kill"], { allowFail: true });
    await waitFor(`${device.id} to shut down`, 60_000, async () => !(await this.running()).has(device.id), 1000);
    return `${device.id} stopped`;
  }

  private async size(device: Device): Promise<{ width: number; height: number }> {
    const output = await this.shell(device, "wm size");
    const match = /Override size: (\d+)x(\d+)/.exec(output) ?? /Physical size: (\d+)x(\d+)/.exec(output);
    if (!match) throw new Error(`could not read the screen size: ${output.trim()}`);
    let [width, height] = [Number(match[1]), Number(match[2])];
    // wm size reports the natural (portrait) size; swap it when the display is rotated to landscape.
    const rotation = /mCurrentRotation=(?:ROTATION_)?(\d+)/.exec(await this.shell(device, "dumpsys display | grep -m1 mCurrentRotation", { allowFail: true }));
    if (rotation && (rotation[1] === "90" || rotation[1] === "270" || rotation[1] === "1" || rotation[1] === "3")) [width, height] = [height, width];
    return { width, height };
  }

  async screenshot(device: Device): Promise<Buffer> {
    // The emulator's own screenshot first: adb screencap can return a black frame when a game renders through ANGLE.
    const dir = cacheDir("shots", `android-${device.id}`);
    for (const file of readdirSync(dir)) rmSync(join(dir, file), { force: true });
    await this.adb(device, ["emu", "screenrecord", "screenshot", dir], { allowFail: true, timeoutMs: 30_000 });
    const files = readdirSync(dir).filter((file) => file.endsWith(".png"));
    if (files.length > 0) {
      const data = readFileSync(join(dir, files[0]));
      if (data.length > 0) return data;
    }
    const fallback = await this.adb(device, ["exec-out", "screencap", "-p"], { timeoutMs: 30_000 });
    if (fallback.stdout.length === 0) throw new Error("the emulator returned an empty screenshot");
    return fallback.stdout;
  }

  async tap(device: Device, x: number, y: number, holdMs: number): Promise<void> {
    const { width, height } = await this.size(device);
    const px = Math.round(clamp01(x, "x") * width), py = Math.round(clamp01(y, "y") * height);
    await this.shell(device, holdMs > 0 ? `input swipe ${px} ${py} ${px} ${py} ${Math.round(holdMs)}` : `input tap ${px} ${py}`);
  }

  async swipe(device: Device, x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void> {
    const { width, height } = await this.size(device);
    const points = [clamp01(x1, "x1") * width, clamp01(y1, "y1") * height, clamp01(x2, "x2") * width, clamp01(y2, "y2") * height].map(Math.round);
    await this.shell(device, `input swipe ${points.join(" ")} ${Math.round(durationMs)}`);
  }

  /**
   * Two fingers, written as raw multi-touch events through the emulator console (`adb emu event send`): `input`
   * only knows one finger. The emulator's touch screen reports 0..32767 on both axes, in the display's natural
   * orientation, so positions are turned back when the screen is rotated.
   */
  async pinch(device: Device, x: number, y: number, scale: number, rotateDeg: number, durationMs: number): Promise<string> {
    const { width, height } = await this.size(device);
    const rotation = Number(/mCurrentRotation=(?:ROTATION_)?(\d+)/.exec(await this.shell(device, "dumpsys display | grep -m1 mCurrentRotation", { allowFail: true }))?.[1] ?? 0);
    const quarter = rotation >= 90 ? rotation / 90 : rotation; // 0..3 quarter turns
    const raw = (point: { x: number; y: number }) => {
      const [nx, ny] = quarter === 1 ? [1 - point.y, point.x] : quarter === 2 ? [1 - point.x, 1 - point.y] : quarter === 3 ? [point.y, 1 - point.x] : [point.x, point.y];
      return [Math.round(nx * 32767), Math.round(ny * 32767)];
    };
    const steps = Math.max(4, Math.min(60, Math.round(durationMs / 40)));
    const frames = twoFingerFrames(clamp01(x, "x"), clamp01(y, "y"), scale, rotateDeg, steps, width, height);
    // The console answers "KO: ..." with exit code 0 when it rejects an event. EV_SYN:0:0 is SYN_REPORT.
    const send = async (events: string[]) => {
      const reply = (await this.adb(device, ["emu", "event", "send", ...events, "EV_SYN:0:0"])).stdout.toString();
      if (/KO:/.test(reply)) throw new Error(`the emulator refused the touch events: ${reply.trim()}`);
    };
    for (const [index, frame] of frames.entries()) {
      const events: string[] = [];
      for (const [slot, point] of frame.entries()) {
        const [px, py] = raw(point);
        events.push(`EV_ABS:ABS_MT_SLOT:${slot}`);
        if (index === 0) events.push(`EV_ABS:ABS_MT_TRACKING_ID:${slot + 1}`);
        events.push(`EV_ABS:ABS_MT_POSITION_X:${px}`, `EV_ABS:ABS_MT_POSITION_Y:${py}`, "EV_ABS:ABS_MT_PRESSURE:512", "EV_ABS:ABS_MT_TOUCH_MAJOR:8");
      }
      await send(events);
    }
    await send(["EV_ABS:ABS_MT_SLOT:0", "EV_ABS:ABS_MT_TRACKING_ID:-1", "EV_ABS:ABS_MT_SLOT:1", "EV_ABS:ABS_MT_TRACKING_ID:-1"]);
    return `two fingers at ${x}, ${y}: scale ${scale}${rotateDeg ? `, rotated ${rotateDeg} degrees` : ""}`;
  }

  async key(device: Device, key: string): Promise<void> {
    await this.shell(device, `input keyevent ${androidKeycode(key)}`);
  }

  async text(device: Device, value: string): Promise<void> {
    // `input text` takes %s for a space and needs shell metacharacters quoted.
    const escaped = value.replace(/%/g, "%25").replace(/ /g, "%s").replace(/'/g, "'\\''");
    await this.shell(device, `input text '${escaped}'`);
  }

  async ui(device: Device): Promise<UiElement[]> {
    const { width, height } = await this.size(device);
    // uiautomator fails now and then (a screen that is mid-transition, an adb hiccup), so it gets a few tries.
    let output = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(600);
      output = await this.shell(device, "rm -f /sdcard/vdevice-ui.xml; uiautomator dump /sdcard/vdevice-ui.xml 2>&1; cat /sdcard/vdevice-ui.xml 2>/dev/null; rm -f /sdcard/vdevice-ui.xml", { allowFail: true });
      if (output.includes("<hierarchy")) return parseUiDump(output, width, height);
    }
    // A screen that never stops animating (a game) cannot be dumped: it has no native elements to report anyway.
    if (/could not get idle state/i.test(output)) return [];
    throw new Error(`uiautomator returned no hierarchy: ${output.trim().slice(0, 300) || "(no output)"}`);
  }

  async tapLabel(device: Device, label: string): Promise<string> {
    const elements = await this.ui(device);
    const wanted = label.toLowerCase();
    const found = elements.find((element) => element.label.toLowerCase() === wanted) ?? elements.find((element) => element.label.toLowerCase().includes(wanted));
    if (!found) throw new Error(`no element labelled "${label}". Visible labels: ${elements.map((element) => element.label).slice(0, 40).join(" | ") || "(none)"}`);
    await this.tap(device, found.x + found.w / 2, found.y + found.h / 2, 0);
    return `tapped "${found.label}"`;
  }

  async install(device: Device, path: string): Promise<string> {
    if (!existsSync(path)) throw new Error(`no such file: ${path}`);
    const result = await this.adb(device, ["install", "-r", path], { timeoutMs: 300_000 });
    return result.stdout.toString().trim().split("\n").pop() ?? "installed";
  }

  async launch(device: Device, app: string): Promise<string> {
    const output = await this.shell(device, `monkey -p ${app} -c android.intent.category.LAUNCHER 1 2>&1`);
    if (/No activities found|aborted/i.test(output)) throw new Error(`could not launch ${app}: ${output.trim()}`);
    return `launched ${app}`;
  }

  async terminate(device: Device, app: string): Promise<string> {
    await this.shell(device, `am force-stop ${app}`);
    return `stopped ${app}`;
  }

  async reset(device: Device, app: string): Promise<string> {
    const output = (await this.shell(device, `pm clear ${app}`)).trim();
    if (output !== "Success") throw new Error(`pm clear ${app}: ${output}`);
    return `cleared the data of ${app} (first launch state)`;
  }

  async logs(device: Device, options: LogOptions): Promise<string> {
    const args = ["logcat", "-d", "-v", "time"];
    if (options.app) {
      const pid = (await this.shell(device, `pidof ${options.app}`, { allowFail: true })).trim().split(/\s+/)[0];
      if (!pid) return `${options.app} is not running, so it has no log lines`;
      args.push(`--pid=${pid}`);
    }
    if (options.seconds) {
      const since = new Date(Date.now() - options.seconds * 1000);
      const pad = (value: number, size = 2) => String(value).padStart(size, "0");
      // logcat -T takes the device's local time; the emulator shares the host clock and time zone.
      args.push("-T", `${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}:${pad(since.getSeconds())}.000`);
    }
    const output = (await this.adb(device, args, { timeoutMs: 60_000 })).stdout.toString();
    return filterLines(output, options);
  }

  // The emulator records its own display (webm, on the host): unlike adb screenrecord it sees ANGLE-rendered games.
  async recordStart(device: Device, file: string): Promise<{ file: string }> {
    const path = `${file}.webm`;
    const output = (await this.adb(device, ["emu", "screenrecord", "start", "--time-limit", "1800", path])).stdout.toString();
    if (!/OK/.test(output)) throw new Error(`the emulator refused to record: ${output.trim()}`);
    return { file: path };
  }

  async recordStop(device: Device, recording: Recording): Promise<void> {
    await this.adb(device, ["emu", "screenrecord", "stop"], { allowFail: true });
    // The emulator finishes writing the file a moment after the console answers.
    let last = -1;
    await waitFor("the emulator to finish the video", 30_000, async () => {
      const size = existsSync(recording.file) ? statSync(recording.file).size : 0;
      const settled = size > 0 && size === last;
      last = size;
      return settled;
    }, 700);
  }
}
