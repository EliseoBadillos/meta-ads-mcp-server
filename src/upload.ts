import { mediaLinkValid } from "./auth";
import { UserError, type Env } from "./env";
import audioClient from "./generated/audio-client.txt";
import { extensionOf, IMAGE_TYPES, storeImage } from "./images";
import { AUDIO_TYPES, audioKey, createRecord, getRecord, MAX_TRANSCRIBE_BYTES, newRecord, updateRecord, VIDEO_TYPES, type AudioExt } from "./library";
import { uploadPage } from "./upload-page";

/** R2 needs equal parts of at least 5 MiB. This also stays far below the 100 MB request limit. */
export const PART_BYTES = 10 * 1024 * 1024;

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const markUploaded = (env: Env, id: string) =>
  updateRecord(env, id, (r) => {
    r.state = "uploaded";
    r.uploadedAt = new Date().toISOString();
  });

/**
 * GET                               the upload page
 * PUT|POST ?filename=clip.mp4       one-request upload with the file as the raw body, up to 100 MB; also for images
 * POST ?action=create|complete      chunked upload, any size up to 4 GB (what the page uses)
 * PUT  ?action=part
 * PUT  ?action=audio&ext=m4a        the sound of an uploaded video; ext=none marks it silent
 * GET  ?asset=audio.js              the page's audio extractor
 */
export async function handleUpload(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "GET" && url.searchParams.get("asset") === "audio.js") {
    return new Response(audioClient, {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" },
    });
  }
  if (request.method === "GET") return uploadPage(PART_BYTES, MAX_TRANSCRIBE_BYTES);
  if (request.method !== "POST" && request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  try {
    const q = url.searchParams;
    switch (q.get("action")) {
      case "create": {
        const body = await request.json<{ filename?: unknown; size?: unknown }>().catch(() => null);
        const record = newRecord(String(body?.filename ?? ""), Number(body?.size));
        const upload = await env.VIDEOS.createMultipartUpload(record.objectKey, {
          httpMetadata: { contentType: record.contentType },
        });
        await createRecord(env, record);
        return json({ id: record.id, uploadId: upload.uploadId, partSize: PART_BYTES });
      }
      case "part": {
        const record = await getRecord(env, q.get("id") ?? "");
        const part = Number(q.get("part"));
        if (record.state !== "uploading") throw new UserError("That upload is already complete.");
        if (!Number.isInteger(part) || part < 1 || part > 10_000 || !request.body) throw new UserError("Bad part.");
        const upload = env.VIDEOS.resumeMultipartUpload(record.objectKey, q.get("uploadId") ?? "");
        const done = await upload.uploadPart(part, request.body);
        return json({ partNumber: done.partNumber, etag: done.etag });
      }
      case "complete": {
        const record = await getRecord(env, q.get("id") ?? "");
        if (record.state === "uploaded") return json({ id: record.id, status: "uploaded" });
        const body = await request.json<{ parts?: R2UploadedPart[] }>().catch(() => null);
        if (!Array.isArray(body?.parts)) throw new UserError("Missing parts.");
        const object = await env.VIDEOS.resumeMultipartUpload(record.objectKey, q.get("uploadId") ?? "").complete(body.parts);
        if (object.size !== record.size) {
          throw new UserError(`Upload is incomplete: got ${object.size} of ${record.size} bytes. Upload the file again.`);
        }
        await markUploaded(env, record.id);
        return json({ id: record.id, status: "uploaded" });
      }
      case "audio": {
        const { id } = await getRecord(env, q.get("id") ?? "");
        const ext = q.get("ext") ?? "";
        if (ext === "none") {
          await updateRecord(env, id, (r) => { r.audio = "none"; });
          return json({ id, audio: "silent" });
        }
        const size = Number(request.headers.get("Content-Length"));
        if (!Object.hasOwn(AUDIO_TYPES, ext)) throw new UserError("Unsupported audio type.");
        if (!size || size > MAX_TRANSCRIBE_BYTES || !request.body) throw new UserError("The audio is empty or too large.");
        const type = ext as AudioExt;
        await env.VIDEOS.put(audioKey(id, type), request.body, { httpMetadata: { contentType: AUDIO_TYPES[type] } });
        await updateRecord(env, id, (r) => { r.audio = { ext: type, size }; });
        return json({ id, audio: "extracted" });
      }
      case null: {
        const type = request.headers.get("Content-Type") ?? "";
        if (type.startsWith("multipart/form-data")) {
          throw new UserError("Send the file as the raw request body, for example: curl -T video.mp4 '<this URL>?filename=video.mp4'");
        }
        const filename = q.get("filename") ?? "";
        if (IMAGE_TYPES[extensionOf(filename)]) return json(await storeImage(env, filename, Number(request.headers.get("Content-Length")), request.body), 201);
        const record = newRecord(filename, Number(request.headers.get("Content-Length")));
        await createRecord(env, record);
        await env.VIDEOS.put(record.objectKey, request.body, { httpMetadata: { contentType: record.contentType } });
        await markUploaded(env, record.id);
        return json({ id: record.id, name: record.name, status: "uploaded" }, 201);
      }
      default:
        return json({ error: "Unknown action" }, 400);
    }
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    return json({ error: "Upload failed. Try again." }, 500);
  }
}

/** Serves one video to Meta or the transcription provider from a signed, expiring link. */
export async function handleMedia(request: Request, env: Env, url: URL): Promise<Response> {
  const notFound = () => new Response("Not found", { status: 404 });
  const m = url.pathname.match(/^\/media\/(\d+)\/([0-9a-f]+)\/([a-z0-9]+-[a-z0-9]+\.([a-z0-9]+))$/);
  if (!m || (request.method !== "GET" && request.method !== "HEAD")) return notFound();
  const [, expires, sig, file, ext] = m as unknown as [string, string, string, string, string];
  if (!(await mediaLinkValid(env, file, expires, sig))) return notFound();

  const headers = new Headers({
    "Content-Type": VIDEO_TYPES[ext] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const key = `videos/${file}`;
  const head = await env.VIDEOS.head(key);
  if (!head) return notFound();
  headers.set("ETag", head.httpEtag);

  const range = request.headers.get("Range")?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = head.size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), end);
    } else {
      start = Math.max(0, head.size - Number(range[2]));
    }
    if (start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${head.size}` } });
    }
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${head.size}`);
  }
  const length = end - start + 1;
  headers.set("Content-Length", String(length));
  if (request.method === "HEAD") return new Response(null, { status, headers });
  const object = await env.VIDEOS.get(key, { range: { offset: start, length } });
  return object ? new Response(object.body, { status, headers }) : notFound();
}
