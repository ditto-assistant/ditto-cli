/**
 * `heyditto partner`: set up a partner's organization, private course Space,
 * Course Coach, lesson uploads and owner-handoff showcase link (DITTO-3976).
 *
 * Every step except the file bytes is a thin front end over the Ditto MCP
 * partner_* tools, which run the console's own handlers as you: plan limits,
 * organization roles and Space ACLs are the server's decision, and refusals are
 * printed in the server's words. Lesson audio streams as multipart (up to 200
 * MiB each) and documents go up as Space files, then both are indexed into the
 * Space Graph. Gated server-side behind partner_org_provisioning.
 */
import { openAsBlob } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { ApiError, apiBase, apiFetch } from "./api.js";
import { printTable } from "./commands.js";
import type { WithMcp } from "./dittoconfig/commands.js";
import type { McpCall } from "./dittoconfig/workflows.js";
import { terminalSafe, terminalSafeJSON } from "./terminal-text.js";

const AUDIO_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".flac": "audio/flac", ".aac": "audio/aac", ".opus": "audio/ogg", ".webm": "audio/webm",
};
const DOC_TYPES: Record<string, string> = { ".pdf": "application/pdf", ".md": "text/markdown", ".txt": "text/plain" };
export const MAX_AUDIO_BYTES = 200 * 1024 * 1024;
export const MAX_DOC_BYTES = 25 * 1024 * 1024;

interface Out { output?: string }

function json(o: Out): boolean {
  return o.output === "json";
}

function emit(value: unknown, o: Out, text: () => void): void {
  if (json(o)) process.stdout.write(`${terminalSafeJSON(value)}\n`);
  else text();
}

function need(value: string | undefined, flag: string): string {
  const v = value?.trim();
  if (!v) throw new Error(`${flag} is required`);
  return v;
}

/** Calls one partner tool and parses its JSON; a tool error throws the server's message. */
export async function partnerCall<T>(call: McpCall, name: string, args: Record<string, unknown>): Promise<T> {
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  const result = await call(name, clean);
  if (result.isError) throw new Error(terminalSafe(result.text) || `${name} failed`);
  try {
    return JSON.parse(result.text) as T;
  } catch {
    throw new Error(`invalid response from ${name}`);
  }
}

export type UploadKind = "audio" | "document";

/** Which upload path a local file takes, by extension; undefined skips it. */
export function uploadKind(file: string): { kind: UploadKind; contentType: string } | undefined {
  const ext = path.extname(file).toLowerCase();
  if (AUDIO_TYPES[ext]) return { kind: "audio", contentType: AUDIO_TYPES[ext]! };
  if (DOC_TYPES[ext]) return { kind: "document", contentType: DOC_TYPES[ext]! };
  return undefined;
}

/** "Premium CD 3  Track 1.mp3" -> "Premium CD 3 Track 1". */
export function titleFromFilename(file: string): string {
  return path.basename(file, path.extname(file)).replace(/\s+/g, " ").trim();
}

interface Artifact { id: string; title?: string }
export interface UploadsConfig { uploadBaseUrl: string; maxAudioUploadBytes: number; maxAttachmentBytes: number }

/** Cloudflare's proxied hosts refuse request bodies above 100 MB. */
export const PROXIED_BODY_LIMIT = 100 * 1000 * 1000;

/**
 * Where large uploads go. The API advertises a DNS-only origin in production
 * (past Cloudflare's 100 MB body cap); an API that predates the route answers
 * 404 and uploads stay on the API host with the CLI's own limits.
 */
/** The API advertised an origin the key must not be sent to. */
export class UnsafeUploadOriginError extends Error {
  constructor(origin: string) {
    super(`the API advertised an upload origin that is not https: ${terminalSafe(origin)}`);
    this.name = "UnsafeUploadOriginError";
  }
}

/** The bearer key may travel only over https, or plain http to this machine. */
export function safeUploadOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && isLoopback(u.hostname);
  } catch {
    return false;
  }
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/**
 * Whether audio sent to uploadBaseUrl still crosses the API's own proxy: the
 * advertised origin is the API host itself (an API without a separate upload
 * origin, or a proxied custom host). Loopback is never proxied.
 */
export function sharesProxiedApiOrigin(uploadBaseUrl: string, api: string): boolean {
  const up = new URL(uploadBaseUrl);
  return up.origin === new URL(api).origin && !isLoopback(up.hostname);
}

export async function uploadsConfig(): Promise<UploadsConfig> {
  try {
    const cfg = await apiFetch<UploadsConfig>("/api/v5/uploads/config");
    if (cfg?.uploadBaseUrl && safeUploadOrigin(cfg.uploadBaseUrl)) return cfg;
    if (cfg?.uploadBaseUrl) throw new UnsafeUploadOriginError(cfg.uploadBaseUrl);
  } catch (err) {
    if ((err as { status?: number }).status !== 404) throw err;
  }
  return { uploadBaseUrl: apiBase(), maxAudioUploadBytes: MAX_AUDIO_BYTES, maxAttachmentBytes: MAX_DOC_BYTES };
}
interface IngestJob { id: string; status: string; title?: string; artifactId?: string; mediaType?: string; chunksSaved?: number; errorCode?: string }
interface UploadResult { artifact: Artifact; ingestJob?: IngestJob; ingestError?: string }
interface StatusResult { appId: string; kgId: string; counts: Record<string, number>; jobs: IngestJob[] }

/** Resolves an appId or Space Graph id through the server, which parses both (an appId may contain "_"). */
async function spaceKG(call: McpCall, space: string): Promise<{ appId: string; kgId: string }> {
  const s = await partnerCall<StatusResult>(call, "partner_ingest_status", { space, limit: 1 });
  if (!s.kgId) throw new Error("the server did not return the Space Graph id; update the backend");
  return { appId: s.appId, kgId: s.kgId };
}

async function uploadAudio(base: string, kgId: string, file: string, contentType: string, title: string, prefix: string, ingest: boolean, replace = false): Promise<UploadResult> {
  const form = new FormData();
  // A file already at this Space path becomes its next revision (same id and
  // links); the server re-indexes it and retires the old revision's chunks.
  if (replace) form.set("replace", "true");
  form.set("title", title);
  form.set("path", `${prefix}${path.basename(file)}`);
  if (ingest) form.set("ingestToGraph", "true");
  // openAsBlob streams from disk; a 200 MiB lesson is never held in memory.
  form.set("file", await openAsBlob(file, { type: contentType }), path.basename(file));
  return apiFetch<UploadResult>(`/api/v5/agents/main/artifacts/upload?kg=${encodeURIComponent(kgId)}`, { method: "POST", form, base });
}

async function uploadDocument(kgId: string, file: string, contentType: string, title: string, prefix: string): Promise<Artifact> {
  const body: Record<string, unknown> = { title, path: `${prefix}${path.basename(file)}`, originalFilename: path.basename(file) };
  const bytes = await readFile(file);
  if (contentType === "application/pdf") Object.assign(body, { contentBase64: bytes.toString("base64"), contentType });
  else Object.assign(body, { content: bytes.toString("utf8"), artifactType: "markdown" });
  return apiFetch<Artifact>(`/api/v5/agents/main/artifacts?kg=${encodeURIComponent(kgId)}`, { method: "POST", body });
}

interface UploadOptions extends Out { space: string; ingest: boolean; prefix: string; dryRun?: boolean; replace?: boolean }

export function registerPartnerCommands(
  program: Command,
  addExamples: (command: Command, examples: string) => Command,
  withMcp: WithMcp,
): void {
  const partner = program.command("partner")
    .description("set up a partner organization, private course Space, Course Coach, lesson uploads and owner handoff");
  const output = (c: Command) => c.option("--output <format>", "text or json", "text");

  const org = partner.command("org").description("partner organizations");
  output(org.command("create <name>").description("create an organization you own (your plan's organization limit applies)")
    .option("--slug <slug>", "URL slug (default: from the name)")
    .option("--description <text>", "short description"))
    .action(async (name: string, o: Out & { slug?: string; description?: string }) => {
      const out = await withMcp(call => partnerCall<{ id: string; slug: string; name: string }>(call, "partner_create_org",
        { name, slug: o.slug, description: o.description }));
      emit(out, o, () => process.stdout.write(`created organization ${terminalSafe(out.name)} (@${terminalSafe(out.slug)}, ${out.id})\n`));
    });

  const space = partner.command("space").description("course Spaces");
  addExamples(output(space.command("create <name>").description("create a private org-owned course Space (private per-member threads on)")
    .requiredOption("--org <org>", "organization @slug or id")
    .option("--no-private-threads", "let members see each other's threads")
    .option("--admin-can-view-private-threads", "let Space admins read members' private threads"))
    .action(async (name: string, o: Out & { org: string; privateThreads: boolean; adminCanViewPrivateThreads?: boolean }) => {
      const out = await withMcp(call => partnerCall<Record<string, unknown>>(call, "partner_create_course_space", {
        org: o.org, name, private_member_threads: o.privateThreads, admin_can_view_private_threads: o.adminCanViewPrivateThreads === true,
      }));
      emit(out, o, () => process.stdout.write(`created Space ${terminalSafe(out.name)}\n  appId: ${out.appId}\n  kgId:  ${out.kgId}\n  private member threads: ${out.privateMemberThreads}, admins can view: ${out.adminCanViewPrivateThreads}\n`));
    }), "heyditto partner space create \"Course Vault\" --org @acme");

  const coach = partner.command("coach").description("Course Coach agents");
  addExamples(output(coach.command("create").description("create the Space's locked Course Coach (read-only Space Graph tools, no personal connectors)")
    .requiredOption("--space <appId>", "Space appId from `partner space create`")
    .option("--name <name>", "agent name", "Course Coach")
    .requiredOption("--instructions-file <path>", "standing instructions (max 8000 characters)"))
    .action(async (o: Out & { space: string; name: string; instructionsFile: string }) => {
      const instructions = await readFile(o.instructionsFile, "utf8");
      const out = await withMcp(call => partnerCall<Record<string, unknown>>(call, "partner_create_course_coach",
        { space: o.space, name: o.name, instructions }));
      emit(out, o, () => process.stdout.write(`created ${terminalSafe(out.name)} (${out.agentId}) with ${out.notes} instruction notes; tools: ${(out.allowedTools as string[] | undefined)?.join(", ") ?? "?"}\n`));
    }), "heyditto partner coach create --space <appId> --instructions-file coach.md");

  addExamples(output(partner.command("upload <files...>")
    .description("upload lesson audio (multipart, up to 200 MiB each) and PDF/text documents into a Space and index them for the Course Coach")
    .requiredOption("--space <appId>", "Space appId or Space Graph id")
    .option("--prefix <path>", "Space folder for the files", "course/")
    .option("--no-ingest", "upload without indexing")
    .option("--replace", "replace audio already at the same Space path with a new revision (re-indexed; the old revision's index is retired)")
    .option("--dry-run", "list what would be uploaded"))
    .action(async (files: string[], o: UploadOptions) => {
      const plan: { file: string; kind: UploadKind; contentType: string; size: number }[] = [];
      const seen = new Set<string>();
      // A dry run reads the same config, so it reports the limits a real run
      // uses; if the API cannot be reached it still plans with the CLI's own.
      const cfg = o.dryRun
        ? await uploadsConfig().catch((err: unknown) => {
            // Only an unreachable API falls back. A server answer (401, 5xx)
            // or an unsafe advertised origin would fail a real upload too.
            if (err instanceof ApiError || err instanceof UnsafeUploadOriginError) throw err;
            return { uploadBaseUrl: apiBase(), maxAudioUploadBytes: MAX_AUDIO_BYTES, maxAttachmentBytes: MAX_DOC_BYTES };
          })
        : await uploadsConfig();
      const proxied = sharesProxiedApiOrigin(cfg.uploadBaseUrl, apiBase());
      for (const f of files) {
        const kind = uploadKind(f);
        if (!kind) throw new Error(`${f}: unsupported file type (audio: ${Object.keys(AUDIO_TYPES).join(" ")}; documents: ${Object.keys(DOC_TYPES).join(" ")})`);
        const { size } = await stat(f);
        let limit = kind.kind === "audio" ? cfg.maxAudioUploadBytes : Math.min(cfg.maxAttachmentBytes, MAX_DOC_BYTES);
        // Through Cloudflare a body above 100 MB is refused at the edge; say so
        // before sending instead of failing after the upload.
        if (kind.kind === "audio" && proxied) limit = Math.min(limit, PROXIED_BODY_LIMIT);
        if (size === 0 || size > limit) throw new Error(`${f}: ${size} bytes; must be 1 byte to ${Math.floor(limit / 1024 / 1024)} MiB${proxied && kind.kind === "audio" ? " (this API host is behind a 100 MB proxy limit)" : ""}`);
        const key = path.basename(f).toLowerCase();
        if (seen.has(key)) throw new Error(`${f}: duplicate file name; each lesson is uploaded once`);
        seen.add(key);
        plan.push({ file: f, ...kind, size });
      }
      if (o.dryRun) {
        printTable(["KIND", "BYTES", "TITLE"], plan.map(p => [p.kind, String(p.size), titleFromFilename(p.file)]));
        return;
      }
      const results = await withMcp(async call => {
        const { kgId } = await spaceKG(call, o.space);
        const rows: { file: string; kind: UploadKind; artifactId?: string; jobId?: string; status: string; error?: string }[] = [];
        for (const p of plan) {
          const title = titleFromFilename(p.file);
          try {
            if (p.kind === "audio") {
              const r = await uploadAudio(cfg.uploadBaseUrl, kgId, p.file, p.contentType, title, o.prefix, o.ingest, o.replace === true);
              rows.push({ file: p.file, kind: p.kind, artifactId: r.artifact.id, jobId: r.ingestJob?.id, status: r.ingestJob?.status ?? (o.ingest ? "ingest-failed" : "uploaded"), error: r.ingestError });
            } else {
              const a = await uploadDocument(kgId, p.file, p.contentType, title, o.prefix);
              if (!o.ingest) {
                rows.push({ file: p.file, kind: p.kind, artifactId: a.id, status: "uploaded" });
              } else {
                // The file is in the Space either way; keep its id so a failed
                // index can be retried with `partner ingest add --document`.
                try {
                  const job = (await partnerCall<{ job: IngestJob }>(call, "partner_ingest_media",
                    { space: o.space, artifact_id: a.id, media_type: "document", title })).job;
                  rows.push({ file: p.file, kind: p.kind, artifactId: a.id, jobId: job.id, status: job.status });
                } catch (err) {
                  rows.push({ file: p.file, kind: p.kind, artifactId: a.id, status: "ingest-failed", error: (err as Error).message });
                }
              }
            }
          } catch (err) {
            rows.push({ file: p.file, kind: p.kind, status: "failed", error: (err as Error).message });
          }
          if (!json(o)) process.stderr.write(`${rows.at(-1)!.status.padEnd(9)} ${terminalSafe(path.basename(p.file))}\n`);
        }
        return rows;
      });
      emit(results, o, () => {
        const failed = results.filter(r => r.status === "failed" || r.status === "ingest-failed");
        const hasAudio = results.some(r => r.kind === "audio");
        const hasDocs = results.some(r => r.kind === "document");
        // Server-supplied: print only the parsed origin, terminal-safe.
        const origin = terminalSafe(new URL(cfg.uploadBaseUrl).origin);
        const where = hasAudio && cfg.uploadBaseUrl !== apiBase() ? `audio to ${origin}${hasDocs ? `, documents to ${apiBase()}` : ""}` : apiBase();
        process.stdout.write(`${results.length - failed.length}/${results.length} uploaded (${where})\n`);
        for (const r of failed) {
          const retry = r.artifactId ? ` (uploaded as ${r.artifactId}; retry: heyditto partner ingest add --space ${o.space} --artifact ${r.artifactId}${r.kind === "document" ? " --document" : ""})` : "";
          process.stdout.write(`  ${r.status}: ${terminalSafe(r.file)}: ${terminalSafe(r.error ?? "")}${retry}\n`);
        }
      });
      if (results.some(r => r.status === "failed" || r.status === "ingest-failed")) process.exitCode = 1;
    }), "heyditto partner upload --space <appId> lessons/*.mp3 handouts/guide.pdf");

  const ingest = partner.command("ingest").description("Space Graph indexing");
  output(ingest.command("status").description("show indexing jobs for a Space")
    .requiredOption("--space <appId>", "Space appId")
    .option("--job <id>", "one job"))
    .action(async (o: Out & { space: string; job?: string }) => {
      const out = await withMcp(call => partnerCall<StatusResult & { job?: IngestJob }>(call, "partner_ingest_status", { space: o.space, job_id: o.job }));
      emit(out, o, () => {
        const jobs = out.job ? [out.job] : out.jobs;
        if (out.counts) process.stdout.write(`${Object.entries(out.counts).map(([k, v]) => `${k}: ${v}`).join("  ")}\n`);
        printTable(["STATUS", "TYPE", "CHUNKS", "JOB", "TITLE", "ERROR"], jobs.map(j =>
          [j.status, j.mediaType ?? "", String(j.chunksSaved ?? 0), j.id, terminalSafe(j.title ?? ""), j.errorCode ?? ""]));
      });
    });
  output(ingest.command("add").description("index (or re-index after a failure) one Space file")
    .requiredOption("--space <appId>", "Space appId")
    .requiredOption("--artifact <id>", "Space file id")
    .option("--document", "a PDF or text file (default: audio)"))
    .action(async (o: Out & { space: string; artifact: string; document?: boolean }) => {
      const out = await withMcp(call => partnerCall<{ job: IngestJob; deduplicated: boolean }>(call, "partner_ingest_media",
        { space: o.space, artifact_id: o.artifact, media_type: o.document ? "document" : "audio" }));
      emit(out, o, () => process.stdout.write(`${out.deduplicated ? "already indexed/queued" : "queued"}: ${out.job.id} (${out.job.status})\n`));
    });

  const handoff = partner.command("handoff").description("owner-handoff Partner Showcase links");
  addExamples(output(handoff.command("create").description("create a single-use owner-handoff link for one email, with a showcase page")
    .requiredOption("--org <org>", "organization @slug or id")
    .requiredOption("--email <email>", "the new owner's email (only this address can redeem it)")
    .option("--showcase-file <path>", "JSON: headline, subtitle, summary, built_by_name, cta_label, highlights[{title,description,icon}]")
    .option("--no-stats", "hide live organization stats")
    .option("--expires-in-days <n>", "1-90 (default 30)")
    .option("--base-url <url>", "Ditto app origin for the link"))
    .action(async (o: Out & { org: string; email: string; showcaseFile?: string; stats: boolean; expiresInDays?: string; baseUrl?: string }) => {
      const showcase = o.showcaseFile ? JSON.parse(await readFile(o.showcaseFile, "utf8")) as Record<string, unknown> : {};
      const days = o.expiresInDays === undefined ? undefined : Number(o.expiresInDays);
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 90)) throw new Error("--expires-in-days must be 1-90");
      const out = await withMcp(call => partnerCall<Record<string, unknown>>(call, "partner_create_owner_handoff", {
        ...showcase, org: o.org, email: need(o.email, "--email"), show_org_stats: o.stats, expires_in_days: days, base_url: o.baseUrl,
      }));
      emit(out, o, () => process.stdout.write(`owner handoff link (single use, expires ${out.expiresAt ?? "never"}):\n${out.url}\n`));
    }), "heyditto partner handoff create --org @acme --email owner@example.com --showcase-file showcase.json");
  output(handoff.command("inspect <token-or-url>").description("read the public showcase as an unauthenticated visitor (never redeems it)"))
    .action(async (raw: string, o: Out) => {
      const token = raw.trim().replace(/\/+$/, "").split("/").pop() ?? "";
      if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("expected an invite token or a /companies/join/<token> link");
      const out = await apiFetch<Record<string, unknown>>(`/api/v5/company-invite-links/${token}`, { auth: false });
      emit(out, o, () => {
        const stats = (out.stats ?? {}) as Record<string, number>;
        const sc = (out.showcase ?? {}) as Record<string, string>;
        process.stdout.write(`${terminalSafe(String(out.companyName))}: valid=${out.valid} ownerHandoff=${out.isOwnerHandoff ?? false}\n`);
        if (sc.headline) process.stdout.write(`  ${terminalSafe(sc.headline)}\n`);
        if (out.stats) process.stdout.write(`  spaces ${stats.spaceCount}, audio lessons ${stats.audioLessonCount}, documents ${stats.documentCount}, agents ${stats.agentCount}\n`);
      });
    });
}
