import { createMcpHandler } from "@modelcontextprotocol/server";
import { keyMatches } from "./auth";
import type { Env } from "./env";
import { iconResponse } from "./icon";
import { createServer } from "./tools";
import { handleMedia, handleUpload } from "./upload";

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/media/")) return handleMedia(request, env, url);

    // Apps fetch the logo without the key. It is the only thing served without one.
    if (url.pathname === "/icon.png" || url.pathname === "/favicon.ico") return iconResponse();

    const route = url.pathname.match(/^\/(mcp|upload)\/([^/]+)$/);
    // A wrong key looks the same as a page that does not exist.
    if (!route || !(await keyMatches(route[2]!, env))) return new Response("Not found", { status: 404 });
    if (route[1] === "upload") return handleUpload(request, env, url);

    const handler = createMcpHandler(() => createServer(env, url.origin));
    return handler.fetch(request);
  },
} satisfies ExportedHandler<Env>;
