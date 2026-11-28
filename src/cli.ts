#!/usr/bin/env node
// The virtual-device-mcp command. `virtual-device-mcp mcp` is the MCP server (stdio); any other first word is a tool to call once,
// for scripts and for trying things by hand:
//   virtual-device-mcp devices
//   virtual-device-mcp tap device=<id> x=0.5 y=0.87 screenshotAfterMs=800
// Images are written to the current directory (or --out <file>).
import { writeFileSync } from "node:fs";
import { callTool, tools } from "./tools.ts";

const [name, ...rest] = process.argv.slice(2);
if (!name || name === "help" || name === "--help") {
  console.log("usage: virtual-device-mcp mcp                                     run the MCP server on stdio");
  console.log("       virtual-device-mcp <tool> [key=value ...] [--out file.png]  call one tool\n");
  for (const tool of tools) console.log(`  ${tool.name.padEnd(14)} ${tool.description.split(". ")[0]}`);
  process.exit(name ? 0 : 1);
}

if (name === "mcp") await import("./server.ts");
else await callOnce();

async function callOnce(): Promise<never> {
  const args: Record<string, unknown> = {};
  let out = "";
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === "--out") { out = rest[++index] ?? ""; continue; }
    const split = rest[index].indexOf("=");
    if (split < 0) { console.error(`expected key=value, got "${rest[index]}"`); process.exit(1); }
    const [key, value] = [rest[index].slice(0, split), rest[index].slice(split + 1)];
    // Numbers and booleans are passed as such, except for values that are text by nature.
    // A value that starts with [ or { is JSON (a list of steps, for example).
    args[key] = ["text", "label", "app", "device", "key", "path", "filter", "buttons"].includes(key) ? value
      : /^[[{]/.test(value) ? JSON.parse(value)
      : value === "true" ? true : value === "false" ? false : value !== "" && !Number.isNaN(Number(value)) ? Number(value) : value;
  }

  const result = await callTool(name, args);
  const images = result.content.filter((item) => item.type === "image").length;
  let image = 0;
  for (const item of result.content) {
    if (item.type === "text") console.log(item.text);
    else {
      // Several images (playtest): name.png becomes name-1.png, name-2.png, ...
      const base = out || `virtual-device-mcp-${name}.png`;
      const file = images > 1 ? base.replace(/(\.[A-Za-z0-9]+)?$/, (extension) => `-${++image}${extension || ".png"}`) : base;
      writeFileSync(file, Buffer.from(item.data, "base64"));
      console.log(`image: ${file}`);
    }
  }
  process.exit(result.isError ? 1 : 0);
}
