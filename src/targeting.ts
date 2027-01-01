import { UserError } from "./env";

type Spec = Record<string, any>;

/**
 * Prepares a targeting spec for a new ad set. When these switches are missing, Meta turns them on for new ad
 * sets, which would reach people or devices the original does not. Missing on the original means off.
 */
export function targetingForCreate(t: Spec): Spec {
  const auto = t.targeting_automation ?? {};
  const byDevice = t.user_os?.length || t.user_device?.length;
  return {
    ...t,
    targeting_automation: {
      ...auto,
      advantage_audience: auto.advantage_audience ?? 0,
      ...(byDevice && { individual_setting: { ...auto.individual_setting, device: auto.individual_setting?.device ?? 0 } }),
    },
  };
}

const PLACEMENT_KEY = /^(publisher_platforms|device_platforms|\w+_positions)$/;

/** Names if there are any, otherwise the raw value, so the summary leaves nothing out. */
function text(v: any): string {
  if (Array.isArray(v)) return v.map(text).join(", ");
  if (v && typeof v === "object") {
    const label = v.name ?? v.key ?? v.id;
    if (label === undefined) return Object.entries(v).map(([k, x]) => `${k}: ${text(x)}`).join("; ");
    return `${label}${v.region && v.region !== label ? `, ${v.region}` : ""}${v.radius ? ` (+${v.radius} ${v.distance_unit ?? ""})`.replace(" )", ")") : ""}`;
  }
  return String(v);
}

const lines = (o: Spec) => Object.entries(o).map(([k, v]) => `${k.replaceAll("_", " ")}: ${text(v)}`).join("\n");

export function summarizeTargeting(t: Spec): [string, string][] {
  const { geo_locations, excluded_geo_locations, age_min, age_max, age_range, genders, custom_audiences, excluded_custom_audiences, flexible_spec, exclusions, targeting_automation, ...rest } = t;
  const others = Object.fromEntries(Object.entries(rest).filter(([k]) => !PLACEMENT_KEY.test(k)));
  const gender = genders?.length === 1 ? (genders[0] === 1 ? "men" : "women") : "all genders";
  const { advantage_audience, ...automation } = targeting_automation ?? {};
  return [
    ["Locations", lines(geo_locations ?? {})],
    ["Excluded locations", lines(excluded_geo_locations ?? {})],
    ["Age and gender", `${age_min ?? 18} to ${age_max ?? 65}${(age_max ?? 65) >= 65 ? "+" : ""}, ${gender}${age_range ? ` (suggested age ${age_range.join(" to ")})` : ""}`],
    ["Audiences", text(custom_audiences ?? [])],
    ["Excluded audiences", text(excluded_custom_audiences ?? [])],
    ["Detailed targeting", (flexible_spec ?? []).map(lines).join("\nand also\n")],
    ["Detailed exclusions", lines(exclusions ?? {})],
    ["Advantage+ audience", advantage_audience ? "On: Meta can go beyond this audience" : "Off"],
    ["Other targeting", lines({ ...others, ...automation })],
  ];
}

export function placements(t: Spec, limited?: Spec): string {
  const set = Object.fromEntries(Object.entries(t).filter(([k]) => PLACEMENT_KEY.test(k)));
  return [
    t.publisher_platforms?.length ? "" : "Automatic: every placement Meta offers",
    lines(set),
    limited ? `limited spend on ${lines(limited)}` : "",
  ].filter(Boolean).join("\n");
}

interface Radius { radius?: number; unit?: "mile" | "kilometer" }
export interface Locations {
  countries?: string[];
  states?: string[];
  cities?: ({ key: string } & Radius)[];
  zip_codes?: string[];
  places?: ({ latitude?: number; longitude?: number; address?: string } & Radius)[];
}
export interface TargetingInput {
  locations?: Locations;
  excluded_locations?: Locations;
  age_min?: number;
  age_max?: number;
  suggested_age_min?: number;
  suggested_age_max?: number;
  gender?: "all" | "men" | "women";
  detailed_targeting?: Record<string, unknown[]>[];
  custom_audiences?: string[];
  excluded_custom_audiences?: string[];
  languages?: number[];
  advantage_audience?: boolean;
  placements?: "automatic" | Record<string, string[] | undefined>;
  other?: Record<string, unknown>;
}

const radius = (r: Radius) => (r.radius ? { radius: r.radius, distance_unit: r.unit ?? "mile" } : {});

function geo(l: Locations): Spec {
  return {
    ...(l.countries?.length && { countries: l.countries }),
    ...(l.states?.length && { regions: l.states.map((key) => ({ key })) }),
    ...(l.cities?.length && { cities: l.cities.map((c) => ({ key: c.key, ...radius(c) })) }),
    ...(l.zip_codes?.length && { zips: l.zip_codes.map((key) => ({ key })) }),
    ...(l.places?.length && {
      custom_locations: l.places.map((p) => {
        if (!p.address && (p.latitude === undefined || p.longitude === undefined)) throw new UserError("A place needs an address, or a latitude and longitude.");
        return { ...(p.address ? { address_string: p.address } : { latitude: p.latitude, longitude: p.longitude }), ...radius(p) };
      }),
    }),
  };
}

/** Applies the given parts to an existing spec. What is not given stays as it was. */
export function applyTargeting(existing: Spec, t: TargetingInput): Spec {
  const out: Spec = { ...existing };
  const put = (key: string, value: unknown, keep: boolean) => { if (keep) out[key] = value; else delete out[key]; };

  if (t.locations) out.geo_locations = geo(t.locations);
  if (t.excluded_locations) { const g = geo(t.excluded_locations); put("excluded_geo_locations", g, Object.keys(g).length > 0); }
  if (t.gender) put("genders", [t.gender === "men" ? 1 : 2], t.gender !== "all");
  if (t.custom_audiences) put("custom_audiences", t.custom_audiences.map((id) => ({ id })), t.custom_audiences.length > 0);
  if (t.excluded_custom_audiences) put("excluded_custom_audiences", t.excluded_custom_audiences.map((id) => ({ id })), t.excluded_custom_audiences.length > 0);
  if (t.languages) put("locales", t.languages, t.languages.length > 0);
  if (t.detailed_targeting) {
    // Older ad sets keep these beside flexible_spec, where they would still narrow the audience.
    for (const key of ["interests", "behaviors", "demographics", "life_events", "industries", "income", "family_statuses", "work_positions", "work_employers"]) delete out[key];
    put("flexible_spec", t.detailed_targeting, t.detailed_targeting.length > 0);
  }
  if (t.placements) {
    for (const key of Object.keys(out)) if (PLACEMENT_KEY.test(key)) delete out[key];
    if (t.placements !== "automatic") for (const [k, v] of Object.entries(t.placements)) if (v?.length) out[k] = v;
  }

  // Under Advantage+ audience Meta only takes ages as a suggestion, with the maximum fixed at 65.
  const was = existing.targeting_automation?.advantage_audience === 1;
  const on = t.advantage_audience ?? was;
  if (t.age_min !== undefined) out.age_min = t.age_min;
  if (t.age_max !== undefined) out.age_max = t.age_max;
  if (on && t.age_max !== undefined && t.age_max < 65) {
    throw new UserError("Meta does not allow a maximum age below 65 with Advantage+ audience. Use suggested_age_min and suggested_age_max, or turn it off.");
  }
  if (on && !was && t.age_max === undefined && ((out.age_min ?? 18) > 18 || (out.age_max ?? 65) < 65)) {
    out.age_range = [out.age_min ?? 18, out.age_max ?? 65];
    out.age_min = t.age_min ?? 18;
    out.age_max = 65;
  }
  if (!on && was && out.age_range) {
    out.age_min = t.age_min ?? out.age_range[0];
    out.age_max = t.age_max ?? out.age_range[1];
    delete out.age_range;
  }
  if (t.suggested_age_min !== undefined || t.suggested_age_max !== undefined) {
    if (!on) throw new UserError("Suggested ages only work with Advantage+ audience on. Use age_min and age_max.");
    out.age_range = [t.suggested_age_min ?? out.age_range?.[0] ?? 18, t.suggested_age_max ?? out.age_range?.[1] ?? 65];
  }
  if ((out.age_min ?? 18) > (out.age_max ?? 65)) throw new UserError("The minimum age is above the maximum age.");
  if (t.advantage_audience !== undefined) out.targeting_automation = { ...out.targeting_automation, advantage_audience: on ? 1 : 0 };

  for (const [k, v] of Object.entries(t.other ?? {})) put(k, v, v !== null);
  return targetingForCreate(out);
}
