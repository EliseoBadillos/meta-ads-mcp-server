import { hashCustomers } from "./audiences";
import { UserError, type Env } from "./env";
import { findOne, numericId, WriteGraph, type Graph } from "./graph";
import { cursorOf, formLeads } from "./reads";

const LEAD = "id,created_time,ad_id,ad_name,adset_name,campaign_name,form_id,platform,is_organic,field_data";
const MAX_ADS = 20;

const shape = (l: any) => ({
  lead_id: l.id, time: l.created_time, campaign: l.campaign_name, ad_set: l.adset_name, ad: l.ad_name, ad_id: l.ad_id, form_id: l.form_id, platform: l.platform, organic: l.is_organic,
  answers: Object.fromEntries((l.field_data ?? []).map((f: any) => [f.name, f.values?.length === 1 ? f.values[0] : (f.values ?? []).join(", ")])),
});

const accountPages = async (g: Graph): Promise<any[]> => (await g.get(`${g.act}/promote_pages`, { fields: "id,name", limit: 50 })).data ?? [];
/** Forms belong to a page, and Meta only shows them to a token of that page. It is used here and never returned. */
const pageToken = async (g: Graph, page: string): Promise<string | undefined> => (await g.get(page, { fields: "access_token" })).access_token;

/** Leads with their answers: of one ad, one form, or every ad that brought leads in the period. */
export async function listLeads(g: Graph, o: { ad?: string; form_id?: string; days: number; limit: number; after?: string }) {
  if (o.ad && o.form_id) throw new UserError("Give an ad or a form_id, not both.");
  const since = Math.floor(Date.now() / 1000) - o.days * 86400;
  const query = { fields: LEAD, limit: o.limit, filtering: [{ field: "time_created", operator: "GREATER_THAN", value: since }] };
  if (o.ad || o.form_id) {
    let id: string;
    let token: string | undefined;
    if (o.ad) id = (await findOne(g, "ads", o.ad, "id,account_id")).id;
    else {
      id = numericId(o.form_id!, "form_id");
      const [form, pages] = await Promise.all([g.get(id, { fields: "page{id}" }), accountPages(g)]);
      if (!pages.some((p) => p.id === form.page?.id)) throw new UserError("That form does not belong to a page this ad account uses.");
      token = await pageToken(g, form.page.id);
    }
    const r = await g.get(`${id}/leads`, { ...query, after: o.after }, token);
    return { days: o.days, count: r.data.length, leads: r.data.map(shape), next_cursor: cursorOf(r) };
  }
  if (o.after) throw new UserError("Paging needs an ad or a form_id.");
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  const stats = await g.get(`${g.act}/insights`, { level: "ad", time_range: { since: day(since), until: day(Date.now() / 1000) }, fields: "ad_id,ad_name,actions", limit: 500 });
  const ads = stats.data.filter((d: any) => formLeads(d.actions) > 0).sort((a: any, b: any) => formLeads(b.actions) - formLeads(a.actions));
  const pages = await Promise.all(ads.slice(0, MAX_ADS).map((d: any) => g.get(`${d.ad_id}/leads`, query)));
  const all = pages.flatMap((p) => p.data.map(shape)).sort((a, b) => b.time.localeCompare(a.time));
  const cut = ads.length > MAX_ADS || all.length > o.limit || pages.some((p) => p.paging?.next);
  return { days: o.days, count: Math.min(all.length, o.limit), leads: all.slice(0, o.limit), ...(cut && { note: "There are more leads than shown. Ask per ad to page through them." }) };
}

/** What building an ad from nothing needs: pages, Instagram accounts, pixels, conversions and forms. */
export async function listAssets(g: Graph) {
  const errors: Record<string, string> = {};
  const attempt = async <T>(what: string, work: Promise<T>): Promise<T | null> => {
    try { return await work; } catch (e) { errors[what] = e instanceof UserError ? e.message : "The connection failed."; return null; }
  };
  const list = (edge: string, fields: string) => attempt(edge, g.get(`${g.act}/${edge}`, { fields, limit: 50 }).then((r) => r.data as any[]));
  const [pages, instagram, connected, pixels, conversions, creatives] = await Promise.all([
    attempt("pages", accountPages(g)),
    list("instagram_accounts", "id,username"),
    list("connected_instagram_accounts", "id,username"),
    list("adspixels", "id,name,last_fired_time"),
    list("customconversions", "id,name,custom_event_type,is_archived"),
    attempt("ads", g.get(`${g.act}/adcreatives`, { fields: "instagram_user_id,object_story_spec{page_id,instagram_user_id}", limit: 100 }).then((r) => r.data as any[])),
  ]);
  // Meta often lists no Instagram accounts for a token that can still use them, so the ones in existing ads are shown too.
  const inAds = new Map<string, string | null>();
  for (const c of creatives ?? []) {
    const id = c.instagram_user_id ?? c.object_story_spec?.instagram_user_id;
    if (id && !inAds.get(id)) inAds.set(id, c.object_story_spec?.page_id ?? null);
  }
  const withForms = await Promise.all((pages ?? []).slice(0, 10).map(async (p) => {
    const forms = await attempt(`forms of ${p.name}`, (async () => {
      const r = await g.get(`${p.id}/leadgen_forms`, { fields: "id,name,status,locale,leads_count,created_time,questions{key,label,type}", limit: 25 }, await pageToken(g, p.id));
      return r.data.map(({ questions, ...f }: any) => ({ ...f, questions: questions?.map((q: any) => q.label ?? q.key ?? q.type) }));
    })());
    // An account linked to a page shows up there and not always on the ad account.
    const linked = await attempt(`Instagram of ${p.name}`, g.get(p.id, { fields: "instagram_business_account{id,username}" }));
    return { page_id: p.id, name: p.name, instagram: linked?.instagram_business_account ?? null, lead_forms: forms };
  }));
  return { pages: withForms, instagram_accounts: [...new Map([...(instagram ?? []), ...(connected ?? [])].map((i) => [i.id, i])).values()], instagram_accounts_used_in_ads: [...inAds].map(([id, page_id]) => ({ id, page_id })), pixels, custom_conversions: conversions?.filter((c) => !c.is_archived) ?? null, ...(Object.keys(errors).length && { could_not_read: errors }) };
}

export interface LeadResult { lead_id?: string; email?: string; phone?: string; stage: string; time?: string; value?: number }

/** Tells Meta how leads turned out, in the format of its CRM integration for conversion leads. */
export async function sendLeadResults(env: Env, a: { dataset_id: string; leads: LeadResult[]; crm_name: string; currency?: string; test_event_code?: string }) {
  const g = new WriteGraph(env);
  const now = Math.floor(Date.now() / 1000);
  const data = await Promise.all(a.leads.map(async (l, i) => {
    if (!l.lead_id && !l.email && !l.phone) throw new UserError(`Lead ${i + 1} needs a lead_id, an email or a phone number.`);
    const time = l.time ? Math.floor(Date.parse(l.time) / 1000) : now;
    if (!Number.isFinite(time)) throw new UserError(`Lead ${i + 1} has a time that is not a date.`);
    if (time > now + 60 || time < now - 7 * 86400) throw new UserError(`Lead ${i + 1}: Meta only accepts changes from the last 7 days.`);
    if (l.value !== undefined && !a.currency) throw new UserError("A value also needs the currency.");
    const [em, ph] = l.email || l.phone ? (await hashCustomers([l]))[0]! : [];
    return {
      event_name: l.stage,
      event_time: time,
      action_source: "system_generated",
      user_data: { ...(l.lead_id && { lead_id: l.lead_id }), ...(em && { em: [em] }), ...(ph && { ph: [ph] }) },
      custom_data: { event_source: "crm", lead_event_source: a.crm_name, ...(l.value !== undefined && { value: l.value, currency: a.currency }) },
    };
  }));
  const pixels = await g.get(`${g.act}/adspixels`, { fields: "id,name", limit: 100 });
  const dataset = pixels.data?.find((p: any) => p.id === a.dataset_id);
  if (!dataset) throw new UserError("That dataset (pixel) is not in this ad account. Use list_assets to see them.");
  const r = await g.post(`${dataset.id}/events`, { data, test_event_code: a.test_event_code });
  return { sent_to: dataset.name, received: r.events_received ?? 0, ...(r.messages?.length && { messages: r.messages }), ...(a.test_event_code && { test: true }) };
}
