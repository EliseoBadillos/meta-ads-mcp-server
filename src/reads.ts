import { CREATIVE_READ_FIELDS, readCopy } from "./creative";
import { UserError } from "./env";
import { numericId, type Graph } from "./graph";
import { fromMinor } from "./money";

export interface ListOptions {
  status?: string[];
  limit: number;
  after?: string;
}

const page = (o: ListOptions) => ({ limit: o.limit, after: o.after, effective_status: o.status?.length ? o.status : undefined });
/** Only the cursor is returned: Meta's own `next` links contain the access token. */
export const cursorOf = (r: any): string | null => (r.paging?.next ? (r.paging.cursors?.after ?? null) : null);

const accountCurrency = async (g: Graph): Promise<string> => (await g.get(g.act, { fields: "currency" })).currency;

/** The edge to list from, after checking that a parent object is in the configured account. */
export async function edge(g: Graph, name: string, parents: Record<string, string | undefined>) {
  const given = Object.entries(parents).filter(([, id]) => id);
  if (given.length > 1) throw new UserError(`Give only one of: ${Object.keys(parents).join(", ")}.`);
  const [label, id] = given[0] ?? [];
  if (!label || !id) return `${g.act}/${name}`;
  g.assertOwned(await g.get(numericId(id, label), { fields: "account_id" }), `${label} ${id}`);
  return `${id}/${name}`;
}

export async function listCampaigns(g: Graph, o: ListOptions) {
  const [currency, r] = await Promise.all([
    accountCurrency(g),
    g.get(`${g.act}/campaigns`, {
      ...page(o),
      fields: "id,name,objective,status,effective_status,buying_type,bid_strategy,daily_budget,lifetime_budget,budget_remaining,special_ad_categories,start_time,stop_time,created_time",
    }),
  ]);
  return {
    currency,
    campaigns: r.data.map((c: any) => ({ ...c, ...budgets(c, currency) })),
    next_cursor: cursorOf(r),
  };
}

export async function listAdSets(g: Graph, o: ListOptions & { campaign_id?: string }) {
  const path = await edge(g, "adsets", { campaign_id: o.campaign_id });
  const [currency, r] = await Promise.all([
    accountCurrency(g),
    g.get(path, {
      ...page(o),
      fields: "id,name,campaign_id,status,effective_status,optimization_goal,billing_event,bid_strategy,bid_amount,daily_budget,lifetime_budget,budget_remaining,destination_type,is_dynamic_creative,learning_stage_info,start_time,end_time,created_time",
    }),
  ]);
  return {
    currency,
    ad_sets: r.data.map((s: any) => ({ ...s, ...budgets(s, currency), bid_amount: fromMinor(s.bid_amount, currency) })),
    next_cursor: cursorOf(r),
  };
}

const budgets = (x: any, currency: string) => ({
  daily_budget: fromMinor(x.daily_budget, currency),
  lifetime_budget: fromMinor(x.lifetime_budget, currency),
  budget_remaining: fromMinor(x.budget_remaining, currency),
});

export async function listAds(g: Graph, o: ListOptions & { campaign_id?: string; adset_id?: string; name_contains?: string }) {
  const path = await edge(g, "ads", { campaign_id: o.campaign_id, adset_id: o.adset_id });
  const r = await g.get(path, {
    ...page(o),
    filtering: o.name_contains ? [{ field: "name", operator: "CONTAIN", value: o.name_contains }] : undefined,
    fields: "id,name,campaign_id,adset_id,status,effective_status,creative{id},preview_shareable_link,issues_info,created_time,updated_time",
  });
  return {
    ads: r.data.map(({ creative, ...a }: any) => ({ ...a, creative_id: creative?.id ?? null })),
    next_cursor: cursorOf(r),
  };
}

export async function listCreatives(g: Graph, o: ListOptions & { ad_id?: string }) {
  const path = await edge(g, "adcreatives", { ad_id: o.ad_id });
  const r = await g.get(path, { limit: o.limit, after: o.after, fields: CREATIVE_READ_FIELDS });
  return {
    creatives: r.data.map((c: any) => {
      const { copy, otherVariants } = readCopy(c);
      const extra = Object.fromEntries(Object.entries(otherVariants).filter(([, v]) => v.length));
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        type: c.object_type,
        headline: copy.headline,
        primary_text: copy.primary_text,
        description: copy.description,
        cta: copy.cta?.type ?? null,
        link: copy.link,
        ...(Object.keys(extra).length && { other_text_variants: extra }),
        url_tags: c.url_tags ?? null,
        video_id: c.video_id ?? c.object_story_spec?.video_data?.video_id ?? null,
        thumbnail_url: c.thumbnail_url ?? null,
        uses_catalog: Boolean(c.product_set_id || c.object_story_spec?.template_data),
      };
    }),
    next_cursor: cursorOf(r),
  };
}

export interface InsightOptions {
  level: "account" | "campaign" | "adset" | "ad";
  since?: string;
  until?: string;
  date_preset: string;
  campaign_id?: string;
  adset_id?: string;
  ad_id?: string;
  limit: number;
  after?: string;
}

const num = (v: unknown): number | null => (v === undefined || v === null || v === "" ? null : Number(v));
const round = (n: number) => Math.round(n * 100) / 100;

/**
 * Meta reports the same lead under several action types. `lead` is already the total across instant
 * forms, website and messaging, so the others are only a fallback and are never added on top of it.
 */
export function countLeads(actions: any[] | undefined): number {
  const value = (type: string) => num(actions?.find((a) => a.action_type === type)?.value) ?? 0;
  return value("lead") || value("onsite_conversion.lead_grouped") + value("offsite_conversion.fb_pixel_lead");
}

export const formLeads = (actions: any[] | undefined) => num(actions?.find((a) => a.action_type === "onsite_conversion.lead_grouped")?.value) ?? 0;

/** `results` and `cost_per_result` are lists of { indicator, values: [{ value }] }. */
const metric = (list: any): { indicator: string | null; value: number | null }[] =>
  (Array.isArray(list) ? list : []).map((x) => ({ indicator: x?.indicator ?? null, value: num(x?.values?.[0]?.value) }));

export const NAMES = { account: "", campaign: ",campaign_id,campaign_name", adset: ",campaign_id,campaign_name,adset_id,adset_name", ad: ",campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name" };

export function insightsPeriod(o: { since?: string; until?: string; date_preset: string }) {
  if (Boolean(o.since) !== Boolean(o.until)) throw new UserError("Give both since and until, or neither.");
  if (o.since && o.until && o.since > o.until) throw new UserError("since must not be after until.");
  return o.since ? { time_range: { since: o.since, until: o.until } } : { date_preset: o.date_preset };
}

/** Today's date in the ad account's own time zone. */
export async function accountDay(g: Graph) {
  const { timezone_name } = await g.get(g.act, { fields: "timezone_name" });
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone_name ?? "UTC" }).format(new Date());
}

/** One row of Meta's statistics in plain numbers. */
export function rowOf(d: any) {
  const spend = round(num(d.spend) ?? 0);
  const leads = countLeads(d.actions);
  const form = formLeads(d.actions);
  const costs = metric(d.cost_per_result);
  return {
    campaign_id: d.campaign_id, campaign_name: d.campaign_name,
    adset_id: d.adset_id, adset_name: d.adset_name,
    ad_id: d.ad_id, ad_name: d.ad_name,
    spend,
    impressions: num(d.impressions) ?? 0,
    reach: num(d.reach),
    frequency: d.frequency === undefined ? null : round(Number(d.frequency)),
    clicks: num(d.clicks) ?? 0,
    link_clicks: num(d.inline_link_clicks) ?? 0,
    cpm: num(d.cpm), ctr: num(d.ctr), cpc: num(d.cpc),
    leads,
    // Forms and messages on Meta; the rest came through the website pixel.
    form_leads: form,
    website_leads: Math.max(0, leads - form),
    cost_per_lead: leads ? round(spend / leads) : null,
    results: metric(d.results).map((x, i) => ({
      type: x.indicator,
      count: x.value,
      cost_per_result: costs.find((c) => c.indicator === x.indicator)?.value ?? costs[i]?.value ?? null,
    })),
  };
}

export async function dailyInsights(g: Graph, o: InsightOptions) {
  const period = insightsPeriod(o);
  const path = await edge(g, "insights", { campaign_id: o.campaign_id, adset_id: o.adset_id, ad_id: o.ad_id });
  const r = await g.get(path, {
    level: o.level,
    time_increment: 1,
    ...period,
    fields: `account_currency,spend,impressions,reach,frequency,clicks,inline_link_clicks,cpm,ctr,cpc,actions,results,cost_per_result${NAMES[o.level]}`,
    limit: o.limit,
    after: o.after,
  });
  return {
    currency: r.data[0]?.account_currency ?? null,
    rows: r.data.map((d: any) => ({ date: d.date_start, ...rowOf(d) })),
    next_cursor: cursorOf(r),
  };
}
