import { UserError, type Env } from "./env";

/**
 * R2 layout:
 *   videos/<id>.<ext>       the file
 *   meta/<id>.json          its record; a summary is duplicated in custom metadata so the
 *                           gallery can list everything without reading every record
 *   audio/<id>.<ext>        the sound only, for transcription
 *   transcripts/<id>.txt    the transcript
 *   images/, imagemeta/     images and their records, see images.ts
 * Nothing in this project deletes from R2.
 */
export interface Launch {
  adId: string;
  creativeId: string;
  adName: string;
  adsetId: string;
  sourceAdId: string;
  at: string;
}

export interface VideoRecord {
  id: string;
  name: string;
  objectKey: string;
  contentType: string;
  size: number;
  state: "uploading" | "uploaded";
  createdAt: string;
  uploadedAt?: string;
  /** Sound extracted by the upload page. "none" means the video is silent. Missing means it was not extracted. */
  audio?: { ext: AudioExt; size: number } | "none";
  transcript?: { state: "done" | "failed"; model: string; at: string; costUsd?: number; error?: string };
  meta?: { videoId: string; state: "processing" | "ready" | "failed"; at: string; error?: string };
  launches: Launch[];
  /** Epoch ms until which one launch call holds this video, so a client retry cannot launch it twice. */
  launchLockUntil?: number;
}

export interface GalleryItem {
  id: string;
  name: string;
  status: string;
  size_mb: number;
  created_at: string;
  audio: "extracted" | "silent" | "not extracted";
  transcript: "none" | "done" | "failed";
  meta_upload: "none" | "processing" | "ready" | "failed";
  meta_video_id: string | null;
  times_launched: number;
  latest_ad_id: string | null;
}

export const VIDEO_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  webm: "video/webm",
  mkv: "video/x-matroska",
};
export const AUDIO_TYPES = { m4a: "audio/mp4", webm: "audio/webm", mp3: "audio/mpeg", wav: "audio/wav" } as const;
export type AudioExt = keyof typeof AUDIO_TYPES;
export const audioKey = (id: string, ext: AudioExt) => `audio/${id}.${ext}`;
/** OpenRouter's file limit is 25 MB; this leaves room for the form fields around the file. */
export const MAX_TRANSCRIBE_BYTES = 24_900_000;
export const MAX_VIDEO_BYTES = 4 * 1024 ** 3;

export function summarize(r: VideoRecord): GalleryItem {
  const status =
    r.state === "uploading" ? "uploading"
    : r.launches.length ? "launched"
    : r.meta?.state === "ready" ? "ready on Meta"
    : r.meta?.state === "processing" ? "processing on Meta"
    : r.meta?.state === "failed" ? "failed on Meta"
    : r.transcript?.state === "done" ? "transcribed"
    : "uploaded";
  return {
    id: r.id,
    name: r.name,
    status,
    size_mb: Math.round(r.size / 1e4) / 100,
    created_at: r.createdAt,
    audio: r.audio === "none" ? "silent" : r.audio ? "extracted" : "not extracted",
    transcript: r.transcript?.state ?? "none",
    meta_upload: r.meta?.state ?? "none",
    meta_video_id: r.meta?.videoId ?? null,
    times_launched: r.launches.length,
    latest_ad_id: r.launches.at(-1)?.adId ?? null,
  };
}

const metaKey = (id: string) => `meta/${id}.json`;
export const transcriptKey = (id: string) => `transcripts/${id}.txt`;

const putOptions = (r: VideoRecord): R2PutOptions => ({
  httpMetadata: { contentType: "application/json" },
  customMetadata: { summary: encodeURIComponent(JSON.stringify(summarize(r))) },
});

export function newRecord(filename: string, size: number): VideoRecord {
  const base = filename.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const ext = base.includes(".") ? base.split(".").pop()!.toLowerCase() : "";
  const contentType = VIDEO_TYPES[ext];
  if (!contentType) throw new UserError(`Unsupported file type. Use one of: ${Object.keys(VIDEO_TYPES).join(", ")}.`);
  if (!Number.isSafeInteger(size) || size <= 0) throw new UserError("The file is empty or its size is unknown.");
  if (size > MAX_VIDEO_BYTES) throw new UserError("The file is larger than Meta's 4 GB limit for ad videos.");
  const rand = [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(36).padStart(2, "0")).join("");
  const id = `${Date.now().toString(36)}-${rand}`;
  return {
    id,
    name: [...base.slice(0, -ext.length - 1)].slice(0, 120).join("") || "video",
    objectKey: `videos/${id}.${ext}`,
    contentType,
    size,
    state: "uploading",
    createdAt: new Date().toISOString(),
    launches: [],
  };
}

export async function createRecord(env: Env, r: VideoRecord) {
  await env.VIDEOS.put(metaKey(r.id), JSON.stringify(r), putOptions(r));
}

const validId = (id: string) => /^[a-z0-9]+-[a-z0-9]+$/.test(id);

export async function getRecord(env: Env, id: string): Promise<VideoRecord> {
  const obj = validId(id) ? await env.VIDEOS.get(metaKey(id)) : null;
  if (!obj) throw new UserError(`No library video has the ID "${id}". Use list_videos to see them.`);
  return obj.json<VideoRecord>();
}

/** Read-modify-write that retries when another request changed the record in between. */
export async function updateRecord(env: Env, id: string, change: (r: VideoRecord) => void): Promise<VideoRecord> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const obj = validId(id) ? await env.VIDEOS.get(metaKey(id)) : null;
    if (!obj) throw new UserError(`No library video has the ID "${id}".`);
    const record = await obj.json<VideoRecord>();
    change(record);
    const saved = await env.VIDEOS.put(metaKey(id), JSON.stringify(record), {
      ...putOptions(record),
      onlyIf: { etagMatches: obj.etag },
    });
    if (saved) return record;
  }
  throw new UserError("The video's record is being changed by another request. Try again.");
}

export async function listVideos(env: Env): Promise<GalleryItem[]> {
  const items: GalleryItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.VIDEOS.list({ prefix: "meta/", include: ["customMetadata"], cursor });
    for (const o of page.objects) {
      const s = o.customMetadata?.summary;
      if (s) items.push(JSON.parse(decodeURIComponent(s)));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return items.sort((a, b) => b.created_at.localeCompare(a.created_at));
}
