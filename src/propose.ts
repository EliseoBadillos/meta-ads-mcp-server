import { readCopy } from "./creative";
import type { Env } from "./env";
import { Graph } from "./graph";
import { getSettings } from "./manage";
import { applyTargeting, placements, summarizeTargeting } from "./targeting";

type Params = Record<string, any>;
type Kind = Parameters<typeof getSettings>[1];

/** Which input names the object a tool changes. Tools not listed only create. */
const TARGET: Record<string, (a: Params) => [Kind, string]> = {
  update_campaign: (a) => ["campaign", a.campaign],
  update_ad_set: (a) => ["ad_set", a.ad_set],
  update_ad: (a) => ["ad", a.ad],
  update_creative: (a) => ["creative", a.creative_id],
  update_audience: (a) => ["audience", a.audience],
  set_status: (a) => [a.type, a.id],
  duplicate: (a) => [a.type, a.source],
};
const words = (key: string) => key.replace(/_/g, " ");

function show(v: unknown): string {
  if (v === undefined || v === null || v === "") return "none";
  if (typeof v === "boolean") return v ? "on" : "off";
  const text = typeof v !== "object" ? String(v) : Array.isArray(v) && v.every((x) => typeof x !== "object") ? v.join(", ") || "none" : JSON.stringify(v);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** Bullets for the given inputs, with the current value in front where it is known. */
function bullets(input: Params, now: Params | null, currency = ""): string[] {
  const out: string[] = [];
  for (const [key, to] of Object.entries(input)) {
    if (to === undefined) continue;
    if (key === "fields" || key === "creative_fields" || key === "ad_set") {
      if (typeof to === "object") { out.push(...bullets(to, now, currency).map((b) => (key === "ad_set" ? `ad set ${b}` : b))); continue; }
    }
    // Personal data stays out of the list.
    if (key === "customers" || key === "add_customers") { out.push(`customers to add: ${to.length}`); continue; }
    if (key === "leads") {
      const stages = new Map<string, number>();
      for (const l of to) stages.set(l.stage, (stages.get(l.stage) ?? 0) + 1);
      for (const [stage, n] of stages) out.push(`${n} lead${n === 1 ? "" : "s"} as "${stage}"`);
      continue;
    }
    if (key === "targeting") {
      const rows = (t: Params) => new Map([...summarizeTargeting(t), ["Placements", placements(t, undefined)] as [string, string]]);
      const before = rows(now?.targeting ?? {});
      for (const [label, text] of rows(applyTargeting(now?.targeting ?? {}, to))) {
        const was = before.get(label);
        if (text && text !== was) out.push(`${label}: ${now && was ? `${show(was)} → ` : ""}${show(text)}`.replace(/\n/g, "; "));
        before.delete(label);
      }
      if (now) for (const [label, was] of before) if (was) out.push(`${label}: ${show(was)} → none`.replace(/\n/g, "; "));
      continue;
    }
    const budget = key.endsWith("_budget") || key === "spend_cap" || key === "bid_amount";
    const unit = budget && currency ? ` ${currency}` : "";
    const was = now?.[key];
    const change = budget && Number(was) > 0 ? ` (${Number(to) >= was ? "+" : ""}${Math.round(((Number(to) - was) / was) * 1000) / 10}%)` : "";
    out.push(`${words(key)}: ${now && key in now ? `${show(was)}${Number(was) > 0 ? unit : ""} → ` : ""}${show(to)}${unit}${change}`);
  }
  return out;
}

/** What a write tool would do, as a list for the user. Only reads. */
export async function propose(env: Env, tool: string, args: Params) {
  const g = new Graph(env);
  const at = TARGET[tool]?.(args);
  let title = words(tool);
  let list: string[];
  if (!at) {
    list = bullets(args, null);
    if (/^create_(campaign|ad_set|ad)$|^launch/.test(tool)) list.push("created paused");
  } else {
    const [type, id] = at;
    const now: Params = await getSettings(g, type, id);
    title = `${tool === "duplicate" ? "duplicate" : "change"} ${words(type)} "${now.name}"`;
    const { campaign, ad_set, ad, creative_id, audience, type: _, id: __, source, ...rest } = args;
    if (tool === "set_status") list = [`status: ${now.status} → ${args.status}${args.status === "ARCHIVED" ? " (permanent)" : ""}`];
    else if (tool === "duplicate") list = [...bullets(rest, null), "created paused"];
    else {
      if (tool === "update_ad" && now.creative?.id) {
        const creative = await getSettings(g, "creative", now.creative.id);
        const { copy } = readCopy(creative);
        Object.assign(now, { ...copy, cta: copy.cta?.type, url_parameters: creative.url_tags });
      }
      list = bullets({ ...rest, ...(tool === "update_ad" && creative_id && { creative: creative_id }) }, now, now.currency);
    }
  }
  return {
    changed: false,
    proposal: [title[0]!.toUpperCase() + title.slice(1), ...list.map((l) => `• ${l}`)].join("\n"),
    next_step:
      "Nothing was changed, because no user_request was given. Show the user everything you propose as one dot list, with a short reason for each, and ask for a yes. After the yes, call this tool again with their answer as user_request. If nobody is there to answer, end with the list.",
  };
}
