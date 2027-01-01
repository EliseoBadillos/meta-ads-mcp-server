export interface Env {
  VIDEOS: R2Bucket;
  META_TOKEN?: string;
  AD_ACCOUNT_ID?: string;
  ACCESS_KEY?: string;
  OPENROUTER_KEY?: string;
  WRITES_ENABLED?: string;
  GRAPH_VERSION: string;
  /** Comma-separated OpenRouter model IDs, tried in order. */
  TRANSCRIBE_MODELS: string;
  TRANSCRIBE_URL_MODELS: string;
}

/** An error whose message is safe and useful to show to the caller. */
export class UserError extends Error {}

/** Writes stay off unless the secret is exactly "true". */
export const writesEnabled = (env: Env) => env.WRITES_ENABLED?.trim() === "true";

export function requireSecret(env: Env, name: "META_TOKEN" | "AD_ACCOUNT_ID" | "OPENROUTER_KEY"): string {
  const value = env[name]?.trim();
  if (!value) throw new UserError(`The ${name} secret is not set on this Worker.`);
  return value;
}

export function accountNumber(env: Env): string {
  const id = requireSecret(env, "AD_ACCOUNT_ID").replace(/^act_/, "");
  if (!/^\d+$/.test(id)) {
    throw new UserError("AD_ACCOUNT_ID must be the numeric Meta ad account ID, with or without the act_ prefix.");
  }
  return id;
}
