import { UserError } from "./env";

/**
 * Every field Meta's v27.0 Business SDK accepts on each object, for the tools' `fields` input. An allowlist,
 * because Graph also takes control parameters in a POST body, such as `method=delete`.
 * Not listed here: fields with their own rule (name, status, budgets, targeting, creative) and nested
 * specs that could carry a status or budget past those rules (adset_spec, campaign_spec, adset_budgets).
 */
const list = (s: string) => s.trim().split(/\s+/);

const CAMPAIGN = list(`adlabels adset_bid_amounts bid_strategy budget_rebalance_flag budget_schedule_specs frequency_control_specs
is_adset_budget_sharing_enabled is_budget_schedule_enabled is_direct_send_campaign is_message_campaign is_meta_moment_maker_enabled
is_pca_unified is_reels_trending_ads_enabled is_skadnetwork_attribution iterative_split_test_configs migrate_to_advantage_plus
objective pacing_type promoted_object smart_promotion_type special_ad_categories special_ad_category special_ad_category_country
spend_cap start_time stop_time`);
const ADSET = list(`ad_set_goal adlabels adset_schedule attribution_spec automatic_manual_state bid_adjustments bid_amount bid_constraints
bid_strategy billing_event budget_schedule_specs campaign_attribution creative_sequence creative_sequence_repetition_pattern daily_imps
daily_min_spend_target daily_spend_cap date_format destination_type dsa_beneficiary dsa_payor end_time existing_customer_budget_percentage
frequency_control_specs full_funnel_exploration_mode is_ba_skip_delayed_eligible is_budget_schedule_enabled is_dc_follow_optimized
is_incremental_attribution_enabled is_sac_cfca_terms_certified is_sequenced_conversion_creation lifetime_imps lifetime_min_spend_target
lifetime_spend_cap live_video_ad_campaign_config max_budget_spend_percentage min_budget_spend_percentage
multi_event_conversion_attribution_window_seconds multi_optimization_goal_weight optimization_goal optimization_sub_event pacing_type
placement_soft_opt_out promoted_object rb_prediction_id regional_regulated_categories regional_regulation_identities relative_value
rf_prediction_id start_time time_based_ad_rotation_id_blocks time_based_ad_rotation_intervals time_start time_stop trending_topics_spec
tune_for_category value_rule_set_id value_rules_applied`);
const AD = list(`ad_schedule_end_time ad_schedule_start_time adlabels audience_id bid_amount conversion_domain creative_asset_groups_spec
creative_audience_pairing_persona creative_automation_spec display_sequence engagement_audience include_demolink_hashes priority tracking_specs`);
const AUDIENCE = list(`allowed_domains audience_labels claim_objective content_type countries customer_file_source description
enable_fetch_or_create event_source_group event_sources exclusions inclusionOperator inclusions lookalike_spec opt_out_link
parent_audience_id product_set_id retention_days rev_share_policy_id rule rule_aggregation use_for_products use_in_campaigns`);

export const FIELDS = {
  "new campaign": [...CAMPAIGN, "buying_type", "source_campaign_id", "topline_id"],
  campaign: CAMPAIGN,
  "new ad set": [...ADSET, ...list(`attribution_count_type budget_source budget_split_set_id is_dynamic_creative line_number source_adset_id topline_id`)],
  "ad set": ADSET,
  "new ad": [...AD, "dataset_split_specs", "date_format", "source_ad_id"],
  ad: AD,
  creative: list(`actor_id ad_disclaimer_spec adlabels applink_treatment asset_feed_spec authorization_category body branded_content
branded_content_sponsor_page_id bundle_folder_id call_to_action categorization_criteria category_media_source contextual_multi_ads
creative_sourcing_spec degrees_of_freedom_spec destination_set_id destination_spec dynamic_ad_voice enable_launch_instant_app
existing_post_title facebook_branded_content format_transformation_spec generative_asset_spec image_crops image_hash image_url
instagram_branded_content instagram_permalink_url instagram_user_id interactive_components_spec link_og_id link_url
marketing_message_structured_spec media_optimization_spec media_sourcing_spec object_id object_story_id object_story_spec object_type
object_url omnichannel_link_spec page_welcome_message place_page_set_id platform_customizations playable_asset_id portrait_customizations
product_set_id product_suggestion_settings recommender_settings regional_regulation_disclaimer_spec source_facebook_post_id
source_instagram_media_id source_threads_media_id template_url template_url_spec thumbnail_url title url_tags use_page_actor_override
wamo_whatsapp_identity_spec`),
  "new audience": [...AUDIENCE, ...list(`associated_audience_id creation_params dataset_id facebook_page_id is_snapshot is_value_based list_of_accounts
marketing_message_channels origin_audience_id partner_reference_key pixel_id prefill regulated_audience_spec subscription_info subtype
usage_restriction video_group_ids whats_app_business_phone_number_id`)],
  audience: [...AUDIENCE, "tags"],
} as const;

const ELSEWHERE: Record<string, string> = {
  name: "Use the name input.",
  status: "Use set_status. New objects are always created paused.",
  daily_budget: "Use the daily_budget input.",
  lifetime_budget: "Use the lifetime_budget input.",
  adset_budgets: "Change each ad set's budget with update_ad_set.",
  targeting: "Use the targeting input.",
};

/** Checks the free-form `fields` of a tool call. Values are passed on as given. */
export function rawFields(kind: keyof typeof FIELDS, given?: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(given ?? {})) {
    if (!(FIELDS[kind] as readonly string[]).includes(key)) {
      throw new UserError(`"${key}" cannot be set through fields. ${ELSEWHERE[key] ?? `Allowed for this ${kind.replace("new ", "")}: ${FIELDS[kind].join(", ")}.`}`);
    }
  }
  return { ...given };
}
