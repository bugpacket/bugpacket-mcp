// MCP stdio handler (JSON-RPC 2.0), read-only tools over the store.
//
// Implemented directly instead of depending on an SDK: the surface we
// need is initialize + tools/list + tools/call + ping. stdout carries
// JSON-RPC only; all human-facing output goes to stderr.
"use strict";

const MAX_IMAGE_BASE64_CHARS = 4 * 1024 * 1024;

const TOOLS = [
  {
    name: "get_latest_evidence",
    description:
      "Get the most recent BugPacket evidence package sent from the Chrome " +
      "extension: issue Markdown, metadata (report, environment, console/" +
      "network logs, recorded steps), and the screenshot image when included.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_evidence",
    description:
      "List evidence packages held by the bridge (newest first, last 10): " +
      "id, received/captured times, title, URL, log/step counts, screenshot info.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_evidence_bundle_info",
    description:
      "Get summary info for one evidence package (latest when id is omitted) " +
      "without the full Markdown/logs: title, URL, counts, screenshot size.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Evidence id from list_evidence" },
      },
      additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function createMcpHandler(store) {
  function callTool(name, args = {}) {
    if (name === "list_evidence") {
      return textResult(JSON.stringify(store.list(), null, 2));
    }
    if (name === "get_evidence_bundle_info") {
      const entry = store.get(args.id);
      if (!entry) {
        return textResult(
          "No evidence package found. Open BugPacket in Chrome, connect " +
            "the agent bridge, and use \"Send evidence to agent\" (or export " +
            "a bundle) first.",
          true
        );
      }
      return textResult(JSON.stringify(store.summarize(entry), null, 2));
    }
    if (name === "get_latest_evidence") {
      const entry = store.latest();
      if (!entry) {
        return textResult(
          "No evidence received yet. Open BugPacket in Chrome, connect " +
            "the agent bridge, reproduce the bug with evidence mode on, " +
            "then use \"Send evidence to agent\".",
          true
        );
      }
      const pkg = entry.package;
      const content = [
        { type: "text", text: pkg.markdown || "(no markdown in package)" },
        {
          type: "text",
          text:
            "Evidence metadata (JSON):\n" +
            JSON.stringify(
              {
                id: entry.id,
                receivedAt: entry.receivedAt,
                capturedAt: pkg.capturedAt,
                source: pkg.source,
                screenshotOmittedReason: pkg.screenshotOmittedReason || "",
                metadata: pkg.metadata,
              },
              null,
              2
            ),
        },
      ];
      const shot = pkg.screenshot;
      if (shot?.dataBase64 && shot.dataBase64.length <= MAX_IMAGE_BASE64_CHARS) {
        content.push({
          type: "image",
          data: shot.dataBase64,
          mimeType: shot.mimeType || "image/png",
        });
      } else if (shot?.dataBase64) {
        content.push({
          type: "text",
          text: "Screenshot omitted from this response (too large); it is stored with the evidence package on disk.",
        });
      }
      return { content, isError: false };
    }
    return textResult(`Unknown tool: ${name}`, true);
  }

  // Returns a JSON-RPC response object, or null for notifications.
  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return null;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const replyError = (code, message) => ({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });

    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "bugpacket-mcp", version: "0.1.0" },
        });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return isNotification ? null : reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        if (isNotification) return null;
        try {
          return reply(callTool(params?.name, params?.arguments || {}));
        } catch (err) {
          return reply(textResult(`Tool failed: ${err.message || err}`, true));
        }
      }
      default:
        return isNotification
          ? null
          : replyError(-32601, `Method not found: ${method}`);
    }
  }

  return { handleMessage, callTool, TOOLS };
}

module.exports = { createMcpHandler, TOOLS };
