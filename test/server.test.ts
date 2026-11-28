import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Sends JSON-RPC lines to the server over stdio and collects the replies by id. */
async function talk(messages: object[]): Promise<Map<number, any>> {
  const server = spawn(process.execPath, [fileURLToPath(new URL("../src/server.ts", import.meta.url))], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, any>();
  let buffer = "";
  const expected = messages.filter((message: any) => message.id !== undefined).length;
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the server did not answer in time")), 20_000);
    server.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const reply = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        replies.set(reply.id, reply);
        if (replies.size === expected) { clearTimeout(timer); resolve(); }
      }
    });
  });
  for (const message of messages) server.stdin.write(JSON.stringify(message) + "\n");
  await done.finally(() => server.kill());
  return replies;
}

test("the MCP server initializes, lists its tools and reports tool errors", async () => {
  // The failing call must not depend on the machine: listing real devices (simctl, adb) can take longer than the
  // test allows on a cold CI runner, so the call fails before any device is looked up.
  const replies = await talk([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tap", arguments: { x: 0.5, y: 0.5 } } },
    { jsonrpc: "2.0", id: 4, method: "nope" },
  ]);
  assert.equal(replies.get(1).result.serverInfo.name, "virtual-device-mcp");
  assert.deepEqual(replies.get(1).result.capabilities, { tools: {} });
  const names = replies.get(2).result.tools.map((tool: any) => tool.name);
  for (const name of ["devices", "device_start", "device_stop", "screenshot", "tap", "swipe", "key", "ui_elements", "tap_element", "app_launch", "app_reset", "logs"]) {
    assert.ok(names.includes(name), `missing tool ${name}`);
  }
  for (const tool of replies.get(2).result.tools) assert.equal(tool.inputSchema.type, "object");
  assert.equal(replies.get(3).result.isError, true);
  assert.match(replies.get(3).result.content[0].text, /"device" is required/);
  assert.equal(replies.get(4).error.code, -32601);
});
