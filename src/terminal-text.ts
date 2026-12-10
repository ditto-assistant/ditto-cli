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
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "")
    .slice(0, max);
}

/** POSIX single-quoting for a command the user copies. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
