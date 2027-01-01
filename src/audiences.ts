import { UserError, type Env } from "./env";
import { rawFields } from "./fields";
import { assertNewName, findOne, WriteGraph, type Graph } from "./graph";

type Params = Record<string, any>;
const READ = "id,name,account_id,description,subtype,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status,retention_days,rule,lookalike_spec,customer_file_source,time_created,time_updated";

export async function listAudiences(g: Graph, o: { limit: number; after?: string; name_contains?: string }) {
  const r = await g.get(`${g.act}/customaudiences`, {
    limit: o.limit, after: o.after,
    filtering: o.name_contains ? [{ field: "name", operator: "CONTAIN", value: o.name_contains }] : undefined,
    fields: "id,name,subtype,description,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status,retention_days,time_created",
  });
  return { audiences: r.data, next_cursor: r.paging?.next ? (r.paging.cursors?.after ?? null) : null };
}

export const getAudience = (g: Graph, nameOrId: string) => findOne(g, "customaudiences", nameOrId, READ);

export interface Customer { email?: string; phone?: string; first_name?: string; last_name?: string }

export interface AudienceInput {
  name: string;
  type: "website" | "engagement" | "customer_list" | "lookalike" | "other";
  description?: string;
  pixel_id?: string;
  source_type?: string;
  source_id?: string;
  event?: string;
  url_contains?: string;
  days?: number;
  source_audience?: string;
  percent?: number;
  from_percent?: number;
  customers?: Customer[];
  fields?: Params;
}

const DEFAULT_EVENT: Record<string, string> = { page: "page_engaged", ig_business: "ig_business_profile_all", lead: "lead_generation_submitted" };

function rule(source: { id: string; type: string }, days: number, filters: Params[]) {
  return { inclusions: { operator: "or", rules: [{ event_sources: [source], retention_seconds: days * 86400, filter: { operator: "and", filters } }] } };
}

export async function createAudience(env: Env, a: AudienceInput) {
  const g = new WriteGraph(env);
  const raw = rawFields("new audience", a.fields);
  let params: Params = {};
  if (a.type === "website") {
    if (!a.pixel_id) throw new UserError("Give the pixel_id.");
    const filters = [
      ...(a.event ? [{ field: "event", operator: "eq", value: a.event }] : []),
      ...(a.url_contains || !a.event ? [{ field: "url", operator: "i_contains", value: a.url_contains ?? "" }] : []),
    ];
    params = { rule: rule({ id: a.pixel_id, type: "pixel" }, a.days ?? 30, filters), prefill: true };
  } else if (a.type === "engagement") {
    if (!a.source_type || !a.source_id) throw new UserError("Give the source_type and source_id.");
    const event = a.event ?? DEFAULT_EVENT[a.source_type];
    if (!event) throw new UserError(`Give the event to count for ${a.source_type}.`);
    params = { rule: rule({ id: a.source_id, type: a.source_type }, a.days ?? (a.source_type === "lead" ? 90 : 365), [{ field: "event", operator: "eq", value: event }]), prefill: true };
  } else if (a.type === "customer_list") {
    params = { subtype: "CUSTOM", customer_file_source: "USER_PROVIDED_ONLY" };
  } else if (a.type === "lookalike") {
    if (!a.source_audience) throw new UserError("Give the source_audience.");
    const percent = a.percent ?? 1;
    if (a.from_percent !== undefined && a.from_percent >= percent) throw new UserError("from_percent must be below percent.");
    const origin = await getAudience(g, a.source_audience);
    // Since v27.0 Meta takes no country here: the ad set's locations decide where a lookalike delivers.
    params = { subtype: "LOOKALIKE", origin_audience_id: origin.id, lookalike_spec: { ratio: percent / 100, ...(a.from_percent && { starting_ratio: a.from_percent / 100 }) } };
  } else if (!Object.keys(raw).length) throw new UserError('An audience of type "other" is described entirely through fields.');
  if (a.customers?.length && a.type !== "customer_list") throw new UserError("Only a customer_list takes customers.");

  const data = a.customers?.length ? await hashCustomers(a.customers) : undefined;
  await assertNewName(g, "customaudiences", g.act, a.name);
  const { id } = await g.post(`${g.act}/customaudiences`, { ...params, ...(a.description && { description: a.description }), ...raw, name: a.name });
  let customers: unknown;
  if (data) {
    try {
      customers = await sendCustomers(g, id, data);
    } catch (e) {
      throw new UserError(`The audience was created as ${id}, but the customers were not added. Use update_audience, do not create it again. ${e instanceof UserError ? e.message : ""}`);
    }
  }
  return { audience_id: id, name: a.name, type: a.type, ...(customers ? { customers } : {}), note: "Meta fills new audiences over the next hours, so the size shows later." };
}

export async function updateAudience(env: Env, a: { audience: string; name?: string; description?: string; add_customers?: Customer[]; fields?: Params }) {
  const g = new WriteGraph(env);
  const params = { ...rawFields("audience", a.fields), ...(a.name && { name: a.name }), ...(a.description !== undefined && { description: a.description }) };
  if (!Object.keys(params).length && !a.add_customers?.length) throw new UserError("Nothing to change was given.");
  const data = a.add_customers?.length ? await hashCustomers(a.add_customers) : undefined;
  const before = await getAudience(g, a.audience);
  if (data && before.subtype !== "CUSTOM") throw new UserError("Customers can only be added to a customer list audience.");
  if (Object.keys(params).length) await g.post(before.id, params);
  const customers = data && (await sendCustomers(g, before.id, data));
  return { changed: Object.keys(params), ...(customers ? { customers } : {}), audience: await g.get(before.id, { fields: READ }) };
}

const hash = async (value: string) =>
  value && [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Meta only accepts personal data normalized and hashed, so nothing readable leaves this server. */
export async function hashCustomers(list: Customer[]) {
  return Promise.all(list.map(async (c) => {
    const email = c.email?.trim().toLowerCase() ?? "";
    const phone = c.phone?.replace(/\D/g, "").replace(/^0+/, "") ?? "";
    if (!email && !phone) throw new UserError("Each customer needs an email or a phone number.");
    const name = (s?: string) => s?.trim().toLowerCase().replace(/[^\p{L}\p{M}]/gu, "") ?? "";
    return Promise.all([email, phone, name(c.first_name), name(c.last_name)].map(hash));
  }));
}

async function sendCustomers(g: WriteGraph, id: string, data: string[][]) {
  const r = await g.post(`${id}/users`, {
    session: { session_id: crypto.getRandomValues(new Uint32Array(1))[0], batch_seq: 1, last_batch_flag: true, estimated_num_total: data.length },
    payload: { schema: ["EMAIL", "PHONE", "FN", "LN"], data },
  });
  return { received: r.num_received ?? data.length, invalid: r.num_invalid_entries ?? 0 };
}
