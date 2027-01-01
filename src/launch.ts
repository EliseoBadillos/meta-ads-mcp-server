import { signedMediaUrl } from "./auth";
import { buildCreative, CREATIVE_READ_FIELDS, featurePlan, publishCreative, readCopy } from "./creative";
import { UserError, type Env } from "./env";
import { findOne, numericId, WriteGraph } from "./graph";
import { updateRecord, type VideoRecord } from "./library";

const LOCK_MS = 3 * 60_000;
const POLL_MS = 4_000;
const POLLS = 10;

export interface LaunchInput {
  video_id: string;
  source_ad: string;
  ad_name?: string;
  allow_repeat?: boolean;
}

const SOURCE_AD_FIELDS = `id,name,account_id,campaign_id,campaign{name},adset_id,adset{name,is_dynamic_creative,promoted_object},status,conversion_domain,tracking_specs,creative{${CREATIVE_READ_FIELDS}}`;

export async function launchVideo(env: Env, origin: string, input: LaunchInput) {
  const g = new WriteGraph(env);

  // Read and validate the source ad before uploading anything.
  const source = await findOne(g, "ads", input.source_ad, SOURCE_AD_FIELDS);
  if (source.adset?.is_dynamic_creative) {
    throw new UserError("The source ad is in a dynamic creative ad set, which Meta limits to one ad. Name an ad in a regular ad set.");
  }
  if (source.adset?.promoted_object?.product_set_id) {
    throw new UserError("The source ad set promotes a catalog product set, so any ad in it would have products attached. Name an ad in an ad set without a catalog.");
  }
  let creative = source.creative ?? {};
  if (!creative.object_story_spec && !creative.asset_feed_spec) {
    creative = { ...creative, ...(await g.get(numericId(creative.id ?? "", "creative"), { fields: "call_to_action" })) };
  }
  const { copy, otherVariants } = readCopy(creative);
  buildCreative(creative, copy, { id: "0", thumbnail: "https://example.com" }, "check");

  const lock = Date.now() + LOCK_MS;
  const record = await updateRecord(env, input.video_id, (r) => {
    if (r.state !== "uploaded") throw new UserError("That video has not finished uploading.");
    if ((r.launchLockUntil ?? 0) > Date.now()) throw new UserError("Another launch of this video is running. Check list_videos in a few minutes.");
    const earlier = r.launches.find((l) => l.adsetId === source.adset_id);
    if (earlier && !input.allow_repeat) {
      throw new UserError(`This video is already in that ad set as ad ${earlier.adId} ("${earlier.adName}"). Set allow_repeat to launch it again.`);
    }
    r.launchLockUntil = lock;
  });

  try {
    const video = await prepareVideo(env, g, origin, record);
    if (!video.ready) {
      return {
        launched: false,
        meta_video_id: video.id,
        message: "Meta is still processing the video, so no ad has been created yet. Call this tool again with the same input in a minute or two; the video will not be uploaded again.",
      };
    }

    const name = input.ad_name?.trim() || record.name;
    const made = await publishCreative(g, buildCreative(creative, copy, { id: video.id, thumbnail: video.thumbnail! }, name), featurePlan());
    const tracking = (source.tracking_specs ?? []).filter((t: any) => t.fb_pixel || t.dataset);
    const ad = await g.post(`${g.act}/ads`, {
      name,
      adset_id: source.adset_id,
      creative: { creative_id: made.id },
      status: "PAUSED",
      ...(tracking.length && { tracking_specs: tracking }),
      ...(source.conversion_domain && { conversion_domain: source.conversion_domain }),
    });
    await updateRecord(env, record.id, (r) => {
      r.launches.push({ adId: ad.id, creativeId: made.id, adName: name, adsetId: source.adset_id, sourceAdId: source.id, at: new Date().toISOString() });
    });

    const saved = await g.get(ad.id, { fields: "status,campaign_id,adset_id,preview_shareable_link" });
    const skipped = Object.fromEntries(Object.entries(otherVariants).filter(([, v]) => v.length));
    return {
      launched: true,
      ad_id: ad.id,
      ad_name: name,
      status: saved.status,
      campaign: { id: saved.campaign_id, name: source.campaign?.name },
      ad_set: { id: saved.adset_id, name: source.adset?.name },
      copied_from: { ad_id: source.id, ad_name: source.name },
      copied: { ...copy, cta: copy.cta?.type ?? null, url_tags: creative.url_tags ?? null },
      ...(Object.keys(skipped).length && { source_text_variants_not_copied: skipped }),
      multi_advertiser_ads: made.multiAds,
      enhancements: { switched_on: made.on, opted_out: made.optedOut, not_accepted_by_meta: made.refused },
      catalog_attached: false,
      preview: saved.preview_shareable_link ?? null,
      ...(saved.status !== "PAUSED" && { warning: `Meta reports this ad as ${saved.status}, not PAUSED. Check it now.` }),
    };
  } finally {
    await updateRecord(env, record.id, (r) => {
      if (r.launchLockUntil === lock) delete r.launchLockUntil;
    }).catch(() => {});
  }
}

/** Uploads the video to Meta once, then waits a short while for it to finish processing. */
export async function prepareVideo(env: Env, g: WriteGraph, origin: string, record: VideoRecord) {
  let id = record.meta?.state === "failed" ? undefined : record.meta?.videoId;
  const save = (videoId: string, state: "processing" | "ready" | "failed", error?: string) =>
    updateRecord(env, record.id, (r) => {
      r.meta = { videoId, state, at: new Date().toISOString(), ...(error && { error }) };
    });

  if (!id) {
    const uploaded = await g.post(`${g.act}/advideos`, {
      name: record.name,
      file_url: await signedMediaUrl(env, origin, record.objectKey, 6 * 3600),
    });
    id = String(uploaded.id);
    await save(id, "processing");
  }

  for (let i = 0; i < POLLS; i++) {
    const v = await g.get(id, { fields: "status,picture" });
    const state = v.status?.video_status;
    if (state === "error" || state === "expired") {
      const phases = [v.status.uploading_phase, v.status.processing_phase];
      const why = phases.flatMap((p: any) => p?.errors ?? (p?.error ? [p.error] : [])).map((e: any) => e.message).filter(Boolean).join("; ");
      await save(id, "failed", why || state);
      throw new UserError(`Meta could not process the video: ${why || state}. The next launch will upload it again.`);
    }
    if (state === "ready") {
      const thumbs = await g.get(`${id}/thumbnails`, { fields: "uri,is_preferred" });
      const thumbnail = thumbs.data?.find((t: any) => t.is_preferred)?.uri ?? thumbs.data?.[0]?.uri ?? v.picture;
      if (thumbnail) {
        await save(id, "ready");
        return { id, ready: true as const, thumbnail: String(thumbnail) };
      }
    }
    if (i < POLLS - 1) await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { id, ready: false as const };
}
