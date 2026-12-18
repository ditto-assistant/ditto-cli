import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { basename } from "node:path";
import { ApiError, apiFetch } from "./api.js";
import type { ChatPlatformId } from "./msg-commands.js";

const MiB = 1 << 20;
// Mirror chatconnect.PlatformAttachmentLimits for preflight. The provider
// still validates every owned revision after approval.
const limits: Record<ChatPlatformId, [number, number, number, number]> = {
  discord: [10, 25, 96, 4000],
  slack: [10, 50, 50, 1024],
  telegram: [10, 50, 50, 1024],
  whatsapp: [10, 50, 50, 1024],
  googlemessages: [5, 10, 25, 4000],
  groupme: [10, 50, 96, 40000],
};

export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function readAttachments(platform: ChatPlatformId, paths: string[], text: string) {
  const [count, perFile, total, caption] = limits[platform];
  if (paths.length > count) throw new Error(`${platform} allows at most ${count} files`);
  if ([...text].length > caption) throw new Error(`${platform} allows ${caption} characters with attachments`);
  const files = [];
  let remaining = total * MiB;
  for (const path of paths) {
    const name = basename(path);
    if (!name || name.trim() !== name || /[\\\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 255) {
      throw new Error("invalid attachment filename");
    }
    if (/\.(exe|dll|com|msi|bat|cmd|ps1|sh|js|vbs|scr|jar|apk|dmg|app|command)$/i.test(name)) {
      throw new Error(`${name}: executable attachments are unsupported`);
    }
    const max = platform === "whatsapp" && /\.(png|jpe?g|webp)$/i.test(name) ? 16 : perFile;
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size) throw new Error(`${name}: expected a nonempty regular file`);
      if (stat.size > max * MiB || stat.size > remaining) {
        throw new Error(`${platform}: ${name} exceeds limits (${max} MiB per file, ${total} MiB total)`);
      }
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error(`${name} changed during read`);
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error(`${name} changed during read`);
      files.push({ name, bytes });
      remaining -= bytes.length;
    } finally {
      await handle.close();
    }
  }
  return files;
}

export async function uploadAttachments(files: Awaited<ReturnType<typeof readAttachments>>) {
  const refs = [];
  for (const { name, bytes } of files) {
    try {
      const result = await apiFetch<{ artifact_id: string; revision: number; agent_id: string; sha256: string }>(
        "/api/v5/chat-attachments",
        { method: "POST", attachment: { name, bytes }, signal: AbortSignal.timeout(120_000) },
      );
      if (!result || !uuidPattern.test(result.artifact_id) || result.agent_id !== "main" ||
          result.revision !== 1 || result.sha256 !== createHash("sha256").update(bytes).digest("hex")) {
        throw new Error("invalid upload receipt");
      }
      refs.push({ artifact_id: result.artifact_id, agent_id: "main", revision: result.revision });
    } catch (err) {
      const detail = err instanceof ApiError && err.status === 403
        ? "check upload access and heyditto login --permission files:write"
        : err instanceof Error ? err.message : String(err);
      throw new Error(`upload failed for ${name}; no message sent: ${detail}`);
    }
  }
  return refs;
}
