import { CREATIVE_READ_FIELDS, featurePlan, publishCreative, readCopy } from "./creative";
import { UserError, type Env } from "./env";
import { rawFields } from "./fields";
import { assertNewName, findOne, numericId, WriteGraph } from "./graph";
import { imageHash } from "./images";
import { prepareVideo } from "./launch";
import { getRecord, updateRecord } from "./library";

type Params = Record<string, any>;

export interface CreativeInput {
  video_id?: string;
  image_id?: string;
  image_hash?: string;
  page_id?: string;
  instagram_user_id?: string;
  headline?: string;
  primary_text?: string;
  description?: string;
  cta?: string;
  link?: string;
  url_parameters?: string;
  lead_form_id?: string;
  enhancements_on?: string[];
  enhancements_off?: string[];
  multi_advertiser_ads?: boolean;
  creative_fields?: Params;
}

const CREATIVE_FIELDS = `${CREATIVE_READ_FIELDS},account_id,degrees_of_freedom_spec,contextual_multi_ads`;
const SOURCE_AD = `id,name,account_id,adset_id,tracking_specs,conversion_domain,creative{${CREATIVE_FIELDS}}`;
const TEXTS = ["headline", "primary_text", "description", "cta", "link", "lead_form_id"] as const;
const MEDIA = ["video_id", "image_id", "image_hash"] as const;
const given = (c: CreativeInput, keys: readonly (keyof CreativeInput)[]) => keys.filter((k) => c[k] !== undefined);
export const changesCreative = (c: CreativeInput) =>
  given(c, [...TEXTS, ...MEDIA, "page_id", "instagram_user_id", "url_parameters", "enhancements_on", "enhancements_off", "multi_advertiser_ads", "creative_fields"]).length > 0;

type Media = { video: string; thumbnail: string } | { image: string };

function ctaFor(c: CreativeInput, old: any): Params {
  const value: Params = { ...old?.value };
  if (c.link !== undefined) value.link = c.link;
  if (c.lead_form_id !== undefined) value.lead_gen_form_id = c.lead_form_id;
  return { type: c.cta ?? old?.type ?? (c.lead_form_id ? "SIGN_UP" : "LEARN_MORE"), ...(Object.keys(value).length && { value }) };
}

/** The same post with changed text. Everything not mentioned, such as carousel cards, stays. */
function editStory(story: Params, c: CreativeInput): Params {
  const out = structuredClone(story);
  const kind = out.video_data ? "video_data" : out.link_data ? "link_data" : null;
  if (!kind) throw new UserError("That creative's format cannot be edited here. Set object_story_spec through creative_fields.");
  const d = out[kind];
  if (d.child_attachments?.length && given(c, ["headline", "description"]).length) {
    throw new UserError("That is a carousel, where each card has its own headline and description. Set object_story_spec through creative_fields.");
  }
  // Meta returns both the hash and a link to the same image, but accepts only one of them.
  if (d.image_hash) { delete d.image_url; delete d.picture; }
  const keys = kind === "video_data" ? { headline: "title", description: "link_description" } : { headline: "name", description: "description" };
  if (c.headline !== undefined) d[keys.headline] = c.headline;
  if (c.description !== undefined) d[keys.description] = c.description;
  if (c.primary_text !== undefined) d.message = c.primary_text;
  if (c.link !== undefined && kind === "link_data") d.link = c.link;
  if (given(c, ["cta", "link", "lead_form_id"]).length) d.call_to_action = ctaFor(c, d.call_to_action);
  return out;
}

/** A single video or image post, from the given text and whatever the source creative had. */
function newStory(c: CreativeInput, media: Media, source?: Params): Params {
  const { copy } = readCopy(source ?? {});
  const old = source?.object_story_spec ?? {};
  const pageId = c.page_id ?? old.page_id ?? (source?.object_story_id ?? source?.effective_object_story_id)?.split("_")[0];
  if (!pageId) throw new UserError("Give a page_id, or copy an existing ad.");
  const instagram = c.instagram_user_id ?? old.instagram_user_id ?? source?.instagram_user_id;
  const headline = c.headline ?? copy.headline;
  const message = c.primary_text ?? copy.primary_text;
  const description = c.description ?? copy.description;
  const link = c.link ?? copy.link ?? (c.lead_form_id ? "https://fb.me/" : null);
  if (!link) throw new UserError("Give a link, or a lead_form_id.");
  const cta = ctaFor({ ...c, link }, copy.cta);
  const welcome = (old.video_data ?? old.link_data)?.page_welcome_message;
  const common = { ...(message && { message }), call_to_action: cta, ...(welcome && { page_welcome_message: welcome }) };
  return {
    page_id: pageId,
    ...(instagram && { instagram_user_id: instagram }),
    ...("video" in media
      ? { video_data: { video_id: media.video, image_url: media.thumbnail, ...(headline && { title: headline }), ...(description && { link_description: description }), ...common } }
      : { link_data: { image_hash: media.image, link, ...(headline && { name: headline }), ...(description && { description }), ...common } }),
  };
}

/** The same multi-text creative with changed text. A changed text replaces all its variants; the other texts keep theirs. */
function editFeed(feed: Params, c: CreativeInput): Params {
  if (c.lead_form_id !== undefined) throw new UserError("That ad has several texts, so its form cannot be changed here. Set asset_feed_spec through creative_fields.");
  const out = structuredClone(feed);
  // Placement rules point at entries by label, so with rules every entry has to stay.
  const set = (key: string, field: string, value?: string) => {
    if (value === undefined) return;
    const entries: Params[] = out[key]?.length ? out[key] : [{}];
    out[key] = (out.asset_customization_rules?.length ? entries : entries.slice(0, 1)).map((e) => ({ ...e, [field]: value }));
  };
  set("titles", "text", c.headline);
  set("bodies", "text", c.primary_text);
  set("descriptions", "text", c.description);
  set("link_urls", "website_url", c.link);
  if (c.cta !== undefined) out.call_to_action_types = [c.cta];
  return out;
}

type Made = Awaited<ReturnType<typeof publishCreative>> & { dropped?: Params };

/** `keep` leaves the source's enhancements on. Otherwise everything is off unless asked for. */
async function makeCreative(env: Env, g: WriteGraph, origin: string, name: string, c: CreativeInput, source?: Params, keep = false): Promise<Made | { waiting: string }> {
  const raw = rawFields("creative", c.creative_fields);
  if (given(c, MEDIA).length > 1) throw new UserError("Give one of video_id, image_id or image_hash.");
  for (const f of [...(c.enhancements_on ?? []), ...(c.enhancements_off ?? [])]) if (!/^[a-z][a-z0-9_]+$/.test(f)) throw new UserError(`"${f}" is not an enhancement name.`);

  let media: Media | undefined;
  if (c.video_id) {
    const record = await getRecord(env, c.video_id);
    if (record.state !== "uploaded") throw new UserError("That video has not finished uploading.");
    const video = await prepareVideo(env, g, origin, record);
    if (!video.ready) return { waiting: video.id };
    media = { video: video.id, thumbnail: video.thumbnail };
  } else if (c.image_id) media = { image: await imageHash(env, g, c.image_id) };
  else if (c.image_hash) media = { image: c.image_hash };

  const story = source?.object_story_spec;
  const feed = source?.asset_feed_spec;
  // A post reused as it is keeps its products. A new post never gets any.
  const catalog = source?.product_set_id ? { product_set_id: source.product_set_id } : {};
  const newContent = !!media || given(c, TEXTS).length > 0;
  let content: Params;
  let dropped: Params | undefined;
  if (raw.object_story_spec || raw.object_story_id || raw.source_instagram_media_id || raw.source_facebook_post_id || raw.asset_feed_spec) {
    content = {}; // The caller supplies the whole post through creative_fields.
    if (raw.asset_feed_spec && !raw.object_story_spec && story) content = { object_story_spec: story };
  } else if (!newContent && source) {
    if (story) content = { object_story_spec: withoutImageLink(story), ...(feed && { asset_feed_spec: feed }), ...catalog };
    else if (source.object_story_id ?? source.effective_object_story_id) content = { object_story_id: source.object_story_id ?? source.effective_object_story_id };
    else throw new UserError("Could not read what that creative is made of.");
  } else if (!media && story && feed) {
    content = { object_story_spec: story.video_data || story.link_data ? editStory(story, c) : story, asset_feed_spec: editFeed(feed, c), ...catalog };
  } else if (!media && story) {
    content = { object_story_spec: editStory(story, c), ...catalog };
  } else {
    if (!media) throw new UserError(source ? "That ad's own video or image cannot be reused with new text. Give a video_id, image_id or image_hash." : "Give a video_id, image_id or image_hash.");
    content = { object_story_spec: newStory(c, media, source) };
    const { otherVariants } = readCopy(source ?? {});
    const lost = Object.entries(otherVariants).filter(([, v]) => v.length);
    if (lost.length) dropped = Object.fromEntries(lost);
  }
  const s = content.object_story_spec;
  if (s) content.object_story_spec = { ...s, ...(c.page_id && { page_id: c.page_id }), ...(c.instagram_user_id && { instagram_user_id: c.instagram_user_id }) };

  const multi = c.multi_advertiser_ads ?? (keep && source?.contextual_multi_ads?.enroll_status === "OPT_IN");
  const category = source?.authorization_category;
  const tags = c.url_parameters ?? source?.url_tags;
  const payload = {
    name,
    ...content,
    ...(tags && { url_tags: tags }),
    // Political and similar ads must keep their declared category.
    ...(category && category !== "NONE" && { authorization_category: category }),
    contextual_multi_ads: { enroll_status: multi ? "OPT_IN" : "OPT_OUT" },
    ...raw,
  };
  const plan = raw.degrees_of_freedom_spec ? null : featurePlan(c.enhancements_on, c.enhancements_off, keep ? source : undefined);
  return { ...(await publishCreative(g, payload, plan)), dropped };
}

/** The stored post without the duplicate image link that Meta does not accept back. */
function withoutImageLink(story: Params): Params {
  return story.video_data || story.link_data ? editStory(story, {}) : story;
}

const waiting = (id: string) => ({
  done: false,
  meta_video_id: id,
  message: "Meta is still processing the video, so nothing has been created or changed yet. Call this tool again with the same input in a minute or two; the video will not be uploaded again.",
});

const report = (m: Made) => ({
  creative_id: m.id,
  enhancements: { switched_on: m.on, opted_out: m.optedOut, not_accepted_by_meta: m.refused },
  multi_advertiser_ads: m.multiAds,
  ...(m.dropped && { text_variants_not_kept: m.dropped }),
});

async function sourceCreative(g: WriteGraph, from: { copy_from_ad?: string; copy_from_creative?: string }) {
  if (from.copy_from_ad && from.copy_from_creative) throw new UserError("Give copy_from_ad or copy_from_creative, not both.");
  if (from.copy_from_ad) {
    const ad = await findOne(g, "ads", from.copy_from_ad, SOURCE_AD);
    return { ad, creative: ad.creative as Params };
  }
  if (!from.copy_from_creative) return {};
  const creative = await g.get(numericId(from.copy_from_creative, "copy_from_creative"), { fields: CREATIVE_FIELDS });
  g.assertOwned(creative, `Creative ${creative.id}`);
  return { creative };
}

export interface CreateAdInput extends CreativeInput {
  name: string;
  ad_set: string;
  copy_from_ad?: string;
  copy_from_creative?: string;
  creative_id?: string;
  fields?: Params;
}

export async function createAd(env: Env, origin: string, a: CreateAdInput) {
  const g = new WriteGraph(env);
  const fields = rawFields("new ad", a.fields);
  if (a.creative_id && (changesCreative(a) || a.copy_from_ad || a.copy_from_creative)) throw new UserError("creative_id uses that creative as it is. To change it, use copy_from_creative.");
  const adset = await findOne(g, "adsets", a.ad_set, "id,name,account_id,optimization_goal,campaign{id,name}");
  await assertNewName(g, "ads", adset.id, a.name);
  const source = await sourceCreative(g, a);

  let creativeId = a.creative_id;
  let made: Made | undefined;
  if (creativeId) g.assertOwned(await g.get(numericId(creativeId, "creative_id"), { fields: "account_id" }), `Creative ${creativeId}`);
  else {
    const m = await makeCreative(env, g, origin, a.name, a, source.creative);
    if ("waiting" in m) return waiting(m.waiting);
    made = m;
    creativeId = m.id;
  }
  const tracking = (source.ad?.tracking_specs ?? []).filter((t: any) => t.fb_pixel || t.dataset);
  const ad = await g.post(`${g.act}/ads`, {
    ...(tracking.length && { tracking_specs: tracking }),
    ...(source.ad?.conversion_domain && { conversion_domain: source.ad.conversion_domain }),
    ...fields,
    name: a.name,
    adset_id: adset.id,
    creative: { creative_id: creativeId },
    status: "PAUSED",
  });
  if (a.video_id) {
    await updateRecord(env, a.video_id, (r) => {
      r.launches.push({ adId: ad.id, creativeId: creativeId!, adName: a.name, adsetId: adset.id, sourceAdId: source.ad?.id ?? "", at: new Date().toISOString() });
    });
  }
  const saved = await g.get(ad.id, { fields: "status,preview_shareable_link" });
  return {
    done: true, ad_id: ad.id, ad_name: a.name, status: saved.status,
    ad_set: { id: adset.id, name: adset.name }, campaign: adset.campaign,
    ...(made ? report(made) : { creative_id: creativeId }),
    preview: saved.preview_shareable_link ?? null,
  };
}

export interface UpdateAdInput extends CreativeInput { ad: string; name?: string; creative_id?: string; fields?: Params }

export async function updateAd(env: Env, origin: string, a: UpdateAdInput) {
  const g = new WriteGraph(env);
  const params: Params = { ...rawFields("ad", a.fields), ...(a.name && { name: a.name }) };
  const edits = changesCreative(a);
  if (a.creative_id && edits) throw new UserError("Give a creative_id or changes to the current creative, not both.");
  if (!edits && !a.creative_id && !Object.keys(params).length) throw new UserError("Nothing to change was given.");
  const ad = await findOne(g, "ads", a.ad, SOURCE_AD);
  let made: Made | undefined;
  if (edits) {
    // Meta does not allow changing a creative's content, so the ad gets a new one.
    const m = await makeCreative(env, g, origin, a.name ?? ad.name, a, ad.creative, true);
    if ("waiting" in m) return waiting(m.waiting);
    made = m;
  }
  if (a.creative_id) g.assertOwned(await g.get(numericId(a.creative_id, "creative_id"), { fields: "account_id" }), `Creative ${a.creative_id}`);
  const creative = made?.id ?? a.creative_id;
  await g.post(ad.id, { ...params, ...(creative && { creative: { creative_id: creative } }) });
  const saved = await g.get(ad.id, { fields: "name,status,effective_status,creative{id},preview_shareable_link" });
  return {
    done: true, ad_id: ad.id, name: saved.name, status: saved.status, effective_status: saved.effective_status,
    changed: [...Object.keys(params), ...(creative ? ["creative"] : [])],
    ...(creative && { previous_creative_id: ad.creative?.id, creative_id: saved.creative?.id, note: "Changing the creative sends the ad through Meta's review again." }),
    ...(made && report(made)),
    preview: saved.preview_shareable_link ?? null,
  };
}

export interface CreateCreativeInput extends CreativeInput { name: string; copy_from_ad?: string; copy_from_creative?: string }

export async function createCreative(env: Env, origin: string, a: CreateCreativeInput) {
  const g = new WriteGraph(env);
  const { creative } = await sourceCreative(g, a);
  const m = await makeCreative(env, g, origin, a.name, a, creative, !!creative);
  return "waiting" in m ? waiting(m.waiting) : { done: true, name: a.name, ...report(m) };
}

export async function updateCreative(env: Env, id: string, name?: string, adlabels?: unknown[]) {
  const g = new WriteGraph(env);
  if (!name && !adlabels) throw new UserError("Nothing to change was given.");
  const before = await g.get(numericId(id, "creative_id"), { fields: "id,name,account_id" });
  g.assertOwned(before, `Creative ${id}`);
  await g.post(id, { name, adlabels });
  return { creative_id: id, previous_name: before.name, name: (await g.get(id, { fields: "name" })).name };
}
