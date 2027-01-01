import { multipartFile } from "./multipart";
import { signedMediaUrl } from "./auth";
import { requireSecret, UserError, type Env } from "./env";
import { AUDIO_TYPES, audioKey, getRecord, MAX_TRANSCRIBE_BYTES, transcriptKey, updateRecord, type VideoRecord } from "./library";

const ENDPOINT = "https://openrouter.ai/api/v1/audio/transcriptions";

export async function transcribe(
  env: Env,
  origin: string,
  id: string,
  opts: { language?: string; force?: boolean },
) {
  const record = await getRecord(env, id);
  if (record.state !== "uploaded") throw new UserError("That video has not finished uploading.");

  if (record.transcript?.state === "done" && !opts.force) {
    const saved = await env.VIDEOS.get(transcriptKey(id));
    if (saved) {
      return { video_id: id, name: record.name, model: record.transcript.model, already_saved: true, transcript: await saved.text() };
    }
  }

  const key = requireSecret(env, "OPENROUTER_KEY");
  if (record.audio === "none") throw new UserError("That video has no sound, so there is nothing to transcribe.");
  // Prefer the extracted sound. Videos sent straight to the endpoint do not have it, so they go as they are.
  const source = record.audio
    ? { key: audioKey(id, record.audio.ext), size: record.audio.size, type: AUDIO_TYPES[record.audio.ext], ext: record.audio.ext as string }
    : videoSource(record);
  const direct = source.size <= MAX_TRANSCRIBE_BYTES;
  const models = (direct ? env.TRANSCRIBE_MODELS : env.TRANSCRIBE_URL_MODELS).split(",").map((m) => m.trim()).filter(Boolean);
  let model = models[0] ?? "";

  try {
    let text: string | undefined;
    let costUsd: number | undefined;
    const errors: string[] = [];
    for (model of models) {
      const fields: Record<string, string> = { model, response_format: "json" };
      if (opts.language) fields.language = opts.language;
      const res = direct
        ? await sendFile(env, key, source, fields)
        : await sendForm(key, { ...fields, source_url: await signedMediaUrl(env, origin, record.objectKey, 3600) });
      const parsed: any = await res.json().catch(() => ({}));
      if (res.ok && typeof parsed.text === "string") {
        text = parsed.text.trim();
        if (typeof parsed.usage?.cost === "number") costUsd = parsed.usage.cost;
        break;
      }
      errors.push(`${model}: HTTP ${res.status}, ${parsed?.error?.message ?? "no transcript returned"}`);
      // Another model cannot fix a bad key, missing credits or a rate limit.
      if ([401, 402, 403, 429].includes(res.status)) break;
    }
    if (text === undefined) throw new UserError(`OpenRouter error. ${errors.join(" | ") || "No transcription model is set."}`);
    const used = model;
    await env.VIDEOS.put(transcriptKey(id), text, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
    await updateRecord(env, id, (r) => {
      r.transcript = { state: "done", model: used, at: new Date().toISOString(), costUsd };
    });
    return { video_id: id, name: record.name, model: used, sent: record.audio ? "audio" : "video", cost_usd: costUsd ?? null, already_saved: false, transcript: text };
  } catch (e) {
    const message = e instanceof UserError ? e.message : "The transcription request failed.";
    await updateRecord(env, id, (r) => {
      // A failed re-run does not hide a transcript that is already saved.
      if (r.transcript?.state !== "done") r.transcript = { state: "failed", model, at: new Date().toISOString(), error: message };
    });
    throw e instanceof UserError ? e : new UserError(message);
  }
}

interface Source {
  key: string;
  size: number;
  type: string;
  ext: string;
}

function videoSource(r: VideoRecord): Source {
  // MOV and M4V are the same container family as MP4, and MP4 is the name transcription models accept.
  const ext = r.objectKey.split(".").pop()!.replace(/^(mov|m4v)$/, "mp4");
  return { key: r.objectKey, size: r.size, type: ext === "mp4" ? "video/mp4" : r.contentType, ext };
}

function sendForm(key: string, fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return fetch(ENDPOINT, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
}

/** Streams the file from R2 into the form body, so its bytes never pass through JavaScript (10 ms CPU on Free). */
async function sendFile(env: Env, key: string, source: Source, fields: Record<string, string>) {
  const object = await env.VIDEOS.get(source.key);
  if (!object) throw new UserError("The file is missing from storage.");
  const { body, contentType } = multipartFile(object, { field: "file", filename: `media.${source.ext}`, type: source.type }, fields);
  return fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": contentType },
    body,
  });
}
