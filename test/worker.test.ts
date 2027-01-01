import { env as bindings } from "cloudflare:test";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signedMediaUrl } from "../src/auth";
import { CREATIVE_FEATURES, DOCUMENTED_FEATURES } from "../src/creative";
import { countLeads } from "../src/reads";
import { FIELDS } from "../src/fields";
import { WriteGraph } from "../src/graph";
import { applyTargeting } from "../src/targeting";

const KEY = "test-access-key-that-is-long-enough";
const ORIGIN = "https://w.example";
const base = { ...(bindings as any), META_TOKEN: "META-SECRET", AD_ACCOUNT_ID: "act_111", ACCESS_KEY: KEY, OPENROUTER_KEY: "OR-SECRET" };
const off = { ...base, WRITES_ENABLED: "false" };
const on = { ...base, WRITES_ENABLED: "true" };

type Call = { method: string; url: URL; body: any; auth: string | null };
let calls: Call[];
let respond: (c: Call) => unknown;

beforeEach(() => {
  calls = [];
  respond = () => ({});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
    const req = new Request(input, init);
    const raw = req.body ? await req.text() : "";
    const form = (req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(raw)) : raw;
    const call = { method: req.method, url: new URL(req.url), body: form, auth: req.headers.get("authorization") };
    calls.push(call);
    const out: any = respond(call);
    return out instanceof Response ? out : Response.json(out, { status: out?.error ? 400 : 200 });
  });
});
afterEach(() => vi.restoreAllMocks());

const hit = (path: string, init?: RequestInit, env: any = off) => worker.fetch(new Request(ORIGIN + path, init) as any, env, {} as any);

async function rpc(method: string, params: any, env: any = off) {
  const res = await hit(`/mcp/${KEY}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, env);
  const text = await res.text();
  return JSON.parse(text.startsWith("{") ? text : text.match(/^data: (\{.*)$/m)![1]!);
}
async function tool(name: string, args: any, env: any = off) {
  const { result, error } = await rpc("tools/call", { name, arguments: args }, env);
  if (error) return { error: error.message as string };
  const text = result.content[0].text as string;
  return result.isError ? { error: text } : { data: JSON.parse(text) };
}
const upload = async (name = "My clip.mp4", bytes = "0123456789") => {
  const res = await hit(`/upload/${KEY}?filename=${encodeURIComponent(name)}`, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } });
  return (await res.json<any>()).id as string;
};
const write = (name: string, args: any) => tool(name, { user_request: "Do it", ...args }, on) as Promise<any>;
const posts = () => calls.filter((c) => c.method !== "GET");

describe("access", () => {
  it("answers only with the right key", async () => {
    for (const p of ["/", "/mcp", "/mcp/", "/mcp/wrong", `/mcp/${KEY}/x`, "/upload/wrong", `/${KEY}`]) expect((await hit(p)).status).toBe(404);
    expect((await hit(`/mcp/${KEY}`, {}, { ...off, ACCESS_KEY: undefined })).status).toBe(404);
    expect((await hit(`/mcp/short`, {}, { ...off, ACCESS_KEY: "short" })).status).toBe(404);
    expect((await hit(`/upload/${KEY}`)).status).toBe(200);
  });
  it("serves the logo and points MCP clients to it", async () => {
    for (const p of ["/icon.png", "/favicon.ico"]) {
      const res = await hit(p);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect([...new Uint8Array(await res.arrayBuffer()).slice(1, 4)]).toEqual([80, 78, 71]);
    }
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.serverInfo.icons[0].src).toBe(`${ORIGIN}/icon.png`);
  });
  it("initializes and hides write tools unless WRITES_ENABLED is exactly true", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.serverInfo.name).toBe("meta-ads");
    const names = async (e: any) => (await rpc("tools/list", {}, e)).result.tools.map((t: any) => t.name);
    const reads = ["list_campaigns", "list_ad_sets", "list_ads", "list_creatives", "get_daily_insights", "get_performance", "rate_ads", "list_leads", "list_assets", "check_account", "get_change_history", "list_videos", "transcribe_video"];
    for (const w of [undefined, "false", "1", "TRUE", ""]) expect(await names({ ...off, WRITES_ENABLED: w })).toEqual(reads);
    expect(await names(on)).toEqual([...reads, "get_settings", "search_targeting", "list_audiences", "list_images", "create_campaign", "update_campaign",
      "create_ad_set", "update_ad_set", "create_ad", "update_ad", "create_creative", "update_creative", "duplicate", "set_status", "create_audience", "update_audience", "send_lead_results", "launch_video_ad"]);
    expect((await tool("set_status", { type: "ad", id: "5", status: "PAUSED" })).error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe("reads", () => {
  it("shapes insights, keeps the token out of URLs and output", async () => {
    respond = () => ({
      data: [{ date_start: "2026-12-01", account_currency: "USD", campaign_id: "1", campaign_name: "C", spend: "50.00", impressions: "1000", clicks: "20", cpm: "50", ctr: "2", cpc: "2.5",
        actions: [{ action_type: "lead", value: "4" }, { action_type: "onsite_conversion.lead_grouped", value: "4" }],
        results: [{ indicator: "actions:lead", values: [{ value: "4" }] }], cost_per_result: [{ indicator: "actions:lead", values: [{ value: "12.5" }] }] }],
      paging: { cursors: { after: "CUR" }, next: "https://graph.facebook.com/x?access_token=META-SECRET" },
    });
    const { data } = await tool("get_daily_insights", { since: "2026-12-01", until: "2026-12-02" });
    expect(data.rows[0]).toMatchObject({ date: "2026-12-01", spend: 50, cpm: 50, ctr: 2, cpc: 2.5, leads: 4, cost_per_lead: 12.5, results: [{ count: 4, cost_per_result: 12.5 }] });
    expect(data.next_cursor).toBe("CUR");
    expect(JSON.stringify(data)).not.toContain("SECRET");
    expect(calls[0]!.url.href).toContain("graph.facebook.com/v27.0/act_111/insights");
    expect(calls[0]!.url.searchParams.get("time_increment")).toBe("1");
    expect(calls[0]!.url.href).not.toContain("SECRET");
    expect(calls[0]!.auth).toBe("Bearer META-SECRET");
  });
  it("does not double count leads", () => {
    expect(countLeads([{ action_type: "lead", value: "3" }, { action_type: "offsite_conversion.fb_pixel_lead", value: "3" }])).toBe(3);
    expect(countLeads(undefined)).toBe(0);
  });
  it("converts budgets and refuses parents in other accounts", async () => {
    respond = (c) => c.url.pathname.endsWith("/campaigns") ? { data: [{ id: "1", daily_budget: "2550" }] } : { currency: "USD", account_id: "999" };
    expect((await tool("list_campaigns", {})).data.campaigns[0].daily_budget).toBe(25.5);
    expect((await tool("list_ads", { adset_id: "7" })).error).toMatch(/does not belong/);
  });
  it("names the missing secret", async () => {
    expect((await tool("list_campaigns", {}, { ...off, META_TOKEN: undefined })).error).toMatch(/META_TOKEN/);
  });
});

describe("library", () => {
  it("uploads in one request and in parts, and lists both", async () => {
    const a = await upload("Año 🎥.mp4");
    const size = 10 * 1024 * 1024 + 5;
    const { id, uploadId } = await (await hit(`/upload/${KEY}?action=create`, { method: "POST", body: JSON.stringify({ filename: "big.mov", size }) })).json<any>();
    let list = (await tool("list_videos", {})).data.videos;
    expect(list.find((v: any) => v.id === id).status).toBe("uploading");
    const parts = [];
    for (const [i, n] of [[1, size - 5], [2, 5]]) {
      const res = await hit(`/upload/${KEY}?${new URLSearchParams({ action: "part", id, uploadId, part: String(i) })}`, { method: "PUT", body: new Uint8Array(n!) });
      expect(res.status).toBe(200);
      parts.push(await res.json());
    }
    const done = await hit(`/upload/${KEY}?${new URLSearchParams({ action: "complete", id, uploadId })}`, { method: "POST", body: JSON.stringify({ parts }) });
    expect(done.status).toBe(200);
    list = (await tool("list_videos", {})).data.videos;
    expect(list.find((v: any) => v.id === id)).toMatchObject({ status: "uploaded", name: "big" });
    expect(list.find((v: any) => v.id === a)).toMatchObject({ status: "uploaded", name: "Año 🎥" });
  });
  it("rejects other file types and form posts", async () => {
    expect((await hit(`/upload/${KEY}?filename=x.exe`, { method: "PUT", body: "abc" })).status).toBe(400);
    const f = new FormData(); f.set("a", "b");
    expect((await hit(`/upload/${KEY}?filename=x.mp4`, { method: "POST", body: f })).status).toBe(400);
  });
  it("serves signed links with ranges, and nothing else", async () => {
    const id = await upload();
    const url = await signedMediaUrl(off, "", `videos/${id}.mp4`, 60);
    expect(url).not.toContain(KEY);
    expect(await (await hit(url)).text()).toBe("0123456789");
    const part = await hit(url, { headers: { range: "bytes=2-4" } });
    expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([206, "234", "bytes 2-4/10"]);
    expect(await (await hit(url, { headers: { range: "bytes=-3" } })).text()).toBe("789");
    expect((await hit(url.replace(/\/[0-9a-f]{64}\//, `/${"0".repeat(64)}/`))).status).toBe(404);
    expect((await hit(await signedMediaUrl(off, "", `videos/${id}.mp4`, -5))).status).toBe(404);
  });
  it("transcribes by streaming the file, saves it, and reuses it", async () => {
    const id = await upload("a.mov", "VIDEOBYTES");
    respond = () => ({ text: " Hola mundo " });
    expect((await tool("transcribe_video", { video_id: id, language: "es" })).data.transcript).toBe("Hola mundo");
    expect(calls[0]!.url.href).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(calls[0]!.body).toContain('name="file"; filename="media.mp4"');
    expect(calls[0]!.body).toContain("VIDEOBYTES\r\n--");
    expect((await tool("transcribe_video", { video_id: id })).data).toMatchObject({ already_saved: true, transcript: "Hola mundo" });
    expect(calls).toHaveLength(1);
    expect((await tool("list_videos", {})).data.videos.find((v: any) => v.id === id).status).toBe("transcribed");
  });
  it("tries the next model when one cannot take the file, but not on a billing error", async () => {
    const id = await upload();
    respond = (c) => (c.body.includes("openai/whisper-large-v3") ? { error: { message: "bad format" } } : { text: "ok" });
    expect((await tool("transcribe_video", { video_id: id })).data).toMatchObject({ transcript: "ok", model: "elevenlabs/scribe-v2" });
    calls = [];
    respond = () => Response.json({ error: { message: "add credits" } }, { status: 402 });
    expect((await tool("transcribe_video", { video_id: await upload() })).error).toMatch(/add credits/);
    expect(calls).toHaveLength(1);
  });
  it("sends the extracted audio when there is one, and never pays for a silent video", async () => {
    const put = (id: string, ext: string, body: string) => hit(`/upload/${KEY}?action=audio&id=${id}&ext=${ext}`, { method: "PUT", body, headers: { "content-length": String(body.length) } });
    const id = await upload("a.mp4", "VIDEOBYTES");
    expect((await put(id, "exe", "x")).status).toBe(400);
    expect((await put(id, "m4a", "SOUND")).status).toBe(200);
    respond = () => ({ text: "hi", usage: { cost: 0.0002 } });
    expect((await tool("transcribe_video", { video_id: id })).data).toMatchObject({ sent: "audio", cost_usd: 0.0002, model: "openai/whisper-large-v3" });
    expect(calls[0]!.body).toContain('filename="media.m4a"\r\nContent-Type: audio/mp4\r\n\r\nSOUND\r\n');
    expect(calls[0]!.body).not.toContain("VIDEOBYTES");
    const quiet = await upload();
    await put(quiet, "none", "");
    calls = [];
    expect((await tool("transcribe_video", { video_id: quiet })).error).toMatch(/no sound/);
    expect(calls).toHaveLength(0);
    const list = (await tool("list_videos", {})).data.videos;
    expect(list.find((v: any) => v.id === quiet).audio).toBe("silent");
  });
  it("records a failed transcription", async () => {
    const id = await upload();
    respond = () => ({ error: { message: "no credits" } });
    expect((await tool("transcribe_video", { video_id: id })).error).toMatch(/no credits/);
    expect((await tool("list_videos", {})).data.videos.find((v: any) => v.id === id).transcript).toBe("failed");
  });
});

describe("rules every write follows", () => {
  it("cannot delete, and creates only paused objects", async () => {
    const g = new WriteGraph(on);
    const blocked: [string, any][] = [
      ["123", { method: "delete" }], ["123", { METHOD: "DELETE" }], ["123", { _method: "delete" }], ["123", { "method[]": "delete" }],
      ["123", { status: "DELETED" }], ["123", { status: "deleted" }], ["123", { status: ["DELETED"] }], ["123", { access_token: "x" }], ["123", { batch: [] }],
      ["act_111/ads", { name: "x" }], ["act_111/ads", { status: "ACTIVE" }], ["act_111/adsets", { status: "ACTIVE" }], ["act_111/campaigns", {}],
      ["act_111/ads", { status: "PAUSED", adset_spec: {} }], ["5/copies", {}], ["5/copies", { status_option: "INHERITED_FROM_SOURCE" }], ["5/copies", { status_option: "ACTIVE" }],
    ];
    for (const [path, params] of blocked) expect(() => g.post(path, params), JSON.stringify([path, params])).toThrow();
    expect(() => new WriteGraph(off)).toThrow(/Writes are off/);
    expect(calls).toHaveLength(0);
  });
  it("never offers a control, status or budget field as a free-form field", () => {
    const banned = ["method", "status", "configured_status", "access_token", "batch", "execution_options", "account_id", "daily_budget", "lifetime_budget", "adset_budgets", "adset_spec", "campaign_spec"];
    for (const [kind, list] of Object.entries(FIELDS)) expect(list.filter((f) => banned.includes(f)), kind).toEqual([]);
  });
  it("refuses them on every tool that takes fields", async () => {
    respond = () => ({ id: "1200000000001", name: "X", account_id: "111", currency: "USD", data: [] });
    const at = "1200000000001";
    const tools: [string, any, string][] = [
      ["update_campaign", { campaign: at }, "fields"], ["update_ad_set", { ad_set: at }, "fields"], ["update_ad", { ad: at }, "fields"], ["update_audience", { audience: at }, "fields"],
      ["update_ad", { ad: at }, "creative_fields"], ["create_ad", { name: "n", ad_set: at, image_hash: "h", page_id: "5", link: "https://x.co" }, "fields"],
      ["create_creative", { name: "n", image_hash: "h", page_id: "5", link: "https://x.co" }, "creative_fields"],
      ["create_campaign", { name: "n", objective: "OUTCOME_LEADS" }, "fields"], ["create_audience", { name: "n", type: "customer_list" }, "fields"],
    ];
    for (const [name, args, key] of tools) for (const f of ["method", "status", "daily_budget", "adset_budgets"]) {
      expect((await write(name, { ...args, [key]: { [f]: "delete" } })).error, `${name} ${f}`).toMatch(/cannot be set through fields/);
    }
    expect(posts()).toHaveLength(0);
  });
});

describe("status", () => {
  it("pauses and archives, but refuses other accounts, deletion and archived objects", async () => {
    let o: any = { id: "7", name: "S", account_id: "111", status: "ACTIVE" };
    respond = (c) => { if (c.method === "POST") o.status = c.body.status; return o; };
    for (const type of ["campaign", "ad_set", "ad"]) {
      o.status = "ACTIVE";
      expect((await write("set_status", { type, id: "7", status: "PAUSED" })).data).toMatchObject({ previous_status: "ACTIVE", status: "PAUSED" });
      expect((await write("set_status", { type, id: "7", status: "ARCHIVED" })).data.status).toBe("ARCHIVED");
    }
    const n = posts().length;
    expect((await write("set_status", { type: "ad", id: "7", status: "ACTIVE" })).error).toMatch(/ARCHIVED/);
    expect((await write("set_status", { type: "ad", id: "7", status: "DELETED" })).error).toBeTruthy();
    o = { id: "7", account_id: "222", status: "PAUSED" };
    expect((await write("set_status", { type: "ad", id: "7", status: "ACTIVE" })).error).toMatch(/does not belong/);
    expect(posts()).toHaveLength(n);
  });
});

describe("launch", () => {
  const spec = { page_id: "55", instagram_user_id: "66", video_data: { video_id: "1", title: "Head", message: "Primary", link_description: "Desc", retailer_item_ids: ["sku"], call_to_action: { type: "SIGN_UP", value: { link: "https://x.co/a", lead_gen_form_id: "77", product_link: "p" } } } };
  const sourceAd = (over: any = {}, creative: any = {}) => ({ id: "9000000001", name: "Winner", account_id: "111", campaign_id: "3", campaign: { name: "Camp" }, adset_id: "7", adset: { name: "Set", ...over }, status: "ACTIVE",
    tracking_specs: [{ "action.type": ["offsite_conversion"], fb_pixel: ["88"] }, { "action.type": ["post_engagement"], post: ["1"] }],
    creative: { id: "4", product_set_id: "123", url_tags: "utm=1", object_story_spec: spec, ...creative } });

  function meta(opts: { ad?: any; matches?: any[]; video?: string; refuse?: string; readback?: any } = {}) {
    const ad = opts.ad ?? sourceAd();
    respond = (c) => {
      const p = c.url.pathname.replace("/v27.0/", "");
      if (c.method === "POST") {
        if (p === "act_111/advideos") return { id: "500" };
        if (p === "act_111/adcreatives") return opts.refuse && c.body.degrees_of_freedom_spec.includes(opts.refuse) ? { error: { message: "Invalid parameter", code: 100, error_user_msg: `The field ${opts.refuse} is deprecated` } } : { id: "600" };
        if (p === "act_111/ads") return { id: "700" };
        throw new Error(`unexpected POST ${p}`);
      }
      if (p === "act_111/ads") return { data: opts.matches ?? [{ id: ad.id, name: ad.name }] };
      if (p === ad.id) return ad;
      if (p === "500") return { status: { video_status: opts.video ?? "ready" } };
      if (p === "500/thumbnails") return { data: [{ uri: "https://t/1.jpg" }, { uri: "https://t/2.jpg", is_preferred: true }] };
      if (p === "600") return opts.readback ?? { contextual_multi_ads: { enroll_status: "OPT_OUT" }, degrees_of_freedom_spec: {} };
      if (p === "700") return { status: "PAUSED", campaign_id: "3", adset_id: "7" };
      throw new Error(`unexpected GET ${p}`);
    };
  }
  const sent = (edge: string) => posts().filter((c) => c.url.pathname.endsWith(edge)).at(-1)?.body;

  it("copies the ad, paused, with everything opted out and no catalog", async () => {
    meta({ refuse: "pac_relaxation" });
    const id = await upload("New video.mp4");
    const { data } = await write("launch_video_ad", { video_id: id, source_ad: "Winner" });
    expect(data).toMatchObject({ launched: true, ad_id: "700", status: "PAUSED", ad_set: { id: "7" }, campaign: { id: "3" }, catalog_attached: false, enhancements: { not_accepted_by_meta: ["pac_relaxation"] } });

    const c = sent("/adcreatives");
    expect(JSON.parse(c.object_story_spec)).toEqual({ page_id: "55", instagram_user_id: "66", video_data: { video_id: "500", image_url: "https://t/2.jpg", title: "Head", message: "Primary", link_description: "Desc", call_to_action: { type: "SIGN_UP", value: { link: "https://x.co/a", lead_gen_form_id: "77" } } } });
    const features = JSON.parse(c.degrees_of_freedom_spec).creative_features_spec;
    expect(Object.keys(features).sort()).toEqual(CREATIVE_FEATURES.filter((f) => f !== "pac_relaxation").sort());
    expect(new Set(Object.values<any>(features).map((v) => v.enroll_status))).toEqual(new Set(["OPT_OUT"]));
    expect(JSON.parse(c.contextual_multi_ads)).toEqual({ enroll_status: "OPT_OUT" });
    expect(c.url_tags).toBe("utm=1");
    expect(JSON.stringify(c)).not.toMatch(/product_set_id|retailer_item_ids|"sku"/);

    const ad = sent("/ads");
    expect(ad).toMatchObject({ status: "PAUSED", adset_id: "7", name: "New video" });
    expect(JSON.parse(ad.tracking_specs)).toEqual([{ "action.type": ["offsite_conversion"], fb_pixel: ["88"] }]);
    expect(sent("/advideos").file_url).toMatch(/^https:\/\/w\.example\/media\//);
    expect(sent("/advideos").file_url).not.toContain(KEY);
    expect(calls.every((x) => x.method === "GET" || x.method === "POST")).toBe(true);
    expect(calls.length).toBeLessThan(50);

    const again = await write("launch_video_ad", { video_id: id, source_ad: "Winner" });
    expect(again.error).toMatch(/already in that ad set/);
    expect(posts().filter((x) => x.url.pathname.endsWith("/ads"))).toHaveLength(1);
  });

  it("uses the first text of a multi-text ad and reports the rest", async () => {
    meta({ ad: sourceAd({}, { object_story_spec: { page_id: "55" }, asset_feed_spec: { titles: [{ text: "T1" }, { text: "T2" }], bodies: [{ text: "B1" }], descriptions: [{ text: "D1" }], link_urls: [{ website_url: "https://x.co" }], call_to_action_types: ["LEARN_MORE"] } }) });
    const { data } = await write("launch_video_ad", { video_id: await upload(), source_ad: "9000000001" });
    expect(data.copied).toMatchObject({ headline: "T1", primary_text: "B1", description: "D1", cta: "LEARN_MORE", link: "https://x.co" });
    expect(data.source_text_variants_not_copied).toEqual({ headlines: ["T2"] });
  });

  it("falls back to the documented enhancement list when Meta rejects the list without naming a key", async () => {
    meta();
    const normal = respond;
    respond = (c) => c.url.pathname.endsWith("/adcreatives") && c.body.degrees_of_freedom_spec.includes("wa_mm_image_filtering")
      ? { error: { message: "Param degrees_of_freedom_spec[creative_features_spec] is invalid", code: 100 } } : normal(c);
    expect((await write("launch_video_ad", { video_id: await upload(), source_ad: "Winner" })).data.launched).toBe(true);
    expect(Object.keys(JSON.parse(sent("/adcreatives").degrees_of_freedom_spec).creative_features_spec).sort()).toEqual([...DOCUMENTED_FEATURES].sort());
    expect(DOCUMENTED_FEATURES.every((f) => CREATIVE_FEATURES.includes(f))).toBe(true);
  });

  it("asks which ad when the name is ambiguous", async () => {
    meta({ matches: [{ id: "1", name: "Winner" }, { id: "2", name: "winner" }] });
    expect((await write("launch_video_ad", { video_id: await upload(), source_ad: "Winner" })).error).toMatch(/2 ads match/);
    expect(posts()).toHaveLength(0);
  });

  it("stops before the ad when Meta switches something on, or the ad set has a catalog", async () => {
    meta({ readback: { degrees_of_freedom_spec: { creative_features_spec: { video_auto_crop: { enroll_status: "OPT_IN" } } } } });
    expect((await write("launch_video_ad", { video_id: await upload(), source_ad: "Winner" })).error).toMatch(/video_auto_crop/);
    meta({ ad: sourceAd({ promoted_object: { product_set_id: "1" } }) });
    expect((await write("launch_video_ad", { video_id: await upload(), source_ad: "Winner" })).error).toMatch(/catalog/);
    expect(sent("/ads")).toBeUndefined();
  });

  it("does nothing on Meta while writes are off", async () => {
    meta();
    expect((await tool("launch_video_ad", { video_id: await upload(), source_ad: "Winner" }, off)).error).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("resumes after slow processing without uploading twice", async () => {
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: any) => { queueMicrotask(f); return 0; }) as any);
    meta({ video: "processing" });
    const input = { video_id: await upload(), source_ad: "Winner" };
    expect((await write("launch_video_ad", input)).data).toMatchObject({ launched: false });
    meta();
    expect((await write("launch_video_ad", input)).data.launched).toBe(true);
    expect(posts().filter((x) => x.url.pathname.endsWith("/advideos"))).toHaveLength(1);
    expect(posts().filter((x) => x.url.pathname.endsWith("/ads"))).toHaveLength(1);
  });
});

describe("who asked for the change", () => {
  const ID = "5000000001";
  let o: any;
  beforeEach(() => {
    o = { id: ID, name: "Set", account_id: "111", daily_budget: "10000", status: "ACTIVE", targeting: { geo_locations: { countries: ["US"] }, age_min: 25, age_max: 50 },
      creative: { id: "4" }, object_story_spec: { page_id: "5", link_data: { link: "https://x.co", name: "Old", message: "M", call_to_action: { type: "SIGN_UP" } } } };
    respond = (c) => {
      if (c.method === "POST") { Object.assign(o, c.body); return { success: true }; }
      return c.url.pathname.endsWith("act_111") ? { currency: "USD" } : o;
    };
  });
  const idea = (name: string, args: any) => tool(name, args, on) as Promise<any>;

  it("does what the user asked right away, whatever the size", async () => {
    expect((await write("update_ad_set", { ad_set: ID, daily_budget: 500 })).data).toMatchObject({ changed: true, before: { daily_budget: 100 }, after: { daily_budget: 500 } });
    expect((await write("update_campaign", { campaign: ID, lifetime_budget: 900 })).data.changed).toBe(true);
    expect(posts().map((c) => c.body)).toEqual([{ daily_budget: "50000" }, { lifetime_budget: "90000" }]);
  });
  it("lists the changes instead when nobody asked", async () => {
    const r = (await idea("update_ad_set", { ad_set: ID, daily_budget: 120, name: "New", targeting: { age_max: 40 } })).data;
    expect(r.changed).toBe(false);
    expect(r.proposal).toContain('Change ad set "Set"\n');
    for (const line of ["• name: Set → New", "• daily budget: 100 USD → 120 USD (+20%)", "• Age and gender: 25 to 50, all genders → 25 to 40, all genders"]) expect(r.proposal).toContain(line);
    expect(r.proposal).not.toContain("Locations");
    expect((await idea("set_status", { type: "ad", id: ID, status: "ARCHIVED" })).data.proposal).toContain("• status: ACTIVE → ARCHIVED (permanent)");
    expect((await idea("update_ad", { ad: ID, headline: "Hi" })).data.proposal).toContain("• headline: Old → Hi");
  });
  it("covers every tool that can change the account", async () => {
    const all = (await rpc("tools/list", {}, on)).result.tools.filter((t: any) => !t.annotations.readOnlyHint && t.name !== "transcribe_video");
    const args: Record<string, any> = {
      create_campaign: { name: "N", objective: "OUTCOME_LEADS", ad_set: { name: "A", daily_budget: 5 } }, update_campaign: { campaign: ID, name: "N" }, create_ad_set: { name: "N", campaign: ID }, update_ad_set: { ad_set: ID, name: "N" },
      create_ad: { name: "N", ad_set: ID }, update_ad: { ad: ID, name: "N" }, create_creative: { name: "N" }, update_creative: { creative_id: "4", name: "N" }, duplicate: { type: "ad", source: ID },
      set_status: { type: "ad", id: ID, status: "PAUSED" }, create_audience: { name: "N", type: "customer_list", customers: [{ email: "jane@example.com" }] }, update_audience: { audience: ID, name: "N" }, launch_video_ad: { video_id: "v", source_ad: ID }, send_lead_results: { dataset_id: "88", leads: [{ email: "jane@example.com", stage: "Customer" }] },
    };
    expect(all.map((t: any) => t.name).sort()).toEqual(Object.keys(args).sort());
    for (const t of all) for (const extra of [{}, { user_request: "" }, { user_request: "  " }]) {
      expect(t.inputSchema.properties, t.name).toHaveProperty("user_request");
      const r = await idea(t.name, { ...args[t.name], ...extra });
      if (extra.user_request === undefined) expect(r.data, t.name).toMatchObject({ changed: false, proposal: expect.stringContaining("•") });
      expect(JSON.stringify(r)).not.toContain("jane@");
    }
    expect(posts()).toHaveLength(0);
  });
});

describe("creating campaigns and ad sets", () => {
  const SRC = "1200000000001";
  const CBO = "1200000000002";
  const ABO = "1200000000003";
  const campaign = (o: any = {}) => ({ id: ABO, name: "Leads ABO", account_id: "111", objective: "OUTCOME_LEADS", status: "ACTIVE", buying_type: "AUCTION", special_ad_categories: [], ...o });
  const cbo = campaign({ id: CBO, name: "Leads CBO", daily_budget: "5000", bid_strategy: "LOWEST_COST_WITHOUT_CAP" });
  const targeting = {
    geo_locations: { cities: [{ key: "1", name: "Miami", region: "Florida", radius: 25, distance_unit: "mile" }], location_types: ["home", "recent"] },
    age_min: 25, age_max: 55, genders: [2], user_os: ["iOS"],
    custom_audiences: [{ id: "9", name: "Site visitors" }], flexible_spec: [{ interests: [{ id: "8", name: "Fitness" }] }],
    publisher_platforms: ["facebook", "instagram"], facebook_positions: ["feed"], instagram_positions: ["reels"], brand_safety_content_filter_levels: ["FACEBOOK_STANDARD"],
  };
  const source = (o: any = {}) => ({ id: SRC, name: "Miami women", account_id: "111", targeting, optimization_goal: "OFFSITE_CONVERSIONS", billing_event: "IMPRESSIONS", promoted_object: { pixel_id: "88", custom_event_type: "LEAD" }, destination_type: "UNDEFINED", attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 7 }], daily_budget: "3000", campaign: campaign(), ...o });
  let objects: Record<string, any>;
  let refuse: (c: Call) => boolean;
  let taken: string;
  beforeEach(async () => {
    objects = { [SRC]: source(), [ABO]: campaign(), [CBO]: cbo };
    refuse = () => false;
    taken = "other";
    respond = (c) => {
      const p = c.url.pathname.replace("/v27.0/", "");
      if (c.method === "POST") {
        if (refuse(c)) return { error: { message: "Invalid parameter", code: 100 } };
        if (c.body.execution_options) return { success: true };
        return { id: p === "act_111/campaigns" ? "901" : "902" };
      }
      if (p === "act_111") return { currency: "USD" };
      if (p === "act_111/adsets") return { data: [{ id: SRC, name: "Miami women" }] };
      if (p === "act_111/campaigns") return { data: Object.values(objects).filter((o) => o.objective) };
      if (p.endsWith("/adsets")) return { data: [{ id: "77", name: taken }] };
      if (objects[p]) return objects[p];
      throw new Error(`unexpected GET ${p}`);
    };
  });
  const made = () => posts().filter((c) => !c.body.execution_options);
  const checks = () => posts().filter((c) => c.body.execution_options === '["validate_only"]');
  const J = JSON.parse;

  it("creates a campaign and ad set, paused, copying objective, targeting and placements", async () => {
    const r = await write("create_campaign", { name: "New leads", copy_from_ad_set: "Miami women", ad_set: { name: "Copy", daily_budget: 40.5 } });
    expect(r).toMatchObject({ data: { campaign_id: "901", adset_id: "902", status: "PAUSED" } });
    expect(checks()).toHaveLength(2);
    expect(posts().slice(0, 2)).toEqual(checks()); // Checked before anything is made.
    const [c, a] = made();
    expect(made()).toHaveLength(2);
    expect(c!.body).toEqual({ name: "New leads", objective: "OUTCOME_LEADS", status: "PAUSED", buying_type: "AUCTION", special_ad_categories: "[]", is_adset_budget_sharing_enabled: "false" });
    expect(a!.body).toMatchObject({ name: "Copy", status: "PAUSED", campaign_id: "901", daily_budget: "4050", bid_strategy: "LOWEST_COST_WITHOUT_CAP", optimization_goal: "OFFSITE_CONVERSIONS", billing_event: "IMPRESSIONS" });
    expect(a!.body).not.toHaveProperty("destination_type");
    expect(J(a!.body.promoted_object)).toEqual({ pixel_id: "88", custom_event_type: "LEAD" });
    // Identical apart from the two switches Meta would otherwise turn on for a new ad set.
    expect(J(a!.body.targeting)).toEqual({ ...targeting, targeting_automation: { advantage_audience: 0, individual_setting: { device: 0 } } });
    expect(calls.every((x) => x.method === "GET" || x.method === "POST")).toBe(true);
  });

  it("reports exactly what was copied", async () => {
    const { data } = await tool("create_campaign", { user_request: "Do it", name: "N", copy_from_ad_set: SRC, ad_set: { name: "Copy", daily_budget: 40 } }, on);
    expect(data.details).toMatchObject({ "Ad set budget": "40 USD per day", "Age and gender": "25 to 55, women", Audiences: "Site visitors", "Detailed targeting": "interests: Fitness", "Advantage+ audience": "Off", "Special ad categories": "None declared", Placements: "publisher platforms: facebook, instagram\nfacebook positions: feed\ninstagram positions: reels" });
    expect(data.details.Locations).toContain("Miami, Florida (+25 mile)");
    expect(data.details["Other targeting"]).toContain("brand safety content filter levels");
  });

  it("keeps Advantage+ audience, caps, and special ad categories from the source", async () => {
    objects[SRC] = source({ targeting: { ...targeting, targeting_automation: { advantage_audience: 1 } }, bid_strategy: "COST_CAP", bid_amount: 1500, campaign: campaign({ special_ad_categories: ["HOUSING"], special_ad_category_country: ["US"] }) });
    await write("create_campaign", { name: "N", copy_from_ad_set: SRC, daily_budget: 100, special_ad_categories: ["CREDIT"], ad_set: { name: "Copy" } });
    const [c, a] = made();
    expect(c!.body).toMatchObject({ daily_budget: "10000", bid_strategy: "COST_CAP" });
    expect(J(c!.body.special_ad_categories)).toEqual(["HOUSING", "CREDIT"]);
    expect(a!.body.bid_amount).toBe("1500");
    expect(a!.body).not.toHaveProperty("daily_budget");
    expect(J(a!.body.targeting).targeting_automation.advantage_audience).toBe(1);
  });

  it("adds an ad set to an existing campaign and respects who holds the budget", async () => {
    const add = (o: any) => write("create_ad_set", { name: "Copy", copy_from_ad_set: SRC, ...o });
    expect((await add({ campaign: "Leads CBO", daily_budget: 20 })).error).toMatch(/campaign budget/);
    expect((await add({ campaign: ABO })).error).toMatch(/daily_budget/);
    objects[ABO] = campaign({ objective: "OUTCOME_SALES" });
    expect((await add({ campaign: ABO, daily_budget: 20 })).error).toMatch(/same objective/);
    objects[ABO] = campaign({ account_id: "222" });
    expect((await add({ campaign: ABO, daily_budget: 20 })).error).toMatch(/does not belong/);
    expect(posts()).toHaveLength(0);
    expect((await add({ campaign: "Leads CBO" })).data).toMatchObject({ campaign_id: CBO, adset_id: "902" });
    expect(made()).toHaveLength(1);
    expect(made()[0]!.body).not.toHaveProperty("daily_budget");
  });

  it("creates from given settings without copying", async () => {
    const settings = { targeting: { locations: { countries: ["US"] }, age_min: 30 }, optimization_goal: "OFFSITE_CONVERSIONS", pixel_id: "88", conversion_event: "LEAD" };
    const r = await write("create_campaign", { name: "N", objective: "OUTCOME_LEADS", ad_set: { name: "A", daily_budget: 20, ...settings } });
    expect(r.data.adset_id).toBe("902");
    expect(J(made()[1]!.body.targeting)).toEqual({ geo_locations: { countries: ["US"] }, age_min: 30, age_max: 65, targeting_automation: { advantage_audience: 0 } });
    expect((await write("create_campaign", { name: "Alone", objective: "OUTCOME_LEADS", daily_budget: 20 })).data).toMatchObject({ campaign_id: "901", adset_id: null });
  });

  it("copies an ad set with changed parts, and creates one with a lifetime budget, bid cap and schedule", async () => {
    await write("create_ad_set", { name: "Men", campaign: ABO, copy_from_ad_set: SRC, daily_budget: 20, targeting: { gender: "men", placements: "automatic", locations: { zip_codes: ["US:33101"] } } });
    const t = J(made()[0]!.body.targeting);
    expect(t).toMatchObject({ genders: [1], geo_locations: { zips: [{ key: "US:33101" }] }, age_min: 25, age_max: 55, custom_audiences: targeting.custom_audiences });
    expect(t).not.toHaveProperty("publisher_platforms");
    const base = { name: "Life", campaign: ABO, lifetime_budget: 500, optimization_goal: "LEAD_GENERATION", destination_type: "ON_AD", page_id: "55", targeting: { locations: { countries: ["US"] } } };
    expect((await write("create_ad_set", base)).error).toMatch(/end_time/);
    expect((await write("create_ad_set", { ...base, end_time: "2027-02-01T00:00:00-0500", bid_amount: 15 })).error).toMatch(/bid_strategy/);
    await write("create_ad_set", { ...base, end_time: "2027-02-01T00:00:00-0500", bid_strategy: "COST_CAP", bid_amount: 15, fields: { attribution_spec: [{ event_type: "CLICK_THROUGH", window_days: 1 }] } });
    expect(made().at(-1)!.body).toMatchObject({ status: "PAUSED", lifetime_budget: "50000", bid_strategy: "COST_CAP", bid_amount: "1500", destination_type: "ON_AD", promoted_object: '{"page_id":"55"}', attribution_spec: '[{"event_type":"CLICK_THROUGH","window_days":1}]' });
  });

  it("makes nothing if Meta refuses the check, or the name is taken", async () => {
    const args = { name: "N", copy_from_ad_set: SRC, ad_set: { name: "Copy", daily_budget: 40 } };
    refuse = (c) => c.url.pathname.endsWith("/adsets");
    expect((await write("create_campaign", args)).error).toMatch(/Invalid parameter/);
    refuse = () => false;
    expect((await write("create_campaign", { ...args, name: "Leads ABO" })).error).toMatch(/already an object of type campaign named "Leads ABO"/);
    taken = "Copy";
    expect((await write("create_ad_set", { name: "Copy", campaign: ABO, daily_budget: 20, copy_from_ad_set: SRC })).error).toMatch(/already an object of type ad set named "Copy"/);
    expect(made()).toHaveLength(0);
  });

  it("says so when the campaign was made but its ad set was not", async () => {
    refuse = (c) => c.body.campaign_id === "901";
    expect((await write("create_campaign", { name: "N", copy_from_ad_set: SRC, ad_set: { name: "Copy", daily_budget: 40 } })).error).toMatch(/campaign was created, paused, as 901, but the ad set was not/);
  });

  it("refuses catalogs, old objectives, and unclear requests", async () => {
    const go = (o: any) => write("create_campaign", { name: "N", ad_set: { name: "Copy", daily_budget: 40 }, ...o });
    objects[SRC] = source({ promoted_object: { product_set_id: "5" } });
    expect((await go({ copy_from_ad_set: SRC })).error).toMatch(/catalog/);
    objects[SRC] = source({ campaign: campaign({ objective: "CONVERSIONS" }) });
    expect((await go({ copy_from_ad_set: SRC })).error).toMatch(/old objective/);
    expect((await go({ objective: "OUTCOME_LEADS" })).error).toMatch(/optimization_goal, or copy_from_ad_set/);
    expect((await go({ copy_from_ad_set: SRC, daily_budget: 10 })).error).toBeTruthy();
    expect((await write("create_campaign", { name: "N" })).error).toMatch(/objective/);
    expect(posts()).toHaveLength(0);
  });
});

describe("targeting", () => {
  const now = { geo_locations: { countries: ["US"] }, age_min: 25, age_max: 50, interests: [{ id: "1" }], custom_audiences: [{ id: "9" }], publisher_platforms: ["facebook"], facebook_positions: ["feed"], targeting_automation: { advantage_audience: 0 } };
  it("changes only the given parts", () => {
    expect(applyTargeting(now, { gender: "women" })).toEqual({ ...now, genders: [2] });
    expect(applyTargeting({ ...now, genders: [2] }, { gender: "all" })).toEqual(now);
    expect(applyTargeting(now, { custom_audiences: [] })).not.toHaveProperty("custom_audiences");
    const t = applyTargeting(now, { detailed_targeting: [{ interests: [{ id: "5" }] }], placements: { publisher_platforms: ["instagram"], instagram_positions: ["reels"] } });
    expect(t).toMatchObject({ flexible_spec: [{ interests: [{ id: "5" }] }], publisher_platforms: ["instagram"], instagram_positions: ["reels"] });
    expect(t).not.toHaveProperty("interests");
    expect(t).not.toHaveProperty("facebook_positions");
  });
  it("builds every kind of location", () => {
    const t = applyTargeting({}, { locations: { states: ["3852"], cities: [{ key: "2420605", radius: 25 }], zip_codes: ["US:33101"], places: [{ latitude: 25.7, longitude: -80.2, radius: 5, unit: "kilometer" }, { address: "1 Main St, Miami" }] }, excluded_locations: { countries: ["CA"] } });
    expect(t.geo_locations).toEqual({ regions: [{ key: "3852" }], cities: [{ key: "2420605", radius: 25, distance_unit: "mile" }], zips: [{ key: "US:33101" }], custom_locations: [{ latitude: 25.7, longitude: -80.2, radius: 5, distance_unit: "kilometer" }, { address_string: "1 Main St, Miami" }] });
    expect(t.excluded_geo_locations).toEqual({ countries: ["CA"] });
    expect(() => applyTargeting({}, { locations: { places: [{ latitude: 1 }] } })).toThrow(/address/);
  });
  it("switches Advantage+ audience on and off without losing the ages", () => {
    const on = applyTargeting(now, { advantage_audience: true });
    expect(on).toMatchObject({ age_min: 18, age_max: 65, age_range: [25, 50], targeting_automation: { advantage_audience: 1 } });
    const back = applyTargeting(on, { advantage_audience: false });
    expect(back).toMatchObject({ age_min: 25, age_max: 50, targeting_automation: { advantage_audience: 0 } });
    expect(back).not.toHaveProperty("age_range");
    expect(() => applyTargeting(on, { age_max: 40 })).toThrow(/Advantage/);
  });
});

describe("ads, creatives and images", () => {
  const SET = "1300000000001";
  const AD = "1300000000002";
  const J = JSON.parse;
  let creative: any;
  let readback: any;
  beforeEach(() => {
    readback = { contextual_multi_ads: { enroll_status: "OPT_OUT" } };
    creative = { id: "4", account_id: "111", url_tags: "utm=1", object_story_spec: { page_id: "55", link_data: { image_hash: "old", picture: "https://t/x.jpg", link: "https://x.co", name: "Head", message: "Text", call_to_action: { type: "SIGN_UP", value: { link: "https://x.co" } } } } };
    respond = (c) => {
      const p = c.url.pathname.replace("/v27.0/", "");
      if (c.method === "POST") {
        if (p === "act_111/adimages") return { images: { "a.png": { hash: "HASH" } } };
        return { id: p === "act_111/adcreatives" ? "600" : "700", success: true };
      }
      if (p === SET) return { id: SET, name: "Set", account_id: "111", campaign: { id: "3", name: "C" } };
      if (p === `${SET}/ads`) return { data: [{ id: "1", name: "Taken" }] };
      if (p === AD) return { id: AD, name: "Ad", account_id: "111", status: "ACTIVE", creative };
      if (p === "600") return readback;
      if (p === "700") return { status: "PAUSED" };
      if (p === "4") return creative;
      throw new Error(`unexpected GET ${p}`);
    };
  });
  const sent = (edge: string) => posts().filter((c) => c.url.pathname.endsWith(edge)).at(-1)?.body;
  const story = () => J(sent("/adcreatives").object_story_spec);

  it("makes a paused image ad from the library and uploads the image once", async () => {
    const image = await upload("Photo.png");
    expect((await write("list_images", {})).data.images[0]).toMatchObject({ id: image, name: "Photo", meta_image_hash: null });
    const args = { ad_set: SET, image_id: image, page_id: "55", headline: "H", primary_text: "P", description: "D", cta: "LEARN_MORE", link: "https://x.co/a", url_parameters: "utm=2", enhancements_on: ["image_touchups"], multi_advertiser_ads: true };
    readback = { contextual_multi_ads: { enroll_status: "OPT_IN" }, degrees_of_freedom_spec: { creative_features_spec: { image_touchups: { enroll_status: "OPT_IN" } } } };
    expect((await write("create_ad", { name: "One", ...args })).data).toMatchObject({ done: true, ad_id: "700", status: "PAUSED", enhancements: { switched_on: ["image_touchups"] }, multi_advertiser_ads: "on" });
    expect(story()).toEqual({ page_id: "55", link_data: { image_hash: "HASH", link: "https://x.co/a", name: "H", description: "D", message: "P", call_to_action: { type: "LEARN_MORE", value: { link: "https://x.co/a" } } } });
    expect(sent("/adcreatives").url_tags).toBe("utm=2");
    const f = J(sent("/adcreatives").degrees_of_freedom_spec).creative_features_spec;
    expect(Object.entries<any>(f).filter(([, v]) => v.enroll_status === "OPT_IN").map(([k]) => k)).toEqual(["image_touchups"]);
    expect(sent("/ads")).toMatchObject({ status: "PAUSED", adset_id: SET, name: "One" });
    expect(sent("/adimages")).toContain("0123456789");
    await write("create_ad", { name: "Two", ...args });
    expect(posts().filter((c) => c.url.pathname.endsWith("/adimages"))).toHaveLength(1);
    expect((await write("create_ad", { name: "Taken", ...args })).error).toMatch(/already an object/);
  });
  it("refuses enhancements nobody asked for", async () => {
    readback = { degrees_of_freedom_spec: { creative_features_spec: { text_optimizations: { enroll_status: "OPT_IN" } } } };
    expect((await write("create_ad", { name: "N", ad_set: SET, copy_from_ad: AD })).error).toMatch(/text_optimizations/);
    expect(sent("/ads")).toBeUndefined();
  });
  it("edits an ad's text by giving it a new creative, keeping the rest", async () => {
    creative.degrees_of_freedom_spec = { creative_features_spec: { inline_comment: { enroll_status: "OPT_IN" } } };
    readback = { degrees_of_freedom_spec: creative.degrees_of_freedom_spec };
    const { data } = await write("update_ad", { ad: AD, headline: "New" });
    expect(data).toMatchObject({ done: true, previous_creative_id: "4", changed: ["creative"], enhancements: { switched_on: ["inline_comment"] } });
    expect(story()).toEqual({ page_id: "55", link_data: { image_hash: "old", link: "https://x.co", name: "New", message: "Text", call_to_action: { type: "SIGN_UP", value: { link: "https://x.co" } } } });
    expect(sent("/adcreatives").url_tags).toBe("utm=1");
    expect(posts().at(-1)).toMatchObject({ body: { creative: '{"creative_id":"600"}' } });
    expect(posts().at(-1)!.url.pathname).toBe(`/v27.0/${AD}`);
  });
  it("keeps the other texts of a multi-text ad", async () => {
    creative.asset_feed_spec = { titles: [{ text: "A" }, { text: "B" }], bodies: [{ text: "1" }, { text: "2" }] };
    expect((await write("update_ad", { ad: AD, headline: "New" })).data.done).toBe(true);
    expect(J(sent("/adcreatives").asset_feed_spec)).toEqual({ titles: [{ text: "New" }], bodies: [{ text: "1" }, { text: "2" }] });
  });
  it("renames an ad without touching its creative, and renames creatives", async () => {
    await write("update_ad", { ad: AD, name: "Renamed" });
    expect(posts().map((c) => c.body)).toEqual([{ name: "Renamed" }]);
    expect((await write("update_ad", { ad: AD })).error).toMatch(/Nothing to change/);
    await write("update_creative", { creative_id: "4", name: "X" });
    expect(posts().at(-1)!.body).toEqual({ name: "X" });
  });
});

describe("duplicate", () => {
  const CAMP = "1400000000001";
  const tree = (ads: number) => ({ id: CAMP, name: "C", account_id: "111", objective: "OUTCOME_LEADS", adsets: { data: [{ id: "21", name: "S1", ads: { data: Array.from({ length: ads }, (_, i) => ({ id: `3${i}`, name: `A${i}` })) } }, { id: "22", name: "S2" }] } });
  let source: any;
  let bad: string;
  beforeEach(() => {
    source = tree(2);
    bad = "";
    respond = (c) => {
      const p = c.url.pathname.replace("/v27.0/", "");
      if (c.method === "GET") return p === CAMP ? source : { data: [] };
      const from = p.split("/")[0]!;
      if (from === bad) return { error: { message: "no" } };
      return p.endsWith("/copies") ? { [from === CAMP ? "copied_campaign_id" : from.startsWith("2") ? "copied_adset_id" : "copied_ad_id"]: `9${from}` } : { success: true };
    };
  });
  const go = (a: any = {}) => write("duplicate", { type: "campaign", source: CAMP, ...a });

  it("copies everything inside, paused, into the new campaign", async () => {
    expect((await go({ new_name: "C2" })).data).toMatchObject({ id: `9${CAMP}`, name: "C2", status: "PAUSED", copied_children: { ad_sets: 2, ads: 2 } });
    const copies = posts().filter((c) => c.url.pathname.endsWith("/copies"));
    expect(copies).toHaveLength(5);
    expect(copies.every((c) => c.body.status_option === "PAUSED")).toBe(true);
    expect(copies.filter((c) => c.body.campaign_id).map((c) => c.body.campaign_id)).toEqual([`9${CAMP}`, `9${CAMP}`]);
    expect(copies.filter((c) => c.body.adset_id).map((c) => c.body.adset_id)).toEqual(["921", "921"]);
  });
  it("reports what could not be copied, and refuses trees too big for one call", async () => {
    bad = "30";
    const { data } = await go();
    expect(data.not_copied).toHaveLength(1);
    expect(data.copied_children).toEqual({ ad_sets: 2, ads: 1 });
    source = tree(40);
    const n = posts().length;
    expect((await go()).error).toMatch(/include_children/);
    expect(posts()).toHaveLength(n);
    expect((await go({ include_children: false })).data.copied_children).toEqual({ ad_sets: 0, ads: 0 });
  });
});

describe("audiences", () => {
  const SEED = "1500000000001";
  const J = JSON.parse;
  beforeEach(() => {
    respond = (c) => {
      const p = c.url.pathname.replace("/v27.0/", "");
      if (c.method === "POST") return p.endsWith("/users") ? { num_received: 1 } : { id: "800", success: true };
      return p === SEED ? { id: SEED, name: "Buyers", account_id: "111", subtype: "CUSTOM" } : { data: [] };
    };
  });
  it("creates website, lookalike and engagement audiences", async () => {
    await write("create_audience", { name: "V", type: "website", pixel_id: "88", url_contains: "/pricing", days: 60 });
    const r = J(posts()[0]!.body.rule).inclusions.rules[0];
    expect(r).toEqual({ event_sources: [{ id: "88", type: "pixel" }], retention_seconds: 60 * 86400, filter: { operator: "and", filters: [{ field: "url", operator: "i_contains", value: "/pricing" }] } });
    await write("create_audience", { name: "L", type: "lookalike", source_audience: SEED, percent: 3 });
    expect(posts()[1]!.body).toEqual({ name: "L", subtype: "LOOKALIKE", origin_audience_id: SEED, lookalike_spec: '{"ratio":0.03}' });
    await write("create_audience", { name: "E", type: "engagement", source_type: "ig_business", source_id: "66" });
    expect(posts()[2]!.body.rule).toContain("ig_business_profile_all");
  });
  it("sends customers only hashed", async () => {
    const customers = [{ email: " Jane@Example.com ", phone: "+1 (305) 555-0100", first_name: "Jane" }];
    expect((await write("create_audience", { name: "Buyers", type: "customer_list", customers })).data.customers).toEqual({ received: 1, invalid: 0 });
    const { schema, data } = J(posts()[1]!.body.payload);
    expect(schema).toEqual(["EMAIL", "PHONE", "FN", "LN"]);
    expect(data[0][0]).toBe("8c87b489ce35cf2e2f39f80e282cb2e804932a56a213983eeeb428407d43b52d");
    expect(JSON.stringify(calls.map((c) => c.body))).not.toMatch(/jane|3055550100/i);
    expect((await write("update_audience", { audience: SEED, name: "New", add_customers: customers })).data.changed).toEqual(["name"]);
  });
});

describe("analysis and leads", () => {
  const row = (o: any) => ({ account_currency: "USD", date_start: "2026-12-08", date_stop: "2026-12-14", spend: "100", impressions: "5000", frequency: "1.234", ctr: "2", actions: [{ action_type: "lead", value: "5" }], ...o });
  const at = (c: Call) => c.url.pathname.replace("/v27.0/", "");
  const J = JSON.parse;

  it("compares each slice with the same slice of the period before", async () => {
    respond = (c) => c.url.searchParams.get("time_range")
      ? { data: [row({ age: "25-34", spend: "50", date_start: "2026-12-01" })] }
      : { data: [row({ age: "25-34" }), row({ age: "35-44", spend: "1.239", actions: [{ action_type: "lead", value: "5" }, { action_type: "onsite_conversion.lead_grouped", value: "2" }] }), row({ age: "65+", spend: "0", impressions: "0" })] };
    const { data } = await tool("get_performance", { level: "account", breakdown: "age", compare: true });
    expect(J(calls[1]!.url.searchParams.get("time_range")!)).toEqual({ since: "2026-12-01", until: "2026-12-07" });
    expect(data.rows[0]).toMatchObject({ age: "25-34", frequency: 1.23, leads: 5, before: { spend: 50 }, change_percent: { spend: 100, leads: 0, cost_per_lead: 100 } });
    expect(data.rows[1]).toMatchObject({ age: "35-44", before: null, spend: 1.24, leads: 5, form_leads: 2, website_leads: 3 });
    expect(data.rows).toHaveLength(2);
    await tool("get_performance", { breakdown: "hour" });
    expect(calls[2]!.url.searchParams.get("fields")).not.toMatch(/reach|frequency/);
  });

  it("rates ads by cost per lead and fatigue", async () => {
    const ad = (ad_id: string, spend: number, leads: number, o: any = {}) => row({ ad_id, ad_name: ad_id, spend: String(spend), actions: [{ action_type: "lead", value: String(leads) }], ...o });
    respond = (c) => {
      if (at(c) === "act_111") return { timezone_name: "America/New_York" };
      const late = calls.filter((x) => at(x).endsWith("/insights")).length === 3;
      return { data: [ad("good", 50, 10), ad("bad", 200, 4), ad("zero", 60, 0), ad("new", 5, 1), ad("seen", 100, 5, { frequency: "4" }), ad("fading", 100, 5, { ctr: late ? "1" : "2" }), ad("fine", 100, 5)] };
    };
    const { data } = await tool("rate_ads", { target_cost_per_lead: 20 });
    const ids = (k: string) => data[k].map((x: any) => x.ad_id);
    expect({ scale: ids("scale"), pause: ids("pause"), tired: ids("tired"), keep: ids("keep"), too_early: ids("too_early") })
      .toEqual({ scale: ["good"], pause: ["bad", "zero"], tired: ["seen", "fading"], keep: ["fine"], too_early: ["new"] });
    respond = (c) => (at(c) === "act_111" ? {} : { data: [] });
    expect((await tool("rate_ads", {})).data.goal_cost_per_lead).toBe(null);
  });

  it("collects leads from the ads that brought them, and reads forms with the page's token without showing it", async () => {
    const lead = (id: string, t: string) => ({ id, created_time: t, ad_name: "A", field_data: [{ name: "budget", values: ["5k"] }, { name: "email", values: ["j@x.co"] }] });
    respond = (c) => {
      const p = at(c);
      if (p === "act_111/insights") return { data: [{ ad_id: "1", actions: [{ action_type: "onsite_conversion.lead_grouped", value: "2" }] }, { ad_id: "2", actions: [{ action_type: "offsite_conversion.fb_pixel_lead", value: "9" }] }] };
      if (p === "1/leads") return { data: [lead("10", "2026-12-01"), lead("11", "2026-12-03")] };
      if (p === "act_111/promote_pages") return { data: [{ id: "55", name: "Page" }] };
      if (p === "55") return { access_token: "PAGE-TOKEN" };
      if (p === "55/leadgen_forms") return { data: [{ id: "77", name: "Form", questions: [{ label: "Budget?" }] }] };
      if (p === "77") return { page: { id: "55" } };
      if (p === "78") return { page: { id: "99" } };
      if (p === "77/leads") return { data: [lead("12", "2026-12-04")] };
      if (p === "act_111/adcreatives") return { data: [{ instagram_user_id: "66" }, { object_story_spec: { page_id: "55", instagram_user_id: "66" } }] };
      if (p === "act_111/adspixels") return { error: { message: "no access" } };
      return { data: [] };
    };
    const all = (await tool("list_leads", {})).data;
    expect(all.leads.map((l: any) => l.lead_id)).toEqual(["11", "10"]);
    expect(all.leads[0].answers).toEqual({ budget: "5k", email: "j@x.co" });
    const form = await tool("list_leads", { form_id: "77" });
    expect(form.data.count).toBe(1);
    expect(calls.at(-1)!.auth).toBe("Bearer PAGE-TOKEN");
    expect((await tool("list_leads", { form_id: "78" })).error).toMatch(/does not belong/);
    const assets = await tool("list_assets", {});
    expect(assets.data).toMatchObject({ pages: [{ page_id: "55", lead_forms: [{ id: "77", questions: ["Budget?"] }] }], pixels: null, instagram_accounts_used_in_ads: [{ id: "66", page_id: "55" }], could_not_read: { adspixels: expect.stringContaining("no access") } });
    expect(JSON.stringify([form, assets])).not.toContain("TOKEN");
    expect(calls.every((c) => !c.url.href.includes("TOKEN"))).toBe(true);
  });

  it("finds account problems, and says what it could not check", async () => {
    respond = (c) => ({
      act_111: { account_status: 3, currency: "USD", spend_cap: "10000", amount_spent: "9500" },
      "act_111/ads": { data: [{ id: "1", name: "Bad", effective_status: "DISAPPROVED", adset: { name: "S" }, ad_review_feedback: { global: { POLICY: "Personal attributes" } } }] },
      "act_111/adsets": { data: [{ id: "2", name: "S", effective_status: "ACTIVE", promoted_object: { pixel_id: "88" }, learning_stage_info: { status: "FAIL" } }] },
      "act_111/adspixels": { data: [{ id: "88", name: "P", last_fired_time: "2020-01-01T00:00:00+0000" }, { id: "89", name: "Unused" }] },
    } as any)[at(c)] ?? { error: { message: "nope" } };
    const { data } = await tool("check_account", {});
    expect(data.healthy).toBe(false);
    for (const t of [/payment failed/, /5.00 of 100.00 USD/, /Personal attributes/, /learning limited/, /Pixel "P"/]) expect(data.problems.join("\n")).toMatch(t);
    expect(data.problems.join()).not.toContain("Unused");
    expect(data.could_not_check[0]).toMatch(/permissions/);
  });

  it("shows old and new values in the change history", async () => {
    respond = () => ({ data: [{ event_time: "t", actor_name: "Me", translated_event_type: "Budget updated", object_id: "7", extra_data: '{"old_value":5000,"new_value":6000}' }, { event_time: "t", extra_data: "not json" }] });
    const { data } = await tool("get_change_history", {});
    expect(data.changes[0]).toMatchObject({ who: "Me", what: "Budget updated", old_value: 5000, new_value: 6000 });
  });

  it("sends lead results hashed, only to this account's datasets and for the last 7 days", async () => {
    respond = (c) => (c.method === "POST" ? { events_received: 2 } : { data: [{ id: "88", name: "P" }] });
    const leads = [{ lead_id: "1234567890123456", stage: "Qualified" }, { email: "Jane@Example.com", stage: "Customer", value: 900 }];
    expect((await write("send_lead_results", { dataset_id: "99", leads, currency: "USD" })).error).toMatch(/not in this ad account/);
    expect((await write("send_lead_results", { dataset_id: "88", leads })).error).toMatch(/currency/);
    expect((await write("send_lead_results", { dataset_id: "88", leads: [{ ...leads[0], time: "2020-01-01T00:00:00Z" }] })).error).toMatch(/7 days/);
    expect((await write("send_lead_results", { dataset_id: "88", leads: [{ stage: "X" }] })).error).toMatch(/needs a lead_id/);
    expect(posts()).toHaveLength(0);
    expect((await write("send_lead_results", { dataset_id: "88", leads, currency: "USD", crm_name: "HubSpot" })).data).toMatchObject({ received: 2, sent_to: "P" });
    const sent = J(posts()[0]!.body.data);
    expect(sent[0]).toMatchObject({ event_name: "Qualified", action_source: "system_generated", user_data: { lead_id: "1234567890123456" }, custom_data: { event_source: "crm", lead_event_source: "HubSpot" } });
    expect(sent[1].user_data).toEqual({ em: ["8c87b489ce35cf2e2f39f80e282cb2e804932a56a213983eeeb428407d43b52d"] });
    expect(sent[1].custom_data).toMatchObject({ value: 900, currency: "USD" });
  });
});
