#!/usr/bin/env node
// Virtual Device MCP server: JSON-RPC 2.0 over stdio, one message per line.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { callTool, tools } from "./tools.ts";

// package.json sits one level up from both src/ and dist/.
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");

async function handle(message: any): Promise<void> {
  const { id, method, params } = message;
  const reply = (result: object) => { if (id !== undefined) send({ jsonrpc: "2.0", id, result }); };
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "virtual-device-mcp", version },
        instructions: "Drive games and apps on virtual devices. Call devices first, then screenshot to see the screen; tap and swipe take positions as fractions (0..1) of that screenshot. System popups: ui_elements and tap_element.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call":
      return reply(await callTool(params?.name, params?.arguments ?? {}));
    default:
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

// Tool calls run one after another: two touches on the same device must not interleave.
let queue = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let message: any;
  try { message = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
  queue = queue.then(() => handle(message)).catch((error) => {
    if (message?.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(error?.message ?? error) } });
  });
});
