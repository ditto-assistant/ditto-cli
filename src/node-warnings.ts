/**
 * Narrow filter for benign Node.js runtime warnings emitted onto stderr on
 * newer Node releases (specifically Node 26 undici's `WebSocket over HTTP2`
 * ExperimentalWarning when `@polkadot/api` or another WebSocket client
 * connects to an HTTP/2-capable `wss://` endpoint).
 *
 * Only that exact ExperimentalWarning is suppressed; all other warnings —
 * including other ExperimentalWarnings, deprecations, and non-matching types —
 * pass through untouched.
 */
import { isNativeError } from "node:util/types";

const WEBSOCKET_HTTP2_WARNING_RE = /^WebSocket over HTTP\/?2 is (?:an )?experimental\b/i;
const INSTALLED_MARKER = Symbol.for("heyditto.cli.nodeWarningFilter");

type EmitWarningFn = typeof process.emitWarning & { [INSTALLED_MARKER]?: true };

/**
 * Returns true when a `process.emitWarning` invocation matches Node/undici's
 * ExperimentalWarning for WebSocket over HTTP/2.
 */
export function isSuppressedNodeWarning(warning: unknown, ...rest: unknown[]): boolean {
  let message: string;
  let type: string | undefined;

  if (typeof warning === "string") {
    message = warning;
    const second = rest[0];
    if (typeof second === "string") {
      type = second;
    } else if (second !== null && typeof second === "object") {
      const optType = (second as { type?: unknown }).type;
      type = typeof optType === "string" ? optType : undefined;
    }
  } else if (warning instanceof Error || isNativeError(warning)) {
    message = warning.message;
    type = warning.name;
  } else {
    return false;
  }

  return type === "ExperimentalWarning" && WEBSOCKET_HTTP2_WARNING_RE.test(message);
}

/**
 * Installs the narrow `process.emitWarning` filter once on `target` (defaults
 * to `process`). Safe to call repeatedly; returns a restore callback for tests.
 */
export function installNodeWarningFilter(target: Pick<NodeJS.Process, "emitWarning"> = process): () => void {
  const current = target.emitWarning as EmitWarningFn;
  if (current[INSTALLED_MARKER]) return () => {};

  const filtered = function filteredEmitWarning(
    this: NodeJS.Process,
    warning: string | Error,
    ...rest: unknown[]
  ) {
    if (isSuppressedNodeWarning(warning, ...rest)) return;
    return (current as (...args: unknown[]) => void).call(this, warning, ...rest);
  } as EmitWarningFn;
  filtered[INSTALLED_MARKER] = true;

  target.emitWarning = filtered;
  return () => {
    if (target.emitWarning === filtered) {
      target.emitWarning = current;
    }
  };
}
