import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate every `npm test` run from the developer's real ~/.config/heyditto/cli
// (and XDG_CONFIG_HOME) so tests can never read or clobber a live CLI login.
const sandbox = mkdtempSync(path.join(os.tmpdir(), "heyditto-test-sandbox-"));
const configDir = path.join(sandbox, "config");
const xdgConfigHome = path.join(sandbox, "xdg");

const child = spawn(process.execPath, ["--test", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: {
    ...process.env,
    DITTO_CONFIG_DIR: configDir,
    XDG_CONFIG_HOME: xdgConfigHome,
    DITTO_CLI_AUTO_UPDATE: "0",
  },
});

const cleanup = () => {
  try {
    rmSync(sandbox, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
};

let forwardedSignal;
const signalHandlers = new Map();
for (const signal of ["SIGINT", "SIGTERM"]) {
  const handler = () => {
    forwardedSignal ??= signal;
    child.kill(signal);
  };
  signalHandlers.set(signal, handler);
  process.on(signal, handler);
}

child.on("close", (code, signal) => {
  cleanup();
  // Drop our forwarding handlers before re-raising so the signal terminates
  // this wrapper instead of being swallowed by the handler above.
  for (const [sig, handler] of signalHandlers) {
    process.off(sig, handler);
  }
  const termSignal = signal ?? forwardedSignal;
  if (termSignal) {
    try {
      process.kill(process.pid, termSignal);
    } catch {
      // Fall through to conventional 128 + signum exit below.
    }
    const sigNum = os.constants.signals[termSignal];
    process.exit(typeof sigNum === "number" ? 128 + sigNum : 1);
  }
  process.exit(code ?? 1);
});

child.on("error", (err) => {
  cleanup();
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
