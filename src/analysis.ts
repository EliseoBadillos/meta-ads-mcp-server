import { UserError } from "./env";
import type { Graph } from "./graph";
import { minorUnits } from "./money";
import { accountDay, cursorOf, edge, insightsPeriod, NAMES, rowOf, type InsightOptions } from "./reads";

const BREAKDOWNS = {
  age: ["age"],
  gender: ["gender"],
  age_and_gender: ["age", "gender"],
  platform: ["publisher_platform"],
  placement: ["publisher_platform", "platform_position"],
  device: ["impression_device"],
  country: ["country"],
  region: ["region"],
  hour: ["hourly_stats_aggregated_by_advertiser_time_zone"],
} as const;
export const BREAKDOWN_NAMES = Object.keys(BREAKDOWNS) as [keyof typeof BREAKDOWNS, ...(keyof typeof BREAKDOWNS)[]];

export type PerformanceOptions = InsightOptions & { breakdown?: keyof typeof BREAKDOWNS; compare: boolean };

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const change = (now: number | null, before: number | null) => (now === null || !before ? null : Math.round(((now - before) / before) * 1000) / 10);
type Row = ReturnType<typeof rowOf>;
const COMPARED = ["spend", "leads", "cost_per_lead", "cpm", "ctr", "cpc"] as const;

/** Totals for a whole period, optionally split by who, where or when, and next to the period just before. */
export async function performance(g: Graph, o: PerformanceOptions) {
  const path = await edge(g, "insights", { campaign_id: o.campaign_id, adset_id: o.adset_id, ad_id: o.ad_id });
  const split: readonly string[] = o.breakdown ? BREAKDOWNS[o.breakdown] : [];
  const ask = (period: object, limit: number, after?: string) =>
    g.get(path, {
      level: o.level, ...period, limit, after,
      breakdowns: split.length ? split.join(",") : undefined,
      sort: ["spend_descending"],
      // Meta has no reach per hour: it refuses the whole request.
      fields: `account_currency,spend,impressions,${o.breakdown === "hour" ? "" : "reach,frequency,"}clicks,inline_link_clicks,cpm,ctr,cpc,actions,results,cost_per_result${NAMES[o.level]}`,
    });
  const shape = (d: any) => ({ ...Object.fromEntries(split.map((k) => [k.startsWith("hourly") ? "hour" : k, d[k]])), ...rowOf(d) }) as Row & Record<string, unknown>;
  const key = (d: any) => JSON.stringify([d.campaign_id, d.adset_id, d.ad_id, ...split.map((k) => d[k])]);

  // Meta also returns campaigns that did not run in the period, with nothing in them.
  const ran = (r: any): any[] => r.data.filter((d: any) => Number(d.impressions) > 0 || Number(d.spend) > 0);
  const region = o.breakdown === "region" && { region_note: "Meta does not split website leads by region, so leads here are only those from forms and messages, and cost_per_lead looks higher than it is." };

  const now = await ask(insightsPeriod(o), o.limit, o.after);
  const first = now.data[0];
  const period = first ? { since: first.date_start as string, until: first.date_stop as string } : null;
  if (!o.compare || !period) return { currency: first?.account_currency ?? null, period, rows: ran(now).map(shape), ...region, next_cursor: cursorOf(now) };

  const length = Math.round((Date.parse(period.until) - Date.parse(period.since)) / 86_400_000) + 1;
  const previous = { since: addDays(period.since, -length), until: addDays(period.since, -1) };
  const old = await ask({ time_range: previous }, 500);
  const before = new Map<string, Row>(old.data.map((d: any) => [key(d), shape(d)]));
  return {
    currency: first.account_currency,
    period,
    compared_with: previous,
    ...region,
    rows: ran(now).map((d: any) => {
      const row = shape(d);
      const was = before.get(key(d));
      return { ...row, before: was ? Object.fromEntries(COMPARED.map((k) => [k, was[k]])) : null, change_percent: was ? Object.fromEntries(COMPARED.map((k) => [k, change(row[k], was[k])])) : null };
    }),
    ...(old.paging?.next && { note: "The earlier period has more rows than could be read, so a row without before may still have run then." }),
    next_cursor: cursorOf(now),
  };
}

const SCALE_BELOW = 0.7;
const PAUSE_ABOVE = 1.5;
const MIN_LEADS = 3;
const TIRED_FREQUENCY = 3;
const TIRED_CTR_DROP = -30;
const MIN_IMPRESSIONS = 1000;

/** Sorts ads into what to scale, pause or refresh, using fixed rules that are returned with the answer. */
export async function rateAds(g: Graph, o: { days: number; target_cost_per_lead?: number; include_paused: boolean; campaign_id?: string }) {
  const [path, today] = await Promise.all([edge(g, "insights", { campaign_id: o.campaign_id }), accountDay(g)]);
  const until = addDays(today, -1); // Today is not finished, so it would look worse than it is.
  const since = addDays(today, -o.days);
  const half = addDays(since, Math.floor(o.days / 2));
  const ask = (from: string, to: string) =>
    g.get(path, {
      level: "ad", time_range: { since: from, until: to }, limit: 300, sort: ["spend_descending"],
      filtering: o.include_paused ? undefined : [{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }],
      fields: `account_currency,spend,impressions,reach,frequency,clicks,inline_link_clicks,cpm,ctr,cpc,actions${NAMES.ad}`,
    });
  const [all, early, late] = await Promise.all([ask(since, until), ask(since, addDays(half, -1)), ask(half, until)]);
  const rows: Row[] = all.data.map(rowOf);
  const byAd = (r: any) => new Map<string, Row>(r.data.map((d: any) => [d.ad_id, rowOf(d)]));
  const [first, second] = [byAd(early), byAd(late)];
  const spend = rows.reduce((n, r) => n + r.spend, 0);
  const leads = rows.reduce((n, r) => n + r.leads, 0);
  const average = leads ? spend / leads : null;
  const goal = o.target_cost_per_lead ?? average;

  const groups: Record<"scale" | "pause" | "tired" | "keep" | "too_early", unknown[]> = { scale: [], pause: [], tired: [], keep: [], too_early: [] };
  for (const r of rows) {
    const a = first.get(r.ad_id);
    const b = second.get(r.ad_id);
    const drop = a && b && a.impressions >= MIN_IMPRESSIONS && b.impressions >= MIN_IMPRESSIONS ? change(b.ctr, a.ctr) : null;
    const tired = [
      (r.frequency ?? 0) >= TIRED_FREQUENCY && `people saw it ${r.frequency} times on average`,
      drop !== null && drop <= TIRED_CTR_DROP && `CTR fell ${-drop}% in the second half`,
    ].filter(Boolean);
    const cost = r.cost_per_lead;
    let group: keyof typeof groups = "keep";
    let why = "near the goal";
    if (!goal) { group = "too_early"; why = "no leads in this period to compare with"; }
    else if (!r.leads && r.spend >= 2 * goal) { group = "pause"; why = "spent at least twice the goal without a lead"; }
    else if (r.leads < MIN_LEADS) { group = "too_early"; why = `fewer than ${MIN_LEADS} leads, and not enough spend to judge`; }
    else if (cost! >= PAUSE_ABOVE * goal) { group = "pause"; why = `cost per lead is ${Math.round((cost! / goal - 1) * 100)}% above the goal`; }
    else if (tired.length) { group = "tired"; why = ""; }
    else if (cost! <= SCALE_BELOW * goal) { group = "scale"; why = `cost per lead is ${Math.round((1 - cost! / goal) * 100)}% below the goal`; }
    groups[group].push({ ad_id: r.ad_id, ad: r.ad_name, ad_set: r.adset_name, campaign: r.campaign_name, spend: r.spend, leads: r.leads, cost_per_lead: cost, ctr: r.ctr, frequency: r.frequency, why: [why, ...tired].filter(Boolean).join("; ") });
  }
  return {
    currency: all.data[0]?.account_currency ?? null,
    period: { since, until },
    goal_cost_per_lead: goal && Math.round(goal * 100) / 100,
    goal_source: o.target_cost_per_lead ? "the target given" : "the average of these ads",
    ...groups,
    rules: `Scale: at least ${MIN_LEADS} leads, ${(1 - SCALE_BELOW) * 100}% or more below the goal. Pause: ${(PAUSE_ABOVE - 1) * 100}% or more above it, or twice the goal spent without a lead. Tired: frequency ${TIRED_FREQUENCY} or more, or CTR down ${-TIRED_CTR_DROP}% or more. Only leads count, not their quality: check list_leads before pausing or scaling.`,
    ...(all.paging?.next && { note: "Only the 300 ads with the most spend were rated." }),
  };
}

export async function changeHistory(g: Graph, o: { days: number; object_id?: string; category?: string; limit: number; after?: string }) {
  const now = Math.floor(Date.now() / 1000);
  const r = await g.get(`${g.act}/activities`, {
    since: now - o.days * 86400, until: now, limit: o.limit, after: o.after, category: o.category, oid: o.object_id,
    fields: "event_time,translated_event_type,event_type,actor_name,application_name,object_id,object_name,object_type,extra_data",
  });
  return {
    changes: r.data.map((e: any) => {
      let extra: any = null;
      try { extra = JSON.parse(e.extra_data); } catch { /* Some events carry none. */ }
      const plain = extra && typeof extra === "object" && ("old_value" in extra || "new_value" in extra);
      return {
        time: e.event_time, who: e.actor_name ?? null, app: e.application_name ?? null, what: e.translated_event_type ?? e.event_type,
        object: { type: e.object_type, id: e.object_id, name: e.object_name },
        ...(plain ? { old_value: extra.old_value ?? null, new_value: extra.new_value ?? null } : extra && { details: extra }),
      };
    }),
    note: "Values are as Meta logs them, so budgets can be in cents.",
    next_cursor: cursorOf(r),
  };
}

const ACCOUNT_STATUS: Record<number, string> = { 1: "active", 2: "disabled", 3: "unsettled: a payment failed", 7: "pending risk review", 8: "pending settlement", 9: "in a grace period after a failed payment", 100: "pending closure", 101: "closed" };
const NEEDED = ["ads_read", "ads_management", "pages_read_engagement", "pages_show_list", "pages_manage_ads", "leads_retrieval"];
const DAY = 86_400_000;

/** Everything that can quietly stop ads, in one call. A check that fails is reported instead of hiding the others. */
export async function checkAccount(g: Graph) {
  const failed: string[] = [];
  const attempt = async (what: string, work: Promise<any>) => {
    try { return await work; } catch (e) { failed.push(`${what}: ${e instanceof UserError ? e.message : "the connection failed"}`); return null; }
  };
  const issues = ["DISAPPROVED", "WITH_ISSUES", "PENDING_BILLING_INFO"];
  const [account, ads, sets, pixels, granted] = await Promise.all([
    attempt("account", g.get(g.act, { fields: "name,account_status,disable_reason,currency,timezone_name,balance,amount_spent,spend_cap" })),
    attempt("ads", g.get(`${g.act}/ads`, { effective_status: issues, limit: 50, fields: "id,name,effective_status,adset{name},issues_info,ad_review_feedback" })),
    attempt("ad sets", g.get(`${g.act}/adsets`, { effective_status: ["ACTIVE", "WITH_ISSUES"], limit: 100, fields: "id,name,effective_status,issues_info,learning_stage_info,promoted_object" })),
    attempt("pixels", g.get(`${g.act}/adspixels`, { limit: 50, fields: "id,name,last_fired_time,is_unavailable" })),
    attempt("permissions", g.get("me/permissions")),
  ]);
  const problems: string[] = [];
  const amount = (v: unknown) => Number(v ?? 0) / minorUnits(account.currency);
  if (account) {
    if (account.account_status !== 1) problems.push(`The ad account is ${ACCOUNT_STATUS[account.account_status] ?? `in status ${account.account_status}`}.`);
    const cap = amount(account.spend_cap);
    const left = cap - amount(account.amount_spent);
    if (cap && left < cap * 0.1) problems.push(`The account spending limit is nearly reached: ${left.toFixed(2)} of ${cap.toFixed(2)} ${account.currency} left.`);
  }
  const why = (o: any) => [...(o.issues_info ?? []).map((i: any) => i.error_summary ?? i.error_message), ...Object.values(o.ad_review_feedback?.global ?? {})].filter(Boolean).join("; ");
  for (const a of ads?.data ?? []) problems.push(`Ad "${a.name}" (${a.id}) in "${a.adset?.name}" is ${a.effective_status}${why(a) ? `: ${why(a)}` : ""}.`);
  if (ads?.paging?.next) problems.push("More ads have problems than the 50 listed.");
  const used = new Map<string, string>();
  for (const s of sets?.data ?? []) {
    if (s.effective_status === "WITH_ISSUES") problems.push(`Ad set "${s.name}" (${s.id}) has issues${why(s) ? `: ${why(s)}` : ""}.`);
    if (s.learning_stage_info?.status === "FAIL") problems.push(`Ad set "${s.name}" (${s.id}) is learning limited: it gets too few results for Meta to optimize well.`);
    if (s.effective_status === "ACTIVE" && s.promoted_object?.pixel_id) used.set(s.promoted_object.pixel_id, s.name);
  }
  for (const p of pixels?.data ?? []) {
    const adset = used.get(p.id);
    if (!adset) continue;
    const silent = !p.last_fired_time || Date.now() - Date.parse(p.last_fired_time.replace(/([+-]\d\d)(\d\d)$/, "$1:$2")) > DAY;
    if (p.is_unavailable) problems.push(`Pixel "${p.name}" is unavailable, and the active ad set "${adset}" depends on it.`);
    else if (silent) problems.push(`Pixel "${p.name}" has not received anything ${p.last_fired_time ? `since ${p.last_fired_time}` : "yet"}, and the active ad set "${adset}" depends on it.`);
  }
  const have = new Set((granted?.data ?? []).filter((x: any) => x.status === "granted").map((x: any) => x.permission));
  const missing = granted ? NEEDED.filter((x) => !have.has(x)) : [];
  if (missing.length) problems.push(`The Meta token lacks these permissions: ${missing.join(", ")}.`);
  return {
    healthy: !problems.length && !failed.length,
    problems,
    ...(failed.length && { could_not_check: failed }),
    account: account && { name: account.name, status: ACCOUNT_STATUS[account.account_status] ?? account.account_status, currency: account.currency, timezone: account.timezone_name, balance_due: amount(account.balance), total_spent: amount(account.amount_spent), spending_limit: amount(account.spend_cap) || null },
    pixels: (pixels?.data ?? []).map((p: any) => ({ id: p.id, name: p.name, last_event: p.last_fired_time ?? null })),
  };
}
