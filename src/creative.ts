import { UserError } from "./env";
import { GraphError, type WriteGraph } from "./graph";

/**
 * Every creative feature key in Meta's v27.0 Business SDK (AdCreativeFeaturesSpec), except
 * standard_enhancements, the retired bundle. Each one is sent as OPT_OUT, because leaving a key out
 * is not an opt-out: Meta turns some features on by default.
 */
export const CREATIVE_FEATURES = `adapt_to_placement add_text_overlay ads_with_benefits advantage_plus_creative
app_highlights audio auto_promotion_tag biz_ai carousel_to_video catalog_feed_tag creative_stickers
customize_product_recommendation cv_transformation description_automation dha_optimization dynamic_cta_text
dynamic_partner_content enable_ncs_testimonials enhance_cta fb_feed_tag fb_reels_tag fb_story_tag
feed_caption_optimization generate_cta hide_price hyperlink_formatting ig_feed_tag ig_glados_feed ig_reels_tag
ig_stream_tag ig_video_native_subtitle image_animation image_auto_crop image_background_gen image_banner
image_brightness_and_contrast image_end_card image_enhancement image_templates image_text_translation
image_touchups image_uncrop inline_comment local_store_extension media_liquidity_animated_image media_order
media_type_automation multi_creative_post_carousel multi_photo_to_video music_generation pac_genai_recomposition
pac_recomposition pac_relaxation product_browsing product_extensions product_metadata_automation product_tags
profile_card profile_extension replace_media_text reveal_details_over_time show_destination_blurbs show_summary
site_extensions standard_enhancements_catalog text_extraction_for_headline text_extraction_for_tap_target
text_formatting_optimization text_generation text_optimizations text_overlay_translation text_translation
translate_voiceover video_auto_crop video_filtering video_highlight video_highlights video_to_image video_uncrop
video_uncrop_9x16_to_9x18 video_voiceover wa_mm_image_filtering wa_mm_text_truncation_length`.split(/\s+/);

/** The features Meta's Advantage+ creative guide documents. Used alone if Meta rejects the full list. */
export const DOCUMENTED_FEATURES = `adapt_to_placement add_text_overlay creative_stickers description_automation
enhance_cta image_animation image_background_gen image_brightness_and_contrast image_templates image_text_translation
image_touchups image_uncrop inline_comment media_type_automation pac_relaxation product_extensions
reveal_details_over_time text_optimizations text_translation translate_voiceover video_auto_crop video_filtering
video_uncrop`.split(/\s+/);

export type Features = Record<string, { enroll_status: "OPT_IN" | "OPT_OUT" } & Record<string, unknown>>;

/** Every known feature opted out, except those named in `on`. `keep` is an existing creative whose switched-on features stay on. */
export function featurePlan(on: string[] = [], off: string[] = [], keep?: any): Features {
  const plan: Features = Object.fromEntries(CREATIVE_FEATURES.map((f) => [f, { enroll_status: "OPT_OUT" as const }]));
  for (const [f, v] of Object.entries<any>(keep?.degrees_of_freedom_spec?.creative_features_spec ?? {})) {
    if (v?.enroll_status === "OPT_IN" && f !== "standard_enhancements") plan[f] = v;
  }
  for (const f of on) plan[f] = { ...plan[f], enroll_status: "OPT_IN" };
  for (const f of off) plan[f] = { enroll_status: "OPT_OUT" };
  return plan;
}

export const CREATIVE_READ_FIELDS =
  "id,name,status,title,body,object_type,object_story_spec,asset_feed_spec,object_story_id,effective_object_story_id," +
  "call_to_action_type,link_url,url_tags,instagram_user_id,product_set_id,authorization_category,video_id,thumbnail_url";

export interface AdCopy {
  headline: string | null;
  primary_text: string | null;
  description: string | null;
  cta: { type: string; value: Record<string, unknown> } | null;
  link: string | null;
}

export interface CopyResult {
  copy: AdCopy;
  /** Extra text variants on the source ad beyond the first of each, which one new ad cannot carry over. */
  otherVariants: { headlines: string[]; primary_texts: string[]; descriptions: string[]; links: string[] };
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const texts = (list: any): string[] => (Array.isArray(list) ? list.map((x) => text(x?.text)).filter((x): x is string => !!x) : []);

/** Reads the copy out of any creative shape: video, link/image, carousel parent, or multi-text asset feed. */
export function readCopy(creative: any): CopyResult {
  const spec = creative?.object_story_spec ?? {};
  const feed = creative?.asset_feed_spec ?? {};
  const v = spec.video_data;
  const l = spec.link_data ?? spec.template_data;

  const headlines = texts(feed.titles);
  const bodies = texts(feed.bodies);
  const descriptions = texts(feed.descriptions);
  const links: string[] = (Array.isArray(feed.link_urls) ? feed.link_urls : []).map((x: any) => text(x?.website_url)).filter(Boolean);

  const rawCta = v?.call_to_action ?? l?.call_to_action ?? feed.call_to_actions?.[0] ?? creative?.call_to_action ?? null;
  const ctaType = text(rawCta?.type) ?? text(feed.call_to_action_types?.[0]) ?? text(creative?.call_to_action_type);
  const link = text(rawCta?.value?.link) ?? text(l?.link) ?? links[0] ?? text(creative?.link_url);

  return {
    copy: {
      headline: text(v?.title) ?? text(l?.name) ?? headlines[0] ?? text(creative?.title),
      primary_text: text(v?.message) ?? text(l?.message) ?? bodies[0] ?? text(creative?.body),
      description: text(v?.link_description) ?? text(l?.description) ?? descriptions[0] ?? null,
      cta: ctaType ? { type: ctaType, value: { ...(rawCta?.value ?? {}) } } : null,
      link,
    },
    otherVariants: {
      headlines: headlines.slice(1),
      primary_texts: bodies.slice(1),
      descriptions: descriptions.slice(1),
      links: links.slice(1),
    },
  };
}

/** Builds the create-creative payload for a library video, using the source ad's copy and nothing from a catalog. */
export function buildCreative(
  source: any,
  copy: AdCopy,
  video: { id: string; thumbnail: string },
  name: string,
) {
  const spec = source.object_story_spec ?? {};
  const pageId = spec.page_id ?? (source.object_story_id ?? source.effective_object_story_id)?.split("_")[0];
  if (!pageId) throw new UserError("Could not read the source ad's Facebook Page.");
  if (!copy.primary_text && !copy.headline) throw new UserError("Could not read any text from the source ad.");

  const all = JSON.stringify(copy);
  if (/\{\{\s*product\./.test(all)) {
    throw new UserError("The source ad's text uses catalog placeholders such as {{product.name}}, which need a catalog. Name a source ad with fixed text.");
  }

  const value = { ...(copy.cta?.value ?? {}) };
  delete value.product_link;
  if (copy.link) value.link = copy.link;
  if (!copy.link && Object.keys(value).length === 0) {
    throw new UserError("Could not read the source ad's link or call to action.");
  }

  const oldMedia = spec.video_data ?? spec.link_data;
  const instagram = spec.instagram_user_id ?? source.instagram_user_id;
  return {
    name,
    object_story_spec: {
      page_id: pageId,
      ...(instagram && { instagram_user_id: instagram }),
      video_data: {
        video_id: video.id,
        image_url: video.thumbnail,
        ...(copy.headline && { title: copy.headline }),
        ...(copy.primary_text && { message: copy.primary_text }),
        ...(copy.description && { link_description: copy.description }),
        call_to_action: { type: copy.cta?.type ?? "NO_BUTTON", value },
        ...(oldMedia?.page_welcome_message && { page_welcome_message: oldMedia.page_welcome_message }),
      },
    },
    ...(source.url_tags && { url_tags: source.url_tags }),
    // Political and similar ads must keep their declared category.
    ...(source.authorization_category && source.authorization_category !== "NONE" && { authorization_category: source.authorization_category }),
    contextual_multi_ads: { enroll_status: "OPT_OUT" },
  };
}

/** Names of features a creative reads back as switched on. */
export const enrolledFeatures = (creative: any): string[] =>
  Object.entries<any>(creative?.degrees_of_freedom_spec?.creative_features_spec ?? {})
    .filter(([, v]) => v?.enroll_status === "OPT_IN")
    .map(([k]) => k);

/**
 * Creates a creative with exactly the planned enhancements. Meta retires feature keys over time and rejects
 * the whole request when one is sent, so an opted-out key it names in its error is dropped and the request repeated.
 * If the error blames the feature list without naming a key, only the documented features are sent.
 * The creative is then read back, and refused if Meta switched on anything that was not asked for.
 */
export async function publishCreative(g: WriteGraph, payload: Record<string, any>, plan: Features | null) {
  let features = plan ?? {};
  const refused: string[] = [];
  let id: string | undefined;
  for (let attempt = 0; !id; attempt++) {
    try {
      id = (await g.post(`${g.act}/adcreatives`, { ...payload, ...(plan && { degrees_of_freedom_spec: { creative_features_spec: features } }) })).id;
    } catch (e) {
      const said = e instanceof GraphError ? JSON.stringify(e.body) : "";
      const keys = Object.keys(features);
      const named = keys.filter((f) => new RegExp(`(?<![a-z0-9_])${f}(?![a-z0-9_])`).test(said) && f !== "audio");
      const vague = !named.length && /creative_features_spec|degrees_of_freedom/.test(said);
      const drop = named.length ? named : vague ? keys.filter((f) => !DOCUMENTED_FEATURES.includes(f) && features[f]!.enroll_status === "OPT_OUT") : [];
      if (!plan || !drop.length || attempt >= 12 || drop.some((f) => features[f]!.enroll_status === "OPT_IN")) throw e;
      refused.push(...drop);
      features = Object.fromEntries(Object.entries(features).filter(([f]) => !drop.includes(f)));
    }
  }

  const saved = await g.get(id, { fields: "degrees_of_freedom_spec,contextual_multi_ads,product_set_id" });
  const on = enrolledFeatures(saved);
  const surprise = plan ? on.filter((f) => features[f]?.enroll_status !== "OPT_IN") : [];
  if (surprise.length) throw new UserError(`Meta switched these enhancements on for the new creative: ${surprise.join(", ")}. No ad was created.`);
  const multi = saved.contextual_multi_ads?.enroll_status;
  if (multi === "OPT_IN" && payload.contextual_multi_ads?.enroll_status !== "OPT_IN") throw new UserError("Meta switched multi-advertiser ads on for the new creative. No ad was created.");
  if (saved.product_set_id && !payload.product_set_id) throw new UserError("Meta attached a product set to the new creative. No ad was created.");
  return {
    id: String(id),
    on,
    optedOut: Object.values(features).filter((f) => f.enroll_status === "OPT_OUT").length,
    refused,
    multiAds: multi === "OPT_OUT" ? "off (confirmed by Meta)" : multi === "OPT_IN" ? "on" : "opt-out sent, but Meta did not echo it back; check the ad in Ads Manager",
  };
}
