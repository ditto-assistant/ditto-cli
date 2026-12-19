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

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.on("close", (code, signal) => {
  cleanup();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

child.on("error", (err) => {
  cleanup();
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
