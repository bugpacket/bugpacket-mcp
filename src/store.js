// Evidence store: last N packages, in memory + on disk.
//
// On disk each package is <id>.json (markdown + metadata, screenshot
// stripped) plus <id>.png when a screenshot was included, so the JSON
// stays small and greppable. The data directory defaults to
// ~/.bugpacket/evidence and can be overridden with BUGPACKET_DATA_DIR.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const MAX_PACKAGES = 10;

function defaultDataDir() {
  return (
    process.env.BUGPACKET_DATA_DIR ||
    path.join(os.homedir(), ".bugpacket", "evidence")
  );
}

function sanitizeId(id) {
  const clean = String(id || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "")
    .slice(0, 64);
  return clean || crypto.randomBytes(6).toString("hex");
}

class EvidenceStore {
  constructor(dataDir = defaultDataDir(), maxPackages = MAX_PACKAGES) {
    this.dataDir = dataDir;
    this.maxPackages = maxPackages;
    this.packages = []; // newest last; full package objects incl. screenshot
    this.lastReceivedMs = 0;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.loadFromDisk();
  }

  loadFromDisk() {
    let files = [];
    try {
      files = fs
        .readdirSync(this.dataDir)
        .filter((f) => f.endsWith(".json"))
        .sort();
    } catch {
      return;
    }
    for (const file of files) {
      try {
        const stored = JSON.parse(
          fs.readFileSync(path.join(this.dataDir, file), "utf8")
        );
        if (stored.screenshotFile) {
          const pngPath = path.join(this.dataDir, stored.screenshotFile);
          if (fs.existsSync(pngPath)) {
            const data = fs.readFileSync(pngPath);
            stored.package.screenshot = {
              mimeType: "image/png",
              dataBase64: data.toString("base64"),
              bytes: data.length,
            };
          }
        }
        this.packages.push(stored);
      } catch {
        /* skip corrupt entries */
      }
    }
    this.packages.sort((a, b) =>
      String(a.receivedAt).localeCompare(String(b.receivedAt))
    );
    const last = this.packages[this.packages.length - 1];
    this.lastReceivedMs = last ? Date.parse(last.receivedAt) || 0 : 0;
    this.prune();
  }

  add(id, pkg) {
    let cleanId = sanitizeId(id);
    if (this.packages.some((p) => p.id === cleanId)) {
      cleanId = `${cleanId}-${crypto.randomBytes(3).toString("hex")}`;
    }
    // Strictly increasing receivedAt so ordering survives reload even
    // when several packages land within the same millisecond.
    const nowMs = Math.max(Date.now(), this.lastReceivedMs + 1);
    this.lastReceivedMs = nowMs;
    const entry = {
      id: cleanId,
      receivedAt: new Date(nowMs).toISOString(),
      package: pkg,
    };
    this.packages.push(entry);
    this.persist(entry);
    this.prune();
    return entry;
  }

  persist(entry) {
    try {
      const { screenshot, ...rest } = entry.package;
      let screenshotFile = null;
      if (screenshot?.dataBase64) {
        screenshotFile = `${entry.id}.png`;
        fs.writeFileSync(
          path.join(this.dataDir, screenshotFile),
          Buffer.from(screenshot.dataBase64, "base64")
        );
      }
      const stored = {
        id: entry.id,
        receivedAt: entry.receivedAt,
        screenshotFile,
        package: {
          ...rest,
          screenshot: screenshot
            ? { mimeType: screenshot.mimeType, bytes: screenshot.bytes }
            : null,
        },
      };
      fs.writeFileSync(
        path.join(this.dataDir, `${entry.id}.json`),
        JSON.stringify(stored, null, 2) + "\n"
      );
    } catch {
      /* disk persistence is best-effort; memory copy still serves MCP */
    }
  }

  prune() {
    while (this.packages.length > this.maxPackages) {
      const removed = this.packages.shift();
      for (const ext of [".json", ".png"]) {
        try {
          fs.unlinkSync(path.join(this.dataDir, `${removed.id}${ext}`));
        } catch {
          /* ignore */
        }
      }
    }
  }

  latest() {
    return this.packages[this.packages.length - 1] || null;
  }

  get(id) {
    if (!id) return this.latest();
    return this.packages.find((p) => p.id === sanitizeId(id)) || null;
  }

  summarize(entry) {
    const pkg = entry.package || {};
    const meta = pkg.metadata || {};
    return {
      id: entry.id,
      receivedAt: entry.receivedAt,
      capturedAt: pkg.capturedAt || null,
      source: pkg.source || null,
      title: meta.report?.title || meta.title || "",
      url: meta.url || "",
      counts: meta.counts || null,
      screenshot: pkg.screenshot
        ? { mimeType: pkg.screenshot.mimeType, bytes: pkg.screenshot.bytes }
        : null,
      screenshotOmittedReason: pkg.screenshotOmittedReason || "",
    };
  }

  list() {
    return [...this.packages].reverse().map((entry) => this.summarize(entry));
  }
}

module.exports = { EvidenceStore, defaultDataDir, sanitizeId, MAX_PACKAGES };
