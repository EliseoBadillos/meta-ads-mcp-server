import { UserError, type Env } from "./env";
import { rawFields } from "./fields";
import { assertNewName, findOne, GraphError, WriteGraph, type Graph } from "./graph";
import { minorUnits, toMinor } from "./money";
import { applyTargeting, placements, summarizeTargeting, targetingForCreate, type TargetingInput } from "./targeting";

/** Creates campaigns and ad sets, always paused. An ad set can copy an existing one, use the given settings, or both. */
export interface CreateInput {
  campaign?: { name: string; daily_budget?: number; lifetime_budget?: number } & CampaignSettings;
  /** Name or ID of the existing campaign that gets the ad set, when `campaign` is not being created. */
  into_campaign?: string;
  ad_set?: { name: string; daily_budget?: number; lifetime_budget?: number } & AdSetSettings;
  copy_from_ad_set?: string;
}

export interface CampaignSettings {
  objective?: string;
  bid_strategy?: string;
  spend_cap?: number;
  start_time?: string;
  stop_time?: string;
  special_ad_categories?: string[];
  special_ad_category_countries?: string[];
  fields?: Record<string, unknown>;
}

export interface AdSetSettings {
  targeting?: TargetingInput;
  optimization_goal?: string;
  billing_event?: string;
  destination_type?: string;
  pixel_id?: string;
  conversion_event?: string;
  page_id?: string;
  bid_strategy?: string;
  bid_amount?: number;
  minimum_roas?: number;
  start_time?: string;
  end_time?: string;
  fields?: Record<string, unknown>;
}

type Params = Record<string, any>;
type Row = [label: string, value: string];

/** Everything that will be sent, worked out before anything is written. */
interface Plan {
  campaign?: Params;
  intoCampaignId?: string;
  adset?: Params;
  /** The same ad set placed in the source's campaign, so Meta can check it before the new campaign exists. */
  rehearsal?: Params;
}

const AUTO_BID = "LOWEST_COST_WITHOUT_CAP";
const CAMPAIGN_FIELDS =
  "id,name,account_id,objective,status,buying_type,daily_budget,lifetime_budget,bid_strategy,special_ad_categories,special_ad_category_country,is_skadnetwork_attribution";
const SOURCE_FIELDS = `id,name,account_id,targeting,placement_soft_opt_out,optimization_goal,optimization_sub_event,billing_event,promoted_object,destination_type,attribution_spec,bid_strategy,bid_amount,bid_constraints,dsa_beneficiary,dsa_payor,regional_regulated_categories,regional_regulation_identities,campaign{${CAMPAIGN_FIELDS}}`;

export const hasBudget = (c: Params) => Number(c.daily_budget ?? 0) > 0 || Number(c.lifetime_budget ?? 0) > 0;
const filled = (v: unknown) => v !== undefined && v !== null && v !== "" && !(typeof v === "object" && Object.keys(v).length === 0);
const pick = (from: Params, keys: string[]) => Object.fromEntries(keys.filter((k) => filled(from[k])).map((k) => [k, from[k]]));
const categories = (list?: string[]) => (list ?? []).filter((c) => c !== "NONE");

/** The part of a bid strategy that lives on the ad set, even when the strategy is the campaign's. */
function bidLimit(strategy: string, from: Params): Params {
  if (strategy === "LOWEST_COST_WITH_BID_CAP" || strategy === "COST_CAP") {
    if (!Number(from.bid_amount)) throw new UserError(`The bid strategy ${strategy} needs a bid_amount on each ad set.`);
    return { bid_amount: Number(from.bid_amount) };
  }
  if (strategy === "LOWEST_COST_WITH_MIN_ROAS") {
    if (!filled(from.bid_constraints)) throw new UserError("The bid strategy LOWEST_COST_WITH_MIN_ROAS needs a minimum_roas on each ad set.");
    return { bid_constraints: from.bid_constraints };
  }
  return {};
}

export function campaignParams(c: CampaignSettings, currency: string, kind: "campaign" | "new campaign"): Params {
  return {
    ...pick(c, ["objective", "bid_strategy", "start_time", "stop_time"]),
    ...(c.spend_cap !== undefined && { spend_cap: String(toMinor(c.spend_cap, currency)) }),
    ...(c.special_ad_categories && { special_ad_categories: categories(c.special_ad_categories) }),
    ...(c.special_ad_category_countries && { special_ad_category_country: c.special_ad_category_countries }),
    ...rawFields(kind, c.fields),
  };
}

/** Everything but targeting and budgets, which need to know what is there already. */
export function adSetParams(a: AdSetSettings, currency: string, kind: "ad set" | "new ad set", existing: Params = {}): Params {
  const promoted = {
    ...(a.pixel_id && { pixel_id: a.pixel_id }),
    ...(a.conversion_event && { custom_event_type: a.conversion_event }),
    ...(a.page_id && { page_id: a.page_id }),
  };
  return {
    ...pick(a, ["optimization_goal", "billing_event", "destination_type", "bid_strategy", "start_time", "end_time"]),
    ...(filled(promoted) && { promoted_object: { ...existing.promoted_object, ...promoted } }),
    ...(a.bid_amount !== undefined && { bid_amount: toMinor(a.bid_amount, currency) }),
    // Meta counts ROAS in ten-thousandths: 1.5 is 15000.
    ...(a.minimum_roas !== undefined && { bid_constraints: { roas_average_floor: Math.round(a.minimum_roas * 10_000) } }),
    ...rawFields(kind, a.fields),
  };
}

function copyParams(source: Params): Params {
  return {
    ...pick(source, ["placement_soft_opt_out", "optimization_goal", "optimization_sub_event", "billing_event", "promoted_object", "attribution_spec", "dsa_beneficiary", "dsa_payor", "regional_regulated_categories", "regional_regulation_identities"]),
    // Meta reports these as placeholders when they are not set, and refuses them back.
    ...(filled(source.destination_type) && source.destination_type !== "UNDEFINED" && { destination_type: source.destination_type }),
    ...(source.optimization_sub_event === "NONE" && { optimization_sub_event: undefined }),
    targeting: targetingForCreate(source.targeting ?? {}),
  };
}

function assertCopyable(source: Params) {
  const c = source.campaign ?? {};
  if (source.promoted_object?.product_set_id || filled(source.targeting?.product_audience_specs)) {
    throw new UserError("That ad set uses a product catalog, which this tool does not copy. Use duplicate for that ad set.");
  }
  if (c.buying_type && c.buying_type !== "AUCTION") throw new UserError(`That ad set is bought as ${c.buying_type}. Use duplicate for that ad set.`);
  if (c.is_skadnetwork_attribution) throw new UserError("That ad set is in an iOS 14+ app campaign, which this tool does not copy. Use duplicate for that ad set.");
  if (!String(c.objective ?? "").startsWith("OUTCOME_")) {
    throw new UserError(`That ad set's campaign has the old objective ${c.objective}, which Meta no longer allows on new campaigns. Name one from a newer campaign.`);
  }
}

async function build(g: Graph, input: CreateInput): Promise<{ plan: Plan; details: Row[] }> {
  const [account, source, into] = await Promise.all([
    g.get(g.act, { fields: "currency" }),
    input.copy_from_ad_set ? findOne(g, "adsets", input.copy_from_ad_set, SOURCE_FIELDS) : undefined,
    input.into_campaign ? findOne(g, "campaigns", input.into_campaign, CAMPAIGN_FIELDS) : undefined,
  ]);
  const currency: string = account.currency;
  const money = (b: Params) =>
    b.daily_budget ? `${Number(b.daily_budget) / minorUnits(currency)} ${currency} per day` : `${Number(b.lifetime_budget) / minorUnits(currency)} ${currency} in total`;
  const budgetOf = (b: { daily_budget?: number; lifetime_budget?: number }, what: string): Params => {
    if (b.daily_budget !== undefined && b.lifetime_budget !== undefined) throw new UserError(`Give the ${what} a daily or a lifetime budget, not both.`);
    return {
      ...(b.daily_budget !== undefined && { daily_budget: String(toMinor(b.daily_budget, currency)) }),
      ...(b.lifetime_budget !== undefined && { lifetime_budget: String(toMinor(b.lifetime_budget, currency)) }),
    };
  };
  if (source) assertCopyable(source);
  const rows: Row[] = [];
  const plan: Plan = {};
  const sourceBid: string = input.ad_set?.bid_strategy ?? source?.bid_strategy ?? source?.campaign?.bid_strategy ?? AUTO_BID;

  let home: Params; // The campaign the ad set goes into, new or existing.
  if (input.campaign) {
    const c = input.campaign;
    const objective: string | undefined = source?.campaign.objective ?? c.objective;
    if (!objective) throw new UserError("Give an objective, or name an ad set to copy it from.");
    if (source && c.objective && c.objective !== objective) {
      throw new UserError(`The ad set to copy is in a ${objective} campaign, so its settings do not fit a ${c.objective} campaign.`);
    }
    const special = [...new Set([...categories(source?.campaign.special_ad_categories), ...categories(c.special_ad_categories)])];
    const countries = c.special_ad_category_countries ?? source?.campaign.special_ad_category_country;
    if (special.length && !filled(countries)) throw new UserError("A special ad category also needs special_ad_category_countries.");
    const budget = budgetOf(c, "campaign");
    home = plan.campaign = {
      name: c.name,
      objective,
      status: "PAUSED",
      buying_type: "AUCTION",
      // Without a campaign budget Meta needs an answer on letting ad sets lend each other budget: no.
      ...(hasBudget(budget) ? { ...budget, bid_strategy: sourceBid } : { is_adset_budget_sharing_enabled: false }),
      ...campaignParams(c, currency, "new campaign"),
      special_ad_categories: special,
      ...(special.length && { special_ad_category_country: countries }),
    };
    rows.push(
      ["New campaign", c.name],
      ["Objective", objective],
      ["Campaign budget", hasBudget(budget) ? `${money(budget)}, shared by its ad sets` : "None, each ad set has its own"],
      ["Special ad categories", special.length ? `${special.join(", ")} (${countries.join(", ")})` : "None declared"],
    );
  } else {
    if (!into || !input.ad_set) throw new UserError("Name the campaign and the ad set to create.");
    if (into.status !== "ACTIVE" && into.status !== "PAUSED") throw new UserError(`That campaign is ${into.status}, so nothing can be added to it.`);
    if (into.buying_type && into.buying_type !== "AUCTION") throw new UserError(`That campaign is bought as ${into.buying_type}. Only auction campaigns are supported here.`);
    if (source && source.campaign.objective !== into.objective) {
      throw new UserError(`The ad set to copy is in a ${source.campaign.objective} campaign, but "${into.name}" is ${into.objective}. They must have the same objective.`);
    }
    home = into;
    plan.intoCampaignId = into.id;
    rows.push(
      ["Into campaign", `${into.name} (${into.id}), ${into.status}`],
      ["Objective", into.objective],
      ["Campaign budget", hasBudget(into) ? `${money(into)}, shared by its ad sets. Not changed.` : "None, each ad set has its own"],
    );
  }

  if (input.ad_set) {
    const a = input.ad_set;
    const shared = hasBudget(home);
    const budget = budgetOf(a, "ad set");
    if (shared && hasBudget(budget)) {
      throw new UserError(`${input.campaign ? "The new campaign" : `"${home.name}"`} has a campaign budget that its ad sets share, so Meta does not allow a budget on the ad set. Leave out one of the two.`);
    }
    if (!shared && !hasBudget(budget)) throw new UserError("Give a daily_budget or lifetime_budget for the campaign or for the ad set.");
    if (budget.lifetime_budget && !a.end_time) throw new UserError("A lifetime budget needs an end_time.");
    if (!source && !a.optimization_goal) throw new UserError("Give an optimization_goal, or copy_from_ad_set.");
    if (!source && !a.targeting?.locations && !a.targeting?.custom_audiences?.length) throw new UserError("Give targeting with locations or custom audiences, or copy_from_ad_set.");
    const { bid_strategy, ...given } = adSetParams(a, currency, "new ad set", source);
    const own: Params = { billing_event: "IMPRESSIONS", ...(source && copyParams(source)), ...given };
    own.targeting = applyTargeting(source?.targeting ?? { age_min: 18, age_max: 65 }, a.targeting ?? {});
    const strategy: string = shared ? (home.bid_strategy ?? AUTO_BID) : (bid_strategy ?? sourceBid);
    if (bid_strategy && bid_strategy !== strategy) throw new UserError(`The campaign's budget is shared, so its bid strategy, ${strategy}, applies to all its ad sets.`);
    if ((given.bid_amount || given.bid_constraints) && strategy === AUTO_BID) throw new UserError("A bid_amount or minimum_roas also needs the matching bid_strategy.");
    const bids = { ...source, ...given };
    delete own.bid_amount;
    delete own.bid_constraints;
    plan.adset = {
      name: a.name,
      status: "PAUSED",
      ...own,
      ...(!shared && { ...budget, bid_strategy: strategy }),
      ...bidLimit(strategy, bids),
    };
    if (source && input.campaign && ["ACTIVE", "PAUSED"].includes(source.campaign.status) && !Number(source.campaign.lifetime_budget ?? 0)) {
      const { daily_budget, lifetime_budget, bid_strategy: _, bid_amount, bid_constraints, ...rest } = plan.adset;
      const own_budget = lifetime_budget ?? home.lifetime_budget;
      plan.rehearsal = {
        ...rest,
        campaign_id: source.campaign.id,
        ...(hasBudget(source.campaign)
          ? bidLimit(source.campaign.bid_strategy ?? AUTO_BID, source)
          : { ...(own_budget ? { lifetime_budget: own_budget } : { daily_budget: daily_budget ?? home.daily_budget }), bid_strategy: strategy, ...bidLimit(strategy, bids) }),
      };
    }
    const cap = plan.adset.bid_amount ? `, cap ${plan.adset.bid_amount / minorUnits(currency)} ${currency}` : plan.adset.bid_constraints ? `, ${JSON.stringify(plan.adset.bid_constraints)}` : "";
    rows.push(
      ["New ad set", a.name],
      ["Ad set budget", hasBudget(budget) ? money(budget) : "Uses the campaign budget"],
      ...summarizeTargeting(own.targeting),
      ["Placements", placements(own.targeting, own.placement_soft_opt_out)],
      ["Optimizes for", [own.optimization_goal, own.destination_type].filter(Boolean).join(", ")],
      ["Conversion", own.promoted_object ? Object.entries(own.promoted_object).map(([k, v]) => `${k}: ${v}`).join("\n") : ""],
      ["Bidding", strategy + cap],
    );
  }
  if (source) rows.push(["Copied from ad set", `${source.name} (${source.id})`]);
  rows.push(["Created as", "PAUSED, with no ads in it"]);
  return { plan, details: rows };
}

const CHECK_ONLY = { execution_options: ["validate_only"] };

export async function createObjects(env: Env, input: CreateInput) {
  const g = new WriteGraph(env);
  const { plan, details } = await build(g, input);
  if (plan.campaign) await assertNewName(g, "campaigns", g.act, plan.campaign.name);
  if (plan.adset && plan.intoCampaignId) await assertNewName(g, "adsets", plan.intoCampaignId, plan.adset.name);

  // Meta checks everything it can first, so a refusal normally leaves nothing half made.
  if (plan.campaign) await g.post(`${g.act}/campaigns`, { ...plan.campaign, ...CHECK_ONLY });
  if (plan.rehearsal) await g.post(`${g.act}/adsets`, { ...plan.rehearsal, ...CHECK_ONLY });
  if (plan.adset && plan.intoCampaignId) await g.post(`${g.act}/adsets`, { ...plan.adset, campaign_id: plan.intoCampaignId, ...CHECK_ONLY });

  const campaignId: string = plan.campaign ? (await g.post(`${g.act}/campaigns`, plan.campaign)).id : plan.intoCampaignId!;
  let adsetId: string | undefined;
  if (plan.adset) {
    try {
      adsetId = (await g.post(`${g.act}/adsets`, { ...plan.adset, campaign_id: campaignId })).id;
    } catch (e) {
      if (!plan.campaign) throw e;
      const why = e instanceof GraphError ? e.message : "The connection to Meta failed, so check Ads Manager for the ad set.";
      throw new UserError(`The campaign was created, paused, as ${campaignId}, but the ad set was not. Use create_ad_set with that campaign, do not create the campaign again. ${why}`);
    }
  }
  const made = [plan.campaign && `campaign ${campaignId}`, adsetId && `ad set ${adsetId}`].filter(Boolean).join(" and ");
  return { summary: `Created ${made}, paused.`, campaign_id: campaignId, adset_id: adsetId ?? null, status: "PAUSED", details: Object.fromEntries(details.filter(([, v]) => v)) };
}
