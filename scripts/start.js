#!/usr/bin/env node
// Cross-platform Electron launcher for OpenCluely.
//
// The previous start scripts used `env -u ELECTRON_RUN_AS_NODE electron .`,
// which only exists on Unix shells. On Windows `env` is not a command, so
// `npm start` failed immediately — no app window and no logs ever appeared.
// This launcher unsets ELECTRON_RUN_AS_NODE on every platform, resolves the
// Electron binary straight from node_modules (no PATH/shim dependency), and
// forwards any extra CLI flags (used by `npm run dev`).
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");

// Electron must run as the app runtime, never as a bare Node REPL, even when
// the parent environment (CI, other Electron-hosted tools) set this variable.
delete process.env.ELECTRON_RUN_AS_NODE;

const electronDist = path.join(__dirname, "..", "node_modules", "electron", "dist");
const electronBin =
  process.platform === "win32"
    ? path.join(electronDist, "electron.exe")
    : path.join(electronDist, "electron");

if (!fs.existsSync(electronBin)) {
  console.error(`[start] Electron binary not found at:\n  ${electronBin}`);
  console.error("[start] Run `npm install` to download it, then retry `npm start`.");
  process.exit(1);
}

const extraArgs = process.argv.slice(2);
const child = spawn(electronBin, [".", ...extraArgs], {
  stdio: "inherit",
  windowsHide: false,
  env: process.env,
});

child.on("error", (err) => {
  console.error(`[start] Failed to launch Electron: ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code == null ? 0 : code);
});
