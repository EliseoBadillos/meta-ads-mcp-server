import type { Env } from "./env";

const MIN_KEY_LENGTH = 24;
const enc = new TextEncoder();

export async function keyMatches(given: string, env: Env): Promise<boolean> {
  const expected = env.ACCESS_KEY?.trim();
  return !!expected && expected.length >= MIN_KEY_LENGTH && sameSecret(given, expected);
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function hmacKey(env: Env, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(`media-link:${env.ACCESS_KEY?.trim()}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * An expiring link to one video. Meta and the transcription provider download large files from it,
 * so it must not contain the access key. The path ends in the file extension because the
 * transcription provider reads the format from there.
 */
export async function signedMediaUrl(env: Env, origin: string, objectKey: string, ttlSeconds: number) {
  const file = objectKey.replace(/^videos\//, "");
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = hex(await crypto.subtle.sign("HMAC", await hmacKey(env, "sign"), enc.encode(`${file}:${expires}`)));
  return `${origin}/media/${expires}/${sig}/${file}`;
}

export async function mediaLinkValid(env: Env, file: string, expires: string, sig: string) {
  if (!env.ACCESS_KEY || !/^\d{1,12}$/.test(expires) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Number(expires) < Date.now() / 1000) return false;
  const bytes = Uint8Array.from(sig.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", await hmacKey(env, "verify"), bytes, enc.encode(`${file}:${expires}`));
}
