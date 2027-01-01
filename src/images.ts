import { UserError, type Env } from "./env";
import type { WriteGraph } from "./graph";

/** R2 layout: images/<id>.<ext> is the file, imagemeta/<id>.json its record. */
interface ImageRecord { id: string; name: string; objectKey: string; contentType: string; size: number; createdAt: string; hash?: string }

export const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };
export const MAX_IMAGE_BYTES = 30_000_000;
const metaKey = (id: string) => `imagemeta/${id}.json`;
const save = (env: Env, r: ImageRecord) =>
  env.VIDEOS.put(metaKey(r.id), JSON.stringify(r), { httpMetadata: { contentType: "application/json" }, customMetadata: { summary: encodeURIComponent(JSON.stringify(r)) } });

export const extensionOf = (filename: string) => filename.split(".").pop()!.toLowerCase();

export async function storeImage(env: Env, filename: string, size: number, body: ReadableStream | null) {
  const base = filename.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const ext = extensionOf(base);
  if (!size || !body) throw new UserError("The file is empty or its size is unknown.");
  if (size > MAX_IMAGE_BYTES) throw new UserError("The image is larger than Meta's 30 MB limit.");
  const id = `img-${Date.now().toString(36)}${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(36).padStart(2, "0")).join("")}`;
  const record: ImageRecord = {
    id, name: [...base.slice(0, -ext.length - 1)].slice(0, 120).join("") || "image",
    objectKey: `images/${id}.${ext}`, contentType: IMAGE_TYPES[ext]!, size, createdAt: new Date().toISOString(),
  };
  await env.VIDEOS.put(record.objectKey, body, { httpMetadata: { contentType: record.contentType } });
  await save(env, record);
  return { id, name: record.name, status: "uploaded" };
}

export async function listImages(env: Env) {
  const images: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.VIDEOS.list({ prefix: "imagemeta/", include: ["customMetadata"], cursor });
    for (const o of page.objects) {
      if (!o.customMetadata?.summary) continue;
      const r: ImageRecord = JSON.parse(decodeURIComponent(o.customMetadata.summary));
      images.push({ id: r.id, name: r.name, size_mb: Math.round(r.size / 1e4) / 100, created_at: r.createdAt, meta_image_hash: r.hash ?? null });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { count: images.length, images: images.reverse() };
}

/** Meta's hash for a library image, sending it to the ad account the first time. */
export async function imageHash(env: Env, g: WriteGraph, id: string): Promise<string> {
  const meta = /^img-[a-z0-9]+$/.test(id) ? await env.VIDEOS.get(metaKey(id)) : null;
  if (!meta) throw new UserError(`No library image has the ID "${id}". Use list_images to see them.`);
  const record = await meta.json<ImageRecord>();
  if (record.hash) return record.hash;
  const file = await env.VIDEOS.get(record.objectKey);
  if (!file) throw new UserError("The image file is missing from storage.");
  const hash = await g.uploadImage(file, record.objectKey.split("/").pop()!, record.contentType);
  await save(env, { ...record, hash });
  return hash;
}
