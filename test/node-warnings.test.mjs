import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installNodeWarningFilter, isSuppressedNodeWarning } from "../dist/node-warnings.js";

const entryPath = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
const chainUrl = new URL("../dist/gamma/chain.js", import.meta.url).href;
const warningsUrl = new URL("../dist/node-warnings.js", import.meta.url).href;

const UNDICI_H2_WS_MSG = "WebSocket over HTTP2 is experimental, and subject to change.";

test("isSuppressedNodeWarning matches only the WebSocket-over-HTTP2 ExperimentalWarning", () => {
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, "ExperimentalWarning"), true);
  assert.equal(isSuppressedNodeWarning("WebSocket over HTTP/2 is experimental, and subject to change.", "ExperimentalWarning"), true);
  assert.equal(isSuppressedNodeWarning("WebSocket over HTTP2 is an experimental feature.", "ExperimentalWarning"), true);
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, { type: "ExperimentalWarning", code: "UNDICI_WS_H2" }), true);

  const errWarning = new Error(UNDICI_H2_WS_MSG);
  errWarning.name = "ExperimentalWarning";
  assert.equal(isSuppressedNodeWarning(errWarning), true);

  // Other ExperimentalWarnings stay visible.
  assert.equal(isSuppressedNodeWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning"), false);
  assert.equal(isSuppressedNodeWarning("WebSocket is an experimental feature.", "ExperimentalWarning"), false);
  assert.equal(isSuppressedNodeWarning("Some custom experimental notice", { type: "ExperimentalWarning" }), false);

  // Non-ExperimentalWarning types stay visible even with the same message.
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG), false);
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, "Warning"), false);
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, "DeprecationWarning"), false);
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, { type: "Warning" }), false);
  assert.equal(isSuppressedNodeWarning(UNDICI_H2_WS_MSG, () => {}), false);
  assert.equal(isSuppressedNodeWarning(new Error(UNDICI_H2_WS_MSG)), false);

  // Invalid inputs are left for Node's native emitWarning to reject.
  assert.equal(isSuppressedNodeWarning(null), false);
  assert.equal(isSuppressedNodeWarning(undefined), false);
  assert.equal(isSuppressedNodeWarning(123), false);
  assert.equal(isSuppressedNodeWarning({}), false);
});

test("installNodeWarningFilter is idempotent, passes other warnings through, and restores cleanly", () => {
  const seen = [];
  const orig = function emitWarning(...args) {
    seen.push({ self: this, args });
  };
  const target = { emitWarning: orig };

  const restore1 = installNodeWarningFilter(target);
  const wrapped = target.emitWarning;
  assert.notEqual(wrapped, orig);

  // Second install is a no-op and does not double-wrap.
  const restore2 = installNodeWarningFilter(target);
  assert.equal(target.emitWarning, wrapped);

  target.emitWarning(UNDICI_H2_WS_MSG, "ExperimentalWarning");
  target.emitWarning("WebSocket over HTTP/2 is experimental, and subject to change.", { type: "ExperimentalWarning" });
  const errWarning = new Error(UNDICI_H2_WS_MSG);
  errWarning.name = "ExperimentalWarning";
  target.emitWarning(errWarning);
  assert.equal(seen.length, 0);

  const ctor = function marker() {};
  target.emitWarning("Other experimental warning", "ExperimentalWarning", "EXP999", ctor);
  target.emitWarning(UNDICI_H2_WS_MSG, "DeprecationWarning");
  assert.equal(seen.length, 2);
  assert.equal(seen[0].self, target);
  assert.deepEqual(seen[0].args, ["Other experimental warning", "ExperimentalWarning", "EXP999", ctor]);
  assert.deepEqual(seen[1].args, [UNDICI_H2_WS_MSG, "DeprecationWarning"]);

  // No-op restore from the second call leaves the installed filter intact.
  restore2();
  assert.equal(target.emitWarning, wrapped);

  // If another wrapper is placed on top, restore1 does not clobber it.
  const outer = function outerWrapper(...args) { return wrapped.apply(this, args); };
  target.emitWarning = outer;
  restore1();
  assert.equal(target.emitWarning, outer);

  // Restoring when still outermost brings back orig.
  target.emitWarning = wrapped;
  restore1();
  assert.equal(target.emitWarning, orig);
});

test("real Node stderr drops only WebSocket-over-HTTP2 ExperimentalWarning and keeps other warnings", () => {
  const script = `
    import { installNodeWarningFilter } from ${JSON.stringify(warningsUrl)};
    installNodeWarningFilter();
    process.emitWarning(${JSON.stringify(UNDICI_H2_WS_MSG)}, "ExperimentalWarning");
    process.emitWarning("WebSocket over HTTP/2 is experimental, and subject to change.", { type: "ExperimentalWarning" });
    const err = new Error(${JSON.stringify(UNDICI_H2_WS_MSG)});
    err.name = "ExperimentalWarning";
    process.emitWarning(err);
    process.emitWarning("Unrelated experimental feature", "ExperimentalWarning");
    process.emitWarning(${JSON.stringify(UNDICI_H2_WS_MSG)}, "DeprecationWarning");
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ExperimentalWarning: WebSocket over HTTP\/?2/);
  assert.match(r.stderr, /ExperimentalWarning: Unrelated experimental feature/);
  assert.match(r.stderr, /DeprecationWarning: WebSocket over HTTP2 is experimental, and subject to change\./);
});

test("CLI entrypoint installs the WebSocket-over-HTTP2 warning filter before commands run", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyditto-node-warnings-"));
  try {
    const preload = path.join(dir, "emit-on-exit.mjs");
    writeFileSync(preload, `
      let ran = false;
      process.on("beforeExit", () => {
        if (ran) return;
        ran = true;
        process.emitWarning(${JSON.stringify(UNDICI_H2_WS_MSG)}, "ExperimentalWarning");
        process.emitWarning("Visible CLI warning", "ExperimentalWarning");
      });
    `);
    const r = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, entryPath, "sessions"], {
      encoding: "utf8",
      env: { ...process.env, DITTO_CLI_AUTO_UPDATE: "0", DITTO_CONFIG_DIR: path.join(dir, "config") },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /ExperimentalWarning: WebSocket over HTTP\/?2/);
    assert.match(r.stderr, /ExperimentalWarning: Visible CLI warning/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connectGammaChain installs the warning filter before connecting", () => {
  const script = `
    import net from "node:net";
    import { connectGammaChain } from ${JSON.stringify(chainUrl)};
    const srv = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const { port } = srv.address();
    try {
      await connectGammaChain(\`ws://127.0.0.1:\${port}\`).catch(() => {});
    } finally {
      srv.close();
    }
    process.emitWarning(${JSON.stringify(UNDICI_H2_WS_MSG)}, "ExperimentalWarning");
    process.emitWarning("Visible chain warning", "ExperimentalWarning");
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ExperimentalWarning: WebSocket over HTTP\/?2/);
  assert.match(r.stderr, /ExperimentalWarning: Visible chain warning/);
});
