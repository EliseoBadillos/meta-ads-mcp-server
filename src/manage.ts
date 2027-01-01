import { getAudience } from "./audiences";
import { adSetParams, campaignParams, type AdSetSettings, type CampaignSettings } from "./create";
import { CREATIVE_READ_FIELDS } from "./creative";
import { UserError, type Env } from "./env";
import { assertNewName, findOne, numericId, WriteGraph, type Graph } from "./graph";
import { minorUnits, toMinor } from "./money";
import { applyTargeting } from "./targeting";

type Params = Record<string, any>;
interface BudgetInput { daily_budget?: number; lifetime_budget?: number }

const CAMPAIGN_READ = "id,name,account_id,objective,status,effective_status,buying_type,bid_strategy,daily_budget,lifetime_budget,budget_remaining,spend_cap,special_ad_categories,special_ad_category_country,is_adset_budget_sharing_enabled,pacing_type,promoted_object,start_time,stop_time,created_time,updated_time,issues_info";
const ADSET_READ = "id,name,account_id,campaign{id,name,objective,daily_budget,lifetime_budget,bid_strategy},status,effective_status,targeting,placement_soft_opt_out,optimization_goal,optimization_sub_event,billing_event,bid_strategy,bid_amount,bid_constraints,daily_budget,lifetime_budget,budget_remaining,daily_min_spend_target,daily_spend_cap,lifetime_min_spend_target,lifetime_spend_cap,promoted_object,destination_type,attribution_spec,adset_schedule,pacing_type,frequency_control_specs,is_dynamic_creative,dsa_beneficiary,dsa_payor,start_time,end_time,created_time,updated_time,learning_stage_info,issues_info";
const AD_READ = "id,name,account_id,campaign{id,name},adset{id,name},status,effective_status,creative{id,name},tracking_specs,conversion_domain,preview_shareable_link,created_time,updated_time,issues_info,ad_review_feedback";
const MONEY = ["daily_budget", "lifetime_budget", "budget_remaining", "bid_amount", "spend_cap", "daily_min_spend_target", "daily_spend_cap", "lifetime_min_spend_target", "lifetime_spend_cap"];

const currencyOf = async (g: Graph): Promise<string> => (await g.get(g.act, { fields: "currency" })).currency;

function inUnits(o: Params, currency: string): Params {
  const out: Params = { ...o };
  for (const k of MONEY) if (out[k] !== undefined) out[k] = Number(out[k]) / minorUnits(currency);
  if (out.campaign) out.campaign = inUnits(out.campaign, currency);
  return out;
}

export async function getSettings(g: Graph, type: "campaign" | "ad_set" | "ad" | "creative" | "audience", nameOrId: string) {
  if (type === "audience") return getAudience(g, nameOrId);
  if (type === "creative") {
    const c = await g.get(numericId(nameOrId, "A creative"), { fields: `${CREATIVE_READ_FIELDS},account_id,degrees_of_freedom_spec,contextual_multi_ads` });
    g.assertOwned(c, `Creative ${nameOrId}`);
    return c;
  }
  const [edge, fields] = ({ campaign: ["campaigns", CAMPAIGN_READ], ad_set: ["adsets", ADSET_READ], ad: ["ads", AD_READ] } as const)[type];
  const [currency, o] = await Promise.all([currencyOf(g), findOne(g, edge, nameOrId, fields)]);
  return { currency, ...inUnits(o, currency) };
}

/** The fields that were sent, as they were before and as Meta reports them now. */
async function finish(g: WriteGraph, before: Params, sent: Params, readable: string, currency: string) {
  const keys = Object.keys(sent).filter((k) => readable.split(",").includes(k));
  const after = await g.get(before.id, { fields: ["id", "name", "status", ...keys].join(",") });
  const only = (o: Params) => inUnits(Object.fromEntries(keys.map((k) => [k, o[k] ?? null])), currency);
  return { changed: true, id: before.id, name: after.name, status: after.status, currency, before: only(before), after: only(after) };
}

const someChange = (params: Params, input: BudgetInput) => {
  if (!Object.keys(params).length && input.daily_budget === undefined && input.lifetime_budget === undefined) throw new UserError("Nothing to change was given.");
};
const budgetParams = (b: BudgetInput, currency: string): Params => ({
  ...(b.daily_budget !== undefined && { daily_budget: String(toMinor(b.daily_budget, currency)) }),
  ...(b.lifetime_budget !== undefined && { lifetime_budget: String(toMinor(b.lifetime_budget, currency)) }),
});

export async function updateCampaign(env: Env, input: { campaign: string; name?: string } & CampaignSettings & BudgetInput) {
  const g = new WriteGraph(env);
  const currency = await currencyOf(g);
  const params: Params = { ...campaignParams(input, currency, "campaign"), ...(input.name && { name: input.name }) };
  someChange(params, input);
  const before = await findOne(g, "campaigns", input.campaign, CAMPAIGN_READ);
  const sent = { ...params, ...budgetParams(input, currency) };
  await g.post(before.id, sent);
  return finish(g, before, sent, CAMPAIGN_READ, currency);
}

export async function updateAdSet(env: Env, input: { ad_set: string; name?: string } & AdSetSettings & BudgetInput) {
  const g = new WriteGraph(env);
  const [currency, before] = await Promise.all([currencyOf(g), findOne(g, "adsets", input.ad_set, ADSET_READ)]);
  const params: Params = { ...adSetParams(input, currency, "ad set", before), ...(input.name && { name: input.name }) };
  if (input.targeting) params.targeting = applyTargeting(before.targeting ?? {}, input.targeting);
  someChange(params, input);
  const shared = Number(before.campaign?.daily_budget ?? 0) || Number(before.campaign?.lifetime_budget ?? 0);
  if (shared && (input.daily_budget !== undefined || input.lifetime_budget !== undefined)) {
    throw new UserError(`This ad set shares the budget of its campaign "${before.campaign.name}". Use update_campaign to change that budget.`);
  }
  const sent = { ...params, ...budgetParams(input, currency) };
  await g.post(before.id, sent);
  return finish(g, before, sent, ADSET_READ, currency);
}

export async function setStatus(env: Env, type: "campaign" | "ad_set" | "ad", id: string, status: "ACTIVE" | "PAUSED" | "ARCHIVED") {
  const g = new WriteGraph(env);
  numericId(id, "id");
  // Each field list only exists on that object type, so an ID of another type fails here instead of being changed.
  const own = { campaign: "objective,buying_type", ad_set: "optimization_goal,campaign_id", ad: "adset_id,creative{id}" }[type];
  const before = await g.get(id, { fields: `id,name,account_id,status,${own}` });
  g.assertOwned(before, `${type} ${id}`);
  if (before.status !== "ACTIVE" && before.status !== "PAUSED") throw new UserError(`This ${type} is ${before.status}, and Meta does not allow changing that back.`);
  if (before.status !== status) await g.post(id, { status });
  const after = await g.get(id, { fields: "status,effective_status" });
  return { type, id, name: before.name, previous_status: before.status, status: after.status, effective_status: after.effective_status };
}

/** The free plan allows 50 outgoing requests per call, and Meta copies at most 3 ads at once, so children are copied one by one. */
const MAX_COPIES = 35;

export async function duplicate(env: Env, input: { type: "campaign" | "ad_set" | "ad"; source: string; new_name?: string; into?: string; include_children: boolean }) {
  const g = new WriteGraph(env);
  const { type } = input;
  if (type === "campaign" && input.into) throw new UserError("A campaign cannot be copied into something.");
  const adsField = "ads.limit(100){id,name}";
  const source = await findOne(g, ({ campaign: "campaigns", ad_set: "adsets", ad: "ads" } as const)[type], input.source, {
    campaign: `id,name,account_id,objective,adsets.limit(100){id,name,${adsField}}`,
    ad_set: `id,name,account_id,campaign_id,optimization_goal,${adsField}`,
    ad: "id,name,account_id,adset_id",
  }[type]);
  const parent = input.into && (await findOne(g, type === "ad" ? "adsets" : "campaigns", input.into, "id,name,account_id"));
  const parentId: string = parent ? parent.id : type === "ad" ? source.adset_id : source.campaign_id;
  const adsets: any[] = input.include_children ? (source.adsets?.data ?? []) : [];
  const ads: any[] = input.include_children && type === "ad_set" ? (source.ads?.data ?? []) : [];
  const total = 1 + ads.length + adsets.reduce((n, s) => n + 1 + (s.ads?.data?.length ?? 0), 0);
  if (total > MAX_COPIES || source.adsets?.paging?.next || source.ads?.paging?.next) {
    throw new UserError(`That is ${total} objects, more than the ${MAX_COPIES} one call can copy. Set include_children to false, then copy its ad sets into the new campaign one at a time.`);
  }
  const name = input.new_name ?? `${source.name} - Copy`;
  const edge = ({ campaign: "campaigns", ad_set: "adsets", ad: "ads" } as const)[type];
  await assertNewName(g, edge, type === "campaign" ? g.act : parentId, name);

  const failed: string[] = [];
  const copied = { ad_sets: 0, ads: 0 };
  const copy = async (kind: "campaign" | "ad_set" | "ad", id: string, into?: string): Promise<string> => {
    const r = await g.post(`${id}/copies`, {
      status_option: "PAUSED",
      rename_options: { rename_strategy: "NO_RENAME" },
      ...(kind !== "ad" && { deep_copy: false }),
      ...(into && { [kind === "ad" ? "adset_id" : "campaign_id"]: into }),
    });
    const made = r[{ campaign: "copied_campaign_id", ad_set: "copied_adset_id", ad: "copied_ad_id" }[kind]] ?? r.ad_object_ids?.[0]?.copied_id;
    if (!made) throw new UserError("Meta did not return the copy's ID.");
    return String(made);
  };
  const child = async (kind: "ad_set" | "ad", o: any, into: string) => {
    try {
      const id = await copy(kind, o.id, into);
      copied[kind === "ad" ? "ads" : "ad_sets"]++;
      return id;
    } catch (e) {
      failed.push(`${kind} "${o.name}" (${o.id}): ${e instanceof UserError ? e.message : "connection failed"}`);
    }
  };
  const copyAds = async (list: any[], into: string) => {
    for (let i = 0; i < list.length; i += 5) await Promise.all(list.slice(i, i + 5).map((ad) => child("ad", ad, into)));
  };

  const id = await copy(type, source.id, type === "campaign" ? undefined : parentId);
  await g.post(id, { name }).catch((e) => failed.push(`renaming the copy: ${e instanceof UserError ? e.message : "connection failed"}`));
  await copyAds(ads, id);
  for (const s of adsets) {
    const adsetId = await child("ad_set", s, id);
    if (adsetId) await copyAds(s.ads?.data ?? [], adsetId);
  }
  return {
    type, id, name, status: "PAUSED", copied_from: source.id, copied_children: copied,
    ...(failed.length && { not_copied: failed, note: "The rest was copied. Copy only what is listed here, do not repeat the whole call." }),
  };
}

export async function searchTargeting(g: Graph, o: { kind: "location" | "detailed" | "language"; query: string; location_types?: string[]; country?: string; limit: number }) {
  const r = o.kind === "detailed"
    ? await g.get(`${g.act}/targetingsearch`, { q: o.query, limit: o.limit })
    : await g.get("search", {
        type: o.kind === "location" ? "adgeolocation" : "adlocale", q: o.query, limit: o.limit,
        ...(o.kind === "location" && { location_types: o.location_types, country_code: o.country }),
      });
  const keep = ["id", "key", "name", "type", "path", "region", "country_code", "primary_city", "audience_size_lower_bound", "audience_size_upper_bound"];
  return { results: (r.data ?? []).slice(0, o.limit).map((x: any) => Object.fromEntries(keep.filter((k) => x[k] !== undefined).map((k) => [k, x[k]]))) };
}
