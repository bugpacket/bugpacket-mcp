#!/usr/bin/env node
// BugPacket MCP bridge.
//
// Two local-only servers in one process:
//   1. WebSocket on ws://127.0.0.1:<port> — the BugPacket Chrome
//      extension connects out to here (extensions can't listen) and
//      pushes evidence packages after pairing with a token.
//   2. MCP over stdio — a local AI agent (Claude Code, Cursor, …) reads
//      the latest evidence with get_latest_evidence / list_evidence /
//      get_evidence_bundle_info. Read-only: the agent cannot trigger
//      captures or change anything in the browser.
//
// stdout is reserved for MCP JSON-RPC. Pairing info goes to stderr.
//
// Env:
//   BUGPACKET_PORT      WebSocket port (default 47821)
//   BUGPACKET_TOKEN     pairing token (default: generated, printed once)
//   BUGPACKET_DATA_DIR  evidence storage (default ~/.bugpacket/evidence)
"use strict";

const crypto = require("node:crypto");
const readline = require("node:readline");
const { createWsServer } = require("./ws-server");
const { EvidenceStore, defaultDataDir } = require("./store");
const { createMcpHandler } = require("./mcp");

const DEFAULT_PORT = 47821;
const HELLO_TIMEOUT_MS = 5000;

function isLoopback(address) {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function tokenMatches(provided, expected) {
  const a = crypto.createHash("sha256").update(String(provided || "")).digest();
  const b = crypto.createHash("sha256").update(String(expected || "")).digest();
  return crypto.timingSafeEqual(a, b);
}

function validEvidencePackage(pkg) {
  return (
    pkg &&
    typeof pkg === "object" &&
    pkg.kind === "bugpacket-evidence" &&
    typeof pkg.markdown === "string" &&
    pkg.metadata &&
    typeof pkg.metadata === "object"
  );
}

function createBridge({ port, token, dataDir, log = () => {} } = {}) {
  const store = new EvidenceStore(dataDir || defaultDataDir());
  const mcp = createMcpHandler(store);
  const clients = new Set();

  const wsServer = createWsServer((conn) => {
    if (!isLoopback(conn.remoteAddress)) {
      conn.close(4403, "loopback only");
      return;
    }
    let authed = false;
    const helloTimer = setTimeout(() => {
      if (!authed) conn.close(4401, "pairing timeout");
    }, HELLO_TIMEOUT_MS);

    conn.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        conn.sendJson({ type: "error", code: "bad-json" });
        return;
      }
      if (!authed) {
        if (msg.type === "hello" && tokenMatches(msg.token, token)) {
          authed = true;
          clearTimeout(helloTimer);
          clients.add(conn);
          conn.sendJson({ type: "hello-ok", server: "bugpacket-mcp" });
          log(`Extension paired (${msg.client || "unknown"} ${msg.version || ""})`);
        } else {
          conn.sendJson({ type: "error", code: "unauthorized" });
          conn.close(4401, "unauthorized");
          log("Rejected connection with wrong pairing token.");
        }
        return;
      }
      if (msg.type === "ping") {
        conn.sendJson({ type: "pong", t: msg.t || null });
        return;
      }
      if (msg.type === "evidence") {
        if (!validEvidencePackage(msg.package)) {
          conn.sendJson({ type: "error", code: "bad-package", id: msg.id || null });
          return;
        }
        const entry = store.add(msg.id, msg.package);
        conn.sendJson({ type: "evidence-ack", id: msg.id, storedId: entry.id });
        log(
          `Evidence received: ${entry.id} ` +
            `(${msg.package.metadata?.counts?.steps ?? "?"} steps, ` +
            `screenshot ${msg.package.screenshot ? "included" : "omitted"})`
        );
        return;
      }
      conn.sendJson({ type: "error", code: "unknown-message" });
    });

    conn.on("close", () => {
      clearTimeout(helloTimer);
      clients.delete(conn);
    });
  });

  return {
    store,
    mcp,
    wsServer,
    listen() {
      return new Promise((resolve, reject) => {
        wsServer.once("error", reject);
        // Loopback only — never reachable from the network.
        wsServer.listen(port, "127.0.0.1", () => {
          wsServer.removeListener("error", reject);
          resolve(wsServer.address().port);
        });
      });
    },
    close() {
      for (const conn of clients) conn.close(1001, "bridge shutting down");
      return new Promise((resolve) => wsServer.close(() => resolve()));
    },
  };
}

async function main() {
  const port = Number(process.env.BUGPACKET_PORT) || DEFAULT_PORT;
  const token =
    process.env.BUGPACKET_TOKEN || crypto.randomBytes(18).toString("hex");
  const log = (line) => process.stderr.write(`[bugpacket-mcp] ${line}\n`);
  const bridge = createBridge({ port, token, log });
  const actualPort = await bridge.listen();

  log(`Listening for the BugPacket extension on ws://127.0.0.1:${actualPort}`);
  log(`Pairing token: ${token}`);
  log("In Chrome: BugPacket popup -> Agent bridge settings -> paste token -> Connect.");
  log(`Evidence stored in ${bridge.store.dataDir} (last 10, local only).`);
  log("MCP tools: get_latest_evidence, list_evidence, get_evidence_bundle_info");

  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const response = bridge.mcp.handleMessage(msg);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  });
  rl.on("close", async () => {
    await bridge.close();
    process.exit(0);
  });
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[bugpacket-mcp] Fatal: ${err.message || err}\n`);
    process.exit(1);
  });
}

module.exports = { createBridge, tokenMatches, validEvidencePackage, DEFAULT_PORT };
