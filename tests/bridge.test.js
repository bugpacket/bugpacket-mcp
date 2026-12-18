// BugPacket MCP bridge tests (plain Node, no dependencies).
// Run: node tests/bridge.test.js
"use strict";

const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createBridge, tokenMatches } = require("../src/server");
const { EvidenceStore } = require("../src/store");
const { createMcpHandler } = require("../src/mcp");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function samplePackage(overrides = {}) {
  return {
    kind: "bugpacket-evidence",
    version: 1,
    source: "send-to-agent",
    capturedAt: new Date().toISOString(),
    markdown: "## Bug report: Pay fails\n\n1. Click Pay\n",
    metadata: {
      title: "Checkout",
      url: "https://shop.example.com/checkout",
      report: { title: "Pay fails", steps: "", expected: "", actual: "" },
      counts: { console: 1, network: 1, steps: 2, consoleErrors: 1, failedRequests: 1 },
      console: [{ t: Date.now(), level: "error", message: "boom" }],
      network: [],
      steps: [
        { t: Date.now(), kind: "navigation", url: "https://shop.example.com/checkout" },
        { t: Date.now(), kind: "click", label: 'Clicked button#pay "Pay now"' },
      ],
    },
    screenshot: {
      mimeType: "image/png",
      dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
      bytes: 4,
    },
    screenshotOmittedReason: "",
    ...overrides,
  };
}

// Minimal WS client using Node's global WebSocket.
function wsConnect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages = [];
    const waiters = [];
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    });
    ws.addEventListener("open", () =>
      resolve({
        ws,
        messages,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, timeout = 5000) =>
          new Promise((res, rej) => {
            const found = messages.find(pred);
            if (found) return res(found);
            const timer = setTimeout(() => rej(new Error("ws waitFor timeout")), timeout);
            waiters.push({
              pred,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              },
            });
          }),
        closed: new Promise((res) =>
          ws.addEventListener("close", (e) => res(e.code))
        ),
      })
    );
    ws.addEventListener("error", () => reject(new Error("ws connect error")));
  });
}

(async () => {
  await test("tokenMatches is exact", () => {
    assert.strictEqual(tokenMatches("abc", "abc"), true);
    assert.strictEqual(tokenMatches("abc", "abd"), false);
    assert.strictEqual(tokenMatches("", "abc"), false);
    assert.strictEqual(tokenMatches(undefined, "abc"), false);
  });

  await test("store persists, prunes to last 10, summarizes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugpacket-store-"));
    const store = new EvidenceStore(dir, 10);
    for (let i = 0; i < 12; i++) {
      store.add(`pkg-${i}`, samplePackage({ markdown: `# bug ${i}` }));
    }
    assert.strictEqual(store.list().length, 10);
    assert.strictEqual(store.latest().id, "pkg-11");
    assert.strictEqual(store.list()[0].id, "pkg-11");
    assert.strictEqual(store.get("pkg-0"), null, "oldest pruned");
    assert.ok(!fs.existsSync(path.join(dir, "pkg-0.json")));
    assert.ok(fs.existsSync(path.join(dir, "pkg-11.json")));
    assert.ok(fs.existsSync(path.join(dir, "pkg-11.png")));
    const summary = store.summarize(store.latest());
    assert.strictEqual(summary.title, "Pay fails");
    assert.strictEqual(summary.counts.steps, 2);
    // Reload from disk reconstructs screenshot.
    const reloaded = new EvidenceStore(dir, 10);
    assert.strictEqual(reloaded.latest().id, "pkg-11");
    assert.ok(reloaded.latest().package.screenshot.dataBase64);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test("MCP handler tools/list, call, errors", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugpacket-mcp-"));
    const store = new EvidenceStore(dir);
    const mcp = createMcpHandler(store);

    const init = mcp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-01-01" },
    });
    assert.strictEqual(init.result.protocolVersion, "2025-01-01");
    assert.strictEqual(init.result.serverInfo.name, "bugpacket-mcp");
    assert.strictEqual(
      mcp.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }),
      null
    );
    const tools = mcp.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepStrictEqual(
      tools.result.tools.map((t) => t.name),
      ["get_latest_evidence", "list_evidence", "get_evidence_bundle_info"]
    );
    const empty = mcp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_latest_evidence", arguments: {} },
    });
    assert.strictEqual(empty.result.isError, true);

    store.add("abc-1", samplePackage());
    const latest = mcp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_latest_evidence", arguments: {} },
    });
    assert.strictEqual(latest.result.isError, false);
    assert.ok(latest.result.content[0].text.includes("Pay fails"));
    assert.ok(latest.result.content[1].text.includes('"steps"'));
    assert.strictEqual(latest.result.content[2].type, "image");

    const info = mcp.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_evidence_bundle_info", arguments: { id: "abc-1" } },
    });
    assert.ok(info.result.content[0].text.includes('"abc-1"'));
    const unknown = mcp.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    assert.strictEqual(unknown.result.isError, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await test("bridge rejects wrong token, accepts evidence, acks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugpacket-bridge-"));
    const bridge = createBridge({ port: 0, token: "test-token-123", dataDir: dir });
    const port = await bridge.listen();
    try {
      // Wrong token -> unauthorized error + close 4401.
      const bad = await wsConnect(port);
      bad.send({ type: "hello", token: "wrong", client: "BugPacket" });
      const errMsg = await bad.waitFor((m) => m.type === "error");
      assert.strictEqual(errMsg.code, "unauthorized");
      assert.strictEqual(await bad.closed, 4401);
      assert.strictEqual(bridge.store.list().length, 0);

      // Evidence before hello is rejected too.
      const early = await wsConnect(port);
      early.send({ type: "evidence", id: "x1", package: samplePackage() });
      const earlyErr = await early.waitFor((m) => m.type === "error");
      assert.strictEqual(earlyErr.code, "unauthorized");
      await early.closed;

      // Correct token -> hello-ok, ping/pong, evidence ack + stored.
      const good = await wsConnect(port);
      good.send({ type: "hello", token: "test-token-123", client: "BugPacket", version: "0.4.0" });
      const ok = await good.waitFor((m) => m.type === "hello-ok");
      assert.strictEqual(ok.server, "bugpacket-mcp");
      good.send({ type: "ping", t: 42 });
      const pong = await good.waitFor((m) => m.type === "pong");
      assert.strictEqual(pong.t, 42);
      good.send({ type: "evidence", id: "ev-1", package: samplePackage() });
      const ack = await good.waitFor((m) => m.type === "evidence-ack");
      assert.strictEqual(ack.id, "ev-1");
      assert.strictEqual(bridge.store.latest().id, "ev-1");
      // Bad package shape rejected, not stored.
      good.send({ type: "evidence", id: "ev-2", package: { nope: true } });
      const badPkg = await good.waitFor((m) => m.code === "bad-package");
      assert.ok(badPkg);
      assert.strictEqual(bridge.store.list().length, 1);
      good.ws.close();
      await sleep(50);
    } finally {
      await bridge.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await test("stdio MCP server end-to-end (spawn, push, tools/call)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bugpacket-stdio-"));
    const port = 47899;
    const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
      env: {
        ...process.env,
        BUGPACKET_PORT: String(port),
        BUGPACKET_TOKEN: "stdio-token",
        BUGPACKET_DATA_DIR: dir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const lines = [];
    const lineWaiters = [];
    let buffer = "";
    child.stdout.on("data", (d) => {
      buffer += d;
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        lines.push(msg);
        for (let i = lineWaiters.length - 1; i >= 0; i--) {
          if (lineWaiters[i].id === msg.id) {
            lineWaiters[i].resolve(msg);
            lineWaiters.splice(i, 1);
          }
        }
      }
    });
    const rpc = (id, method, params) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`rpc ${method} timeout; stderr=${stderr}`)),
          8000
        );
        lineWaiters.push({
          id,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      // Wait for the WS listener banner.
      const deadline = Date.now() + 8000;
      while (!stderr.includes("Listening") && Date.now() < deadline) await sleep(50);
      assert.ok(stderr.includes("Listening"), stderr);
      assert.ok(stderr.includes("Pairing token: stdio-token"), stderr);

      const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
      assert.strictEqual(init.result.serverInfo.name, "bugpacket-mcp");
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
      );

      // Push evidence over WS like the extension does.
      const client = await wsConnect(port);
      client.send({ type: "hello", token: "stdio-token", client: "BugPacket" });
      await client.waitFor((m) => m.type === "hello-ok");
      client.send({ type: "evidence", id: "stdio-1", package: samplePackage() });
      await client.waitFor((m) => m.type === "evidence-ack");
      client.ws.close();

      const latest = await rpc(2, "tools/call", {
        name: "get_latest_evidence",
        arguments: {},
      });
      assert.strictEqual(latest.result.isError, false);
      assert.ok(latest.result.content[0].text.includes("Pay fails"));
      const list = await rpc(3, "tools/call", { name: "list_evidence", arguments: {} });
      assert.ok(list.result.content[0].text.includes("stdio-1"));
    } finally {
      child.stdin.end();
      await Promise.race([
        new Promise((r) => child.on("exit", r)),
        sleep(3000).then(() => child.kill("SIGKILL")),
      ]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} tests passed${process.exitCode ? " (with failures)" : ""}`);
})();
