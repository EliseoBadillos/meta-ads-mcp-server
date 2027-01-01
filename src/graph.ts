import { accountNumber, requireSecret, UserError, writesEnabled, type Env } from "./env";
import { multipartFile } from "./multipart";

type Params = Record<string, unknown>;

interface GraphErrorBody {
  message?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  error_data?: unknown;
  fbtrace_id?: string;
}

export class GraphError extends UserError {
  constructor(readonly status: number, readonly body: GraphErrorBody) {
    const detail = [body.error_user_title, body.error_user_msg].filter(Boolean).join(": ");
    const codes = [
      body.code !== undefined && `code ${body.code}`,
      body.error_subcode !== undefined && `subcode ${body.error_subcode}`,
      body.fbtrace_id && `trace ${body.fbtrace_id}`,
    ].filter(Boolean);
    super(`Meta API error: ${body.message ?? `HTTP ${status}`}${detail ? ` | ${detail}` : ""}${codes.length ? ` (${codes.join(", ")})` : ""}`);
  }
}

const encode = (params: Params) => {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) out.set(k, typeof v === "string" ? v : JSON.stringify(v));
  }
  return out;
};

/** Read-only Meta Graph client, used by every tool that only reads. */
export class Graph {
  readonly account: string;
  readonly act: string;
  protected readonly base: string;
  private readonly token: string;

  constructor(env: Env) {
    this.token = requireSecret(env, "META_TOKEN");
    this.account = accountNumber(env);
    this.act = `act_${this.account}`;
    this.base = `https://graph.facebook.com/${env.GRAPH_VERSION}`;
  }

  /** `token` replaces the saved one, for the few reads Meta only answers to a page's own token. */
  get<T = any>(path: string, params: Params = {}, token?: string): Promise<T> {
    return this.send<T>(`${this.base}/${path}?${encode(params)}`, { method: "GET" }, token);
  }

  protected async send<T>(url: string, init: RequestInit, token = this.token): Promise<T> {
    const res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      throw new GraphError(res.status, { message: `HTTP ${res.status}, response was not JSON` });
    }
    if (!res.ok || body?.error) throw new GraphError(res.status, body?.error ?? {});
    return body as T;
  }

  /** Writes only ever touch the configured ad account, even if the token can reach others. */
  assertOwned(object: { account_id?: string }, what: string) {
    if (object.account_id !== this.account) {
      throw new UserError(`${what} does not belong to the configured ad account.`);
    }
  }
}

/**
 * The only client that can write, and only while WRITES_ENABLED is "true". The rules every write must follow are
 * enforced here, so no tool can skip them: nothing is deleted, and everything new starts paused.
 */
export class WriteGraph extends Graph {
  constructor(env: Env) {
    if (!writesEnabled(env)) throw new UserError('Writes are off. Set the WRITES_ENABLED secret to "true" to turn them on.');
    super(env);
  }

  post<T = any>(path: string, params: Params): Promise<T> {
    for (const key of Object.keys(params)) {
      // Graph reads `method=delete` in a POST as a deletion, and nested specs could carry their own status.
      if (!/^[a-z][a-z_]*$/i.test(key) || /^(_?method|access_token|batch|adset_spec|campaign_spec)$/i.test(key)) {
        throw new UserError(`The parameter "${key}" is not allowed.`);
      }
    }
    if (params.status !== undefined && !["ACTIVE", "PAUSED", "ARCHIVED"].includes(params.status as string)) {
      throw new UserError("Only ACTIVE, PAUSED and ARCHIVED are allowed. This server never deletes.");
    }
    if (/\/(campaigns|adsets|ads)$/.test(path) && params.status !== "PAUSED") throw new UserError("New objects must be created paused.");
    if (path.endsWith("/copies") && params.status_option !== "PAUSED") throw new UserError("Copies must be created paused.");
    return this.send<T>(`${this.base}/${path}`, { method: "POST", body: encode(params) });
  }

  /** Adds an image to the ad account and returns its hash. */
  async uploadImage(file: R2ObjectBody, filename: string, type: string): Promise<string> {
    const { body, contentType } = multipartFile(file, { field: "filename", filename, type });
    const r = await this.send<any>(`${this.base}/${this.act}/adimages`, { method: "POST", headers: { "Content-Type": contentType }, body });
    const hash = Object.values<any>(r.images ?? {})[0]?.hash;
    if (!hash) throw new UserError("Meta did not return a hash for the image.");
    return hash;
  }
}

export const numericId = (id: string, what: string) => {
  if (!/^\d+$/.test(id)) throw new UserError(`${what} must be a numeric Meta ID.`);
  return id;
};

const KIND = { ads: ["ad", "effective_status,adset{name},campaign{name}"], adsets: ["ad set", "effective_status,campaign{name}"], campaigns: ["campaign", "effective_status"], customaudiences: ["audience", "subtype"] } as const;

/** Finds one object of this account by ID or name, and lists the options when a name fits several. */
export async function findOne(g: Graph, edge: keyof typeof KIND, nameOrId: string, fields: string) {
  const [kind, listFields] = KIND[edge];
  const wanted = nameOrId.trim();
  let id = wanted;
  if (!/^\d{10,}$/.test(wanted)) {
    const found = await g.get(`${g.act}/${edge}`, {
      fields: `id,name,${listFields}`,
      filtering: [{ field: "name", operator: "CONTAIN", value: wanted }],
      limit: 50,
    });
    const exact = found.data.filter((o: any) => o.name.trim().toLowerCase() === wanted.toLowerCase());
    const matches = exact.length ? exact : found.data;
    if (matches.length === 0) throw new UserError(`No ${kind} in this account is named "${wanted}".`);
    if (matches.length > 1) {
      const list = matches.slice(0, 15).map((o: any) => {
        const where = [o.campaign?.name, o.adset?.name].filter(Boolean).join(" / ");
        return `- ${o.id}: "${o.name}" (${o.effective_status ?? o.subtype})${where ? ` in ${where}` : ""}`;
      });
      throw new UserError(`${matches.length} ${kind}s match "${wanted}". Call this again with one of these IDs:\n${list.join("\n")}`);
    }
    id = matches[0].id;
  }
  const object = await g.get(id, { fields });
  g.assertOwned(object, `The ${kind} ${id}`);
  return object;
}

/** An agent that lost the answer to an earlier call would otherwise create the same thing twice. */
export async function assertNewName(g: Graph, edge: keyof typeof KIND, parent: string, name: string) {
  const found = await g.get(`${parent}/${edge}`, { fields: "id,name", filtering: [{ field: "name", operator: "CONTAIN", value: name }], limit: 100 });
  const same = found.data?.find((o: any) => o.name.trim() === name.trim());
  if (same) throw new UserError(`There is already an object of type ${KIND[edge][0]} named "${name}" there (${same.id}), so nothing was created. Use that one, or choose another name.`);
}
