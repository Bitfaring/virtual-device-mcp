// The MCP tools. Every tool takes a device id from `devices`; positions are fractions of the screenshot (0..1).
import { AndroidBackend } from "./android.ts";
import { AppleBackend } from "./apple.ts";
import { MacBackend } from "./mac.ts";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cacheDir, run, sleep, text } from "./exec.ts";
import type { Backend, Device, Recording } from "./types.ts";

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Args = Record<string, any>;
interface Tool { name: string; description: string; inputSchema: object; run: (args: Args) => Promise<Content[]> }

const backends: Backend[] = [new AndroidBackend(), new AppleBackend(), new MacBackend()];

async function allDevices(): Promise<Array<{ device: Device; backend: Backend }>> {
  const lists = await Promise.all(backends.map(async (backend) => (await backend.list()).map((device) => ({ device, backend }))));
  return lists.flat();
}

async function find(id: unknown): Promise<{ device: Device; backend: Backend }> {
  if (typeof id !== "string" || !id) throw new Error('"device" is required: an id from the devices tool');
  const all = await allDevices();
  const wanted = id.toLowerCase();
  const match = all.find((entry) => entry.device.id.toLowerCase() === wanted)
    ?? all.filter((entry) => entry.device.name.toLowerCase() === wanted).sort((a, b) => Number(b.device.state === "running") - Number(a.device.state === "running"))[0];
  if (!match) throw new Error(`no device "${id}". Call devices to list them.`);
  return match;
}

// Recordings in progress, by device id. On disk so record_stop works from a later call or another process.
const recordingsFile = () => join(cacheDir(), "recordings.json");
function recordings(): Record<string, Recording> {
  try { return JSON.parse(readFileSync(recordingsFile(), "utf8")); } catch { return {}; }
}
function saveRecordings(all: Record<string, Recording>): void { writeFileSync(recordingsFile(), JSON.stringify(all, null, 2)); }

const say = (message: string): Content[] => [{ type: "text", text: message }];
const png = (data: Buffer): Content => ({ type: "image", data: data.toString("base64"), mimeType: "image/png" });

/**
 * A screenshot sized for the model: the long edge is scaled down to maxSize pixels (default 1280, 0 keeps the
 * original). Positions are fractions of the image, so scaling does not change where a tap lands.
 */
async function shot(backend: Backend, target: Device, args: Args): Promise<Content> {
  const original = await backend.screenshot(target, args.app);
  const maxSize = typeof args.maxSize === "number" ? args.maxSize : 1280;
  if (maxSize <= 0 || process.platform !== "darwin") return png(original);
  const file = join(cacheDir("shots"), `scaled-${process.pid}.png`);
  writeFileSync(file, original);
  // sips ships with macOS. -Z would also enlarge a smaller image, so the size is checked first.
  const size = /pixelWidth: (\d+)[\s\S]*pixelHeight: (\d+)/.exec(await text("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file]));
  if (!size || Math.max(Number(size[1]), Number(size[2])) <= maxSize) return png(original);
  await run("sips", ["-Z", String(Math.round(maxSize)), file]);
  return png(readFileSync(file));
}

const device = { type: "string", description: "Device id (or exact name) from the devices tool" };
const app = { type: "string", description: "App id: Android package, Apple bundle identifier; on \"mac\" the bundle identifier or app name (required there)" };
const fraction = (what: string) => ({ type: "number", minimum: 0, maximum: 1, description: `${what}, as a fraction of the screenshot: 0 is the left / top edge, 1 the right / bottom edge` });

/** Optional screenshot after an action, so one call both acts and shows the result. */
async function after(backend: Backend, target: Device, args: Args, message: string): Promise<Content[]> {
  const waitMs = typeof args.screenshotAfterMs === "number" ? args.screenshotAfterMs : -1;
  if (waitMs < 0) return say(message);
  await sleep(waitMs);
  return [...say(message), await shot(backend, target, args)];
}
const screenshotAfterMs = { type: "number", description: "If set, wait this many milliseconds after the action and return a screenshot too" };

export const tools: Tool[] = [
  {
    name: "devices",
    description: "List the virtual devices Virtual Device MCP can drive: Android emulators (AVDs), iOS / tvOS / visionOS simulators and this Mac. Real phones are never listed.",
    inputSchema: { type: "object", properties: { running: { type: "boolean", description: "Only devices that are running" } } },
    run: async (args) => {
      const entries = (await allDevices()).map((entry) => entry.device).filter((entry) => !args.running || entry.state === "running");
      entries.sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || a.platform.localeCompare(b.platform) || a.name.localeCompare(b.name));
      return say(entries.length === 0 ? "No devices." : entries.map((entry) =>
        `${entry.state === "running" ? "●" : "○"} ${entry.platform.padEnd(8)} ${entry.name}  id=${entry.id}  ${entry.state}${entry.detail ? `  (${entry.detail})` : ""}`).join("\n"));
    },
  },
  {
    name: "device_start",
    description: "Boot an emulator or simulator and wait until it is ready. Simulators boot without a window.",
    inputSchema: { type: "object", properties: { device }, required: ["device"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return say(await backend.start(target)); },
  },
  {
    name: "device_stop",
    description: "Shut an emulator or simulator down (and stop Virtual Device MCP's agent on it).",
    inputSchema: { type: "object", properties: { device }, required: ["device"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return say(await backend.stop(target)); },
  },
  {
    name: "screenshot",
    description: "Take a screenshot of the device (on \"mac\": of the app's window). Positions for tap and swipe are fractions of this image.",
    inputSchema: { type: "object", properties: { device, app, maxSize: { type: "number", description: "Scale the image down so its long edge is at most this many pixels. Default 1280; 0 keeps the full resolution" } }, required: ["device"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return [await shot(backend, target, args)]; },
  },
  {
    name: "tap",
    description: "Touch the screen at a position (a click on \"mac\", a look-and-pinch on Apple Vision Pro, sent through the DeviceHub window). Works on anything in front: the game, an ad, a system popup. Not available on Apple TV, which has no touch screen: use key there.",
    inputSchema: { type: "object", properties: { device, x: fraction("Horizontal position"), y: fraction("Vertical position"),
      holdMs: { type: "number", description: "Keep the finger down this long (a long press). Default: a quick tap" }, app, screenshotAfterMs }, required: ["device", "x", "y"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      await backend.tap(target, args.x, args.y, args.holdMs ?? 0, args.app);
      return after(backend, target, args, `tapped ${args.x}, ${args.y}`);
    },
  },
  {
    name: "swipe",
    description: "Drag one finger from one position to another (a mouse drag on \"mac\").",
    inputSchema: { type: "object", properties: { device, x1: fraction("Start, horizontal"), y1: fraction("Start, vertical"), x2: fraction("End, horizontal"), y2: fraction("End, vertical"),
      durationMs: { type: "number", description: "How long the drag takes. Default 300" }, app, screenshotAfterMs }, required: ["device", "x1", "y1", "x2", "y2"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      await backend.swipe(target, args.x1, args.y1, args.x2, args.y2, args.durationMs ?? 300, args.app);
      return after(backend, target, args, "swiped");
    },
  },
  {
    name: "pinch",
    description: "A two-finger gesture: spread the fingers apart (scale above 1, zooms in), pinch them together (scale below 1) and / or turn them (rotateDeg). Android emulators: around any position. iOS simulators: around the centre of the screen only.",
    inputSchema: { type: "object", properties: { device, x: fraction("Centre, horizontal (default 0.5)"), y: fraction("Centre, vertical (default 0.5)"),
      scale: { type: "number", description: "How far the fingers end from each other compared to the start: 2 spreads to double, 0.5 pinches to half. Default 1" },
      rotateDeg: { type: "number", description: "Turn the fingers by this many degrees, clockwise. Default 0" },
      durationMs: { type: "number", description: "How long the gesture takes. Default 500" }, app, screenshotAfterMs }, required: ["device"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      if (!backend.pinch) throw new Error(`${target.name} has no two-finger gestures: they exist on Android emulators and iOS simulators`);
      const scale = args.scale ?? 1, rotateDeg = args.rotateDeg ?? 0;
      if (scale === 1 && rotateDeg === 0) throw new Error('give "scale" (for example 2 or 0.5) and / or "rotateDeg"');
      return after(backend, target, args, await backend.pinch(target, args.x ?? 0.5, args.y ?? 0.5, scale, rotateDeg, args.durationMs ?? 500, args.app));
    },
  },
  {
    name: "key",
    description: "Press a key or hardware button. Android: up, down, left, right, select, enter, escape, back, home, menu, space, letters, digits. Apple TV (the remote): up, down, left, right, select, menu, playpause, home. iOS: home. Apple Vision Pro: up, down, left, right. mac: arrows, enter, escape, space, tab, letters, digits.",
    inputSchema: { type: "object", properties: { device, key: { type: "string" }, times: { type: "number", description: "Press it this many times. Default 1" }, app, screenshotAfterMs }, required: ["device", "key"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      const times = Math.max(1, Math.min(50, Math.round(args.times ?? 1)));
      for (let index = 0; index < times; index++) {
        await backend.key(target, String(args.key), args.app);
        if (index < times - 1) await sleep(120);
      }
      return after(backend, target, args, `pressed ${args.key}${times > 1 ? ` x${times}` : ""}`);
    },
  },
  {
    name: "gamepad",
    description: "Press buttons on a virtual game controller connected to a simulator (iOS, tvOS, visionOS). For games that take a controller. Buttons: up, down, left, right (d-pad), a, b, x, y, menu, options, l1, r1, l2, r2. Several buttons are pressed one after another.",
    inputSchema: { type: "object", properties: { device, buttons: { type: "array", items: { type: "string" }, description: "Buttons to press, in order, for example [\"right\", \"a\"]" },
      holdMs: { type: "number", description: "How long each button is held. Default 150" }, screenshotAfterMs }, required: ["device", "buttons"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      if (!backend.gamepad) throw new Error(`${target.name} has no virtual game controller: it exists on iOS, tvOS and visionOS simulators only`);
      const buttons = (Array.isArray(args.buttons) ? args.buttons : String(args.buttons ?? "").split(",")).map((button: unknown) => String(button).trim().toLowerCase()).filter(Boolean);
      if (buttons.length === 0) throw new Error('"buttons" is required, for example ["right", "a"]');
      await backend.gamepad(target, buttons, args.holdMs ?? 150);
      return after(backend, target, args, `pressed ${buttons.join(", ")} on the controller`);
    },
  },
  {
    name: "type_text",
    description: "Type text into the focused text field.",
    inputSchema: { type: "object", properties: { device, text: { type: "string" }, app }, required: ["device", "text"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); await backend.text(target, String(args.text), args.app); return say("typed"); },
  },
  {
    name: "ui_elements",
    description: "List the labelled native elements on screen with their positions: system popups (permission requests, alerts), native dialogs and ads. A game that draws its own UI shows nothing here: use screenshot for it.",
    inputSchema: { type: "object", properties: { device, app }, required: ["device"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      const elements = await backend.ui(target, args.app);
      if (elements.length === 0) return say("No labelled native elements on screen.");
      const round = (value: number) => Math.round(value * 1000) / 1000;
      return say(elements.map((element) =>
        `[${element.source}] ${element.type} "${element.label}" center=${round(element.x + element.w / 2)},${round(element.y + element.h / 2)} size=${round(element.w)}x${round(element.h)}`).join("\n"));
    },
  },
  {
    name: "tap_element",
    description: "Tap a native element by its label, for example \"Allow\" on a permission popup. Looks in the system UI first, then in the app.",
    inputSchema: { type: "object", properties: { device, label: { type: "string" }, app, screenshotAfterMs }, required: ["device", "label"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      return after(backend, target, args, await backend.tapLabel(target, String(args.label), args.app));
    },
  },
  {
    name: "app_install",
    description: "Install a build on the device: an .apk on Android, an .app bundle built for the simulator on Apple platforms.",
    inputSchema: { type: "object", properties: { device, path: { type: "string" } }, required: ["device", "path"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return say(await backend.install(target, String(args.path))); },
  },
  {
    name: "app_launch",
    description: "Start an app (on \"mac\": a bundle identifier or the path of an .app).",
    inputSchema: { type: "object", properties: { device, app, screenshotAfterMs }, required: ["device", "app"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return after(backend, target, args, await backend.launch(target, String(args.app))); },
  },
  {
    name: "app_stop",
    description: "Force an app to quit.",
    inputSchema: { type: "object", properties: { device, app }, required: ["device", "app"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return say(await backend.terminate(target, String(args.app))); },
  },
  {
    name: "app_reset",
    description: "Put an app back in first-launch state: its saved data and, on simulators, its permission answers are removed, so first-run popups show again. This deletes the app's data on that device.",
    inputSchema: { type: "object", properties: { device, app }, required: ["device", "app"] },
    run: async (args) => { const { device: target, backend } = await find(args.device); return say(await backend.reset(target, String(args.app))); },
  },
  {
    name: "logs",
    description: "Read recent log lines of the device, or of one app. Use filter to keep only matching lines, for example \"exception|error\".",
    inputSchema: { type: "object", properties: { device, app, seconds: { type: "number", description: "How far back to read. Default 60" },
      filter: { type: "string", description: "Case-insensitive regular expression; only matching lines are returned" },
      lines: { type: "number", description: "Keep at most this many lines (the newest). Default 200" } }, required: ["device"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      return say(await backend.logs(target, { app: args.app, seconds: args.seconds ?? 60, filter: args.filter, lines: args.lines }));
    },
  },
  {
    name: "record_start",
    description: "Start recording a video of the device screen (on \"mac\": of the app's window where it is now). One recording per device; finish it with record_stop.",
    inputSchema: { type: "object", properties: { device, app, path: { type: "string", description: "Where to save the video, without extension (Android: .webm, simulators: .mp4, mac: .mov). Default: Virtual Device MCP's cache folder" } }, required: ["device"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      const all = recordings();
      if (all[target.id]) throw new Error(`${target.name} is already recording to ${all[target.id].file}. Call record_stop first.`);
      const now = new Date(), pad = (value: number) => String(value).padStart(2, "0");
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const base = args.path ? resolve(String(args.path)) : join(cacheDir("videos"), `${target.name.replace(/[^A-Za-z0-9]+/g, "-")}-${stamp}`);
      const { file, pid } = await backend.recordStart(target, base, args.app);
      all[target.id] = { file, pid, startedAt: Date.now() };
      saveRecordings(all);
      return say(`recording ${target.name} to ${file}`);
    },
  },
  {
    name: "record_stop",
    description: "Stop the recording started by record_start and return the path of the finished video.",
    inputSchema: { type: "object", properties: { device }, required: ["device"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      const all = recordings();
      const recording = all[target.id];
      if (!recording) throw new Error(`${target.name} is not recording`);
      delete all[target.id];
      saveRecordings(all);
      await backend.recordStop(target, recording);
      if (!existsSync(recording.file) || statSync(recording.file).size === 0) throw new Error(`the recording produced no video at ${recording.file}`);
      const seconds = Math.round((Date.now() - recording.startedAt) / 1000);
      return say(`video: ${recording.file} (${(statSync(recording.file).size / 1024 / 1024).toFixed(1)} MB, about ${seconds} s)`);
    },
  },
  {
    name: "playtest",
    description: "Run a standard smoke test of an app in one call and return a report with screenshots: (optionally install and) reset it to first-launch state, launch it, press through system popups, run your steps, send it to the background and bring it back, then scan its log for exceptions and crashes. Steps are other tools' calls, for example {\"tool\":\"tap\",\"x\":0.5,\"y\":0.87} or {\"tool\":\"wait\",\"ms\":3000}; a screenshot is taken after each.",
    inputSchema: { type: "object", properties: { device, app,
      path: { type: "string", description: "A build to install first (.apk, or .app built for the simulator)" },
      fresh: { type: "boolean", description: "Reset the app to first-launch state before launching, which deletes its data on that device. Default true" },
      popups: { type: "array", items: { type: "string" }, description: "Labels to press on system popups after launch, tried in order. Default: Allow, While using the app, OK, Continue, Accept" },
      steps: { type: "array", items: { type: "object" }, description: "Actions after launch, each {\"tool\": \"tap\" | \"swipe\" | \"key\" | \"gamepad\" | \"pinch\" | \"type_text\" | \"tap_element\" | \"wait\", ...that tool's arguments}. device and app are filled in" },
      launchWaitMs: { type: "number", description: "How long to wait after launch before looking at the screen. Default 6000" },
      background: { type: "boolean", description: "Send the app to the background and bring it back at the end (Android, iOS, tvOS). Default true" },
      logFilter: { type: "string", description: "What counts as a problem in the app's log. Default: exceptions, crashes, fatal errors, ANRs and failed assertions" },
      maxSize: { type: "number", description: "Long edge of the screenshots in the report. Default 800" } }, required: ["device", "app"] },
    run: async (args) => {
      const { device: target, backend } = await find(args.device);
      const appId = String(args.app ?? "");
      if (!appId) throw new Error('"app" is required');
      const started = Date.now();
      const report: Content[] = [];
      const lines: string[] = [];
      const problems: string[] = [];
      const shotArgs = { app: appId, maxSize: args.maxSize ?? 800 };
      const note = (line: string) => { lines.push(line); report.push(...say(line)); };
      const picture = async (title: string) => {
        try { report.push(...say(`screenshot: ${title}`), await shot(backend, target, shotArgs)); }
        catch (error) { problems.push(`screenshot "${title}" failed: ${(error as Error).message}`); }
      };
      /** A step that fails is a finding, not the end of the test. */
      const attempt = async (title: string, action: () => Promise<unknown>): Promise<boolean> => {
        try { const result = await action(); note(`ok   ${title}${typeof result === "string" && result ? `: ${result}` : ""}`); return true; }
        catch (error) { note(`FAIL ${title}: ${(error as Error).message}`); problems.push(`${title}: ${(error as Error).message}`); return false; }
      };

      if (target.state !== "running") await attempt("start the device", () => backend.start(target));
      const device2 = (await find(args.device)).device;
      if (args.path) await attempt("install", () => backend.install(device2, String(args.path)));
      if (args.fresh !== false && device2.platform !== "macos") await attempt("reset to first launch", () => backend.reset(device2, appId));
      if (!(await attempt("launch", () => backend.launch(device2, appId)))) return [...say(`playtest of ${appId} on ${device2.name}: could not launch`), ...report];
      await sleep(args.launchWaitMs ?? 6000);
      await picture("after launch");

      // System popups: press the first wanted label that is on screen, look again, until none is left.
      const wanted: string[] = (Array.isArray(args.popups) ? args.popups : ["Allow", "While using the app", "OK", "Continue", "Accept"]).map(String);
      let pressed = 0;
      for (let round = 0; round < 6; round++) {
        const elements = await backend.ui(device2, appId).catch(() => []);
        const hit = wanted.find((label) => elements.some((element) => element.source === "system" && element.type !== "text" && element.label.toLowerCase() === label.toLowerCase()));
        if (!hit) break;
        if (!(await attempt(`system popup: press "${hit}"`, () => backend.tapLabel(device2, hit, appId)))) break;
        pressed++;
        await sleep(1200);
      }
      if (pressed > 0) await picture("after the system popups"); else note("ok   no system popup to press");

      const steps: Args[] = Array.isArray(args.steps) ? args.steps : [];
      for (const [index, step] of steps.entries()) {
        const name = String(step.tool ?? "");
        const title = `step ${index + 1}: ${name} ${JSON.stringify({ ...step, tool: undefined })}`;
        if (name === "wait") { await sleep(Number(step.ms ?? 1000)); note(`ok   ${title}`); }
        else if (!["tap", "swipe", "key", "gamepad", "pinch", "type_text", "tap_element"].includes(name)) { note(`FAIL ${title}: not a step tool`); problems.push(`${title}: not a step tool`); continue; }
        else {
          await attempt(title, async () => {
            const result = await callTool(name, { ...step, device: device2.id, app: step.app ?? appId, screenshotAfterMs: undefined });
            const message = result.content.map((item) => (item.type === "text" ? item.text : "")).join(" ").trim();
            if (result.isError) throw new Error(message);
            return message;
          });
          await sleep(Number(step.afterMs ?? 800));
        }
        await picture(`after step ${index + 1} (${name})`);
      }

      if (args.background !== false && ["android", "ios", "tvos"].includes(device2.platform)) {
        const away = await attempt("send to the background (home)", () => backend.key(device2, "home", appId));
        await sleep(2000);
        if (away && await attempt("bring back", () => backend.launch(device2, appId))) { await sleep(2500); await picture("after coming back from the background"); }
      } else if (args.background !== false) note(`skip background and return: not available on ${device2.platform}`);

      const seconds = Math.ceil((Date.now() - started) / 1000) + 5;
      const filter = String(args.logFilter ?? "exception|\\bcrash|\\bfatal\\b|\\bANR in\\b|assertion failed");
      const log = await backend.logs(device2, { app: appId, seconds, filter, lines: 40 })
        .then((text) => text.split("\n").map((line) => (line.length > 300 ? `${line.slice(0, 300)} ...` : line)).join("\n"), (error) => `could not read the log: ${(error as Error).message}`);
      const logLines = log === "(no log lines)" ? 0 : log.split("\n").length;
      const summary = [
        `playtest of ${appId} on ${device2.name} (${device2.platform}): ${problems.length === 0 ? "all steps ran" : `${problems.length} step(s) failed`}, ${logLines} log line(s) match /${filter}/ in ${seconds} s`,
        ...lines, "", `log lines matching /${filter}/:`, log,
      ].join("\n");
      return [...say(summary), ...report.filter((item, index) => item.type === "image" || (item.type === "text" && item.text.startsWith("screenshot:") && report[index + 1]?.type === "image"))];
    },
  },
];

export async function callTool(name: string, args: Args): Promise<{ content: Content[]; isError?: boolean }> {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) return { content: say(`unknown tool "${name}"`), isError: true };
  try {
    return { content: await tool.run(args ?? {}) };
  } catch (error) {
    return { content: say(error instanceof Error ? error.message : String(error)), isError: true };
  }
}
