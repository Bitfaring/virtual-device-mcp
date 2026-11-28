import { test } from "node:test";
import assert from "node:assert/strict";
import { androidKeycode, parseUiDump } from "../src/android.ts";
import { clamp01, filterLines } from "../src/types.ts";

test("androidKeycode maps names, letters and raw keycodes", () => {
  assert.equal(androidKeycode("left"), "KEYCODE_DPAD_LEFT");
  assert.equal(androidKeycode("Back"), "KEYCODE_BACK");
  assert.equal(androidKeycode("p"), "KEYCODE_P");
  assert.equal(androidKeycode("7"), "KEYCODE_7");
  assert.equal(androidKeycode("keycode_camera"), "KEYCODE_CAMERA");
  assert.throws(() => androidKeycode("warp"), /unknown key/);
});

test("parseUiDump keeps labelled nodes and normalizes their bounds", () => {
  const xml = `<?xml version='1.0'?><hierarchy rotation="0">
    <node index="0" text="" class="android.widget.FrameLayout" package="com.game" content-desc="" clickable="false" bounds="[0,0][1080,2400]">
      <node text="Allow" class="android.widget.Button" package="com.google.android.permissioncontroller" content-desc="" clickable="true" bounds="[540,1200][1080,1440]" />
      <node text="" class="android.widget.ImageView" package="com.game" content-desc="Close &amp; skip" clickable="false" bounds="[0,0][108,240]" />
      <node text="Hidden" class="android.widget.TextView" package="com.game" content-desc="" clickable="false" bounds="[0,0][0,0]" />
    </node></hierarchy>`;
  const elements = parseUiDump(xml, 1080, 2400);
  assert.equal(elements.length, 2);
  assert.deepEqual(elements[0], { label: "Allow", type: "Button (clickable)", x: 0.5, y: 0.5, w: 0.5, h: 0.1, source: "system" });
  assert.equal(elements[1].label, "Close & skip");
  assert.equal(elements[1].source, "app");
});

test("clamp01 rejects positions outside the screenshot", () => {
  assert.equal(clamp01(0.25, "x"), 0.25);
  assert.throws(() => clamp01(540, "x"), /between 0 and 1/);
  assert.throws(() => clamp01(Number.NaN, "y"), /between 0 and 1/);
});

test("filterLines filters and keeps the newest lines", () => {
  const log = ["a info", "b Exception one", "c info", "d exception two", "e EXCEPTION three"].join("\n");
  assert.equal(filterLines(log, { filter: "exception" }), "b Exception one\nd exception two\ne EXCEPTION three");
  assert.match(filterLines(log, { lines: 2 }), /3 earlier lines dropped[\s\S]*d exception two\ne EXCEPTION three$/);
  assert.equal(filterLines("", {}), "(no log lines)");
});

test("two-finger frames spread, pinch and rotate around the centre", async () => {
  const { twoFingerFrames } = await import("../src/types.ts");
  const distance = (frame: Array<{ x: number; y: number }>) => Math.hypot((frame[1].x - frame[0].x) * 1000, (frame[1].y - frame[0].y) * 2000);
  const spread = twoFingerFrames(0.5, 0.5, 2, 0, 10, 1000, 2000);
  assert.equal(spread.length, 11);
  assert.ok(Math.abs(distance(spread[10]) / distance(spread[0]) - 2) < 0.01);
  const pinch = twoFingerFrames(0.5, 0.5, 0.5, 0, 10, 1000, 2000);
  assert.ok(Math.abs(distance(pinch[10]) / distance(pinch[0]) - 0.5) < 0.01);
  // A quarter turn puts the fingers above and below the centre instead of left and right.
  const turned = twoFingerFrames(0.5, 0.5, 1.0001, 90, 10, 1000, 2000);
  assert.ok(Math.abs(turned[10][0].x - 0.5) < 0.001 && turned[10][0].y < 0.5 && turned[10][1].y > 0.5);
  assert.throws(() => twoFingerFrames(0.5, 0.5, 0, 0, 10, 1000, 2000));
});
