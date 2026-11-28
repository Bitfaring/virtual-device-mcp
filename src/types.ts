export type Platform = "android" | "ios" | "tvos" | "visionos" | "macos";

export interface Device {
  /** AVD name (Android), simulator UDID (Apple) or "mac". */
  id: string;
  name: string;
  platform: Platform;
  state: "running" | "stopped";
  detail?: string;
}

/** A labelled element on screen. The frame is normalized to the screenshot: 0..1 from the top left corner. */
export interface UiElement {
  label: string;
  type: string;
  x: number; y: number; w: number; h: number;
  source: "system" | "app";
}

export interface LogOptions { app?: string; seconds?: number; filter?: string; lines?: number }

/** One way of driving a family of virtual devices. All coordinates are normalized to the screenshot (0..1). */
export interface Backend {
  list(): Promise<Device[]>;
  start(device: Device): Promise<string>;
  stop(device: Device): Promise<string>;
  screenshot(device: Device, app?: string): Promise<Buffer>;
  tap(device: Device, x: number, y: number, holdMs: number, app?: string): Promise<void>;
  swipe(device: Device, x1: number, y1: number, x2: number, y2: number, durationMs: number, app?: string): Promise<void>;
  key(device: Device, key: string, app?: string): Promise<void>;
  text(device: Device, value: string, app?: string): Promise<void>;
  ui(device: Device, app?: string): Promise<UiElement[]>;
  tapLabel(device: Device, label: string, app?: string): Promise<string>;
  install(device: Device, path: string): Promise<string>;
  launch(device: Device, app: string): Promise<string>;
  terminate(device: Device, app: string): Promise<string>;
  reset(device: Device, app: string): Promise<string>;
  logs(device: Device, options: LogOptions): Promise<string>;
  /** Presses buttons of a virtual game controller, one after another. Only simulators have one. */
  gamepad?(device: Device, buttons: string[], holdMs: number): Promise<void>;
  /** Two fingers around a centre: scale > 1 spreads them, < 1 pinches them; rotateDeg turns them. Touch screens only. */
  pinch?(device: Device, x: number, y: number, scale: number, rotateDeg: number, durationMs: number, app?: string): Promise<string>;
  /** Starts recording the screen into `file` (without extension); resolves with the final path and the recorder's pid, if it has one. */
  recordStart(device: Device, file: string, app?: string): Promise<{ file: string; pid?: number }>;
  /** Stops the recording started by recordStart and resolves once the video file is complete. */
  recordStop(device: Device, recording: Recording): Promise<void>;
}

/** A recording in progress. It is kept on disk, so it survives between tool calls and server restarts. */
export interface Recording { file: string; pid?: number; startedAt: number }

export function clamp01(value: number, name: string): number {
  if (typeof value !== "number" || Number.isNaN(value) || value < 0 || value > 1) {
    throw new Error(`${name} must be a number between 0 and 1 (a fraction of the screenshot), got ${value}`);
  }
  return value;
}

export function filterLines(output: string, options: LogOptions): string {
  let lines = output.split("\n");
  if (options.filter) {
    const pattern = new RegExp(options.filter, "i");
    lines = lines.filter((line) => pattern.test(line));
  }
  const max = options.lines ?? 200;
  if (lines.length > max) lines = [`... ${lines.length - max} earlier lines dropped ...`, ...lines.slice(-max)];
  return lines.join("\n").trim() || "(no log lines)";
}

/**
 * The path of two fingers for a pinch / spread / rotation around a centre, as fractions of a width x height screen.
 * The fingers start opposite each other, move from the start distance to start * scale and turn by rotateDeg.
 */
export function twoFingerFrames(x: number, y: number, scale: number, rotateDeg: number, steps: number, width: number, height: number): Array<[{ x: number; y: number }, { x: number; y: number }]> {
  if (!(scale > 0)) throw new Error(`scale must be greater than 0, got ${scale}`);
  const short = Math.min(width, height);
  // Radii in pixels: the smaller end of the gesture is 8% of the short edge, the larger at most 45%.
  const small = 0.08 * short, large = Math.min(0.45 * short, small * Math.max(scale, 1 / scale));
  const [from, to] = scale >= 1 ? [small, large] : [large, small];
  const clamp = (value: number) => Math.min(0.999, Math.max(0.001, value));
  const frames: Array<[{ x: number; y: number }, { x: number; y: number }]> = [];
  for (let step = 0; step <= steps; step++) {
    const progress = step / steps, radius = from + (to - from) * progress, angle = (rotateDeg * progress * Math.PI) / 180;
    const dx = (Math.cos(angle) * radius) / width, dy = (Math.sin(angle) * radius) / height;
    frames.push([{ x: clamp(x - dx), y: clamp(y - dy) }, { x: clamp(x + dx), y: clamp(y + dy) }]);
  }
  return frames;
}
