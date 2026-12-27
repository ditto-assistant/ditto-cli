/**
 * Dependency-free text helpers for printing server-supplied values. Kept out
 * of the gamma modules so a command that only needs these does not load the
 * Polkadot crypto stack on every CLI start.
 */

/**
 * Server-supplied text made safe for a terminal: control characters (escape
 * sequences, carriage returns, bidi overrides) are dropped, newlines and
 * tabs kept. A login code's user agent is chosen by whoever started it.
 */
export function terminalSafe(value: unknown, max = 4000): string {
  if (value === undefined || value === null) return "";
  return String(value)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, max);
}

/**
 * JSON text safe to print to a terminal: C1 controls and bidi characters,
 * which JSON.stringify leaves raw, become \u escapes. They can only occur
 * inside strings, so the result is the same JSON value.
 */
export function terminalSafeJSON(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** POSIX single-quoting for a command the user copies. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** POSIX single-quoting only when value is empty or contains shell-unsafe characters. */
export function shellQuoteIfNeeded(value: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value) ? value : shellQuote(value);
}
