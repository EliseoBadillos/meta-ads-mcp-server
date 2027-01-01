/** A bar chart on white, a 256x256 PNG. Replace it with your own logo if you like. */
const ICON_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEAAQAAAAB0CZXLAAAASUlEQVR42u3YoREAIAwDwG7A/luyASAwNWAjPjbvc5danxQAAAAAAPFg1skAAAAAIsFtAAAAgETQGwAAAAB4Doo/CgAAAADSwQYJs4Lr2jvkyAAAAABJRU5ErkJggg==";

export function iconResponse(): Response {
  return new Response(Uint8Array.from(atob(ICON_PNG_BASE64), (c) => c.charCodeAt(0)), {
    headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" },
  });
}
