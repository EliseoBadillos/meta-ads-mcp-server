# Meta Ads MCP

Manage your Meta (Facebook and Instagram) ads from Claude or any other app that supports remote MCP servers. It runs on your own Cloudflare account (the free plan is enough), for one ad account, with a video library in R2. Uses Graph API v27.0.

Nobody else is in between: your tokens are stored as secrets in your own Cloudflare account.

This is an independent project, not made or endorsed by Meta.

## Set up

You need Node.js 22.19 or newer, a Cloudflare account with R2 turned on, a Meta access token, and an OpenRouter key if you want transcripts.

1. Clone this repository, then install and sign in to Cloudflare:

```bash
npm install
```

```bash
npx wrangler login
```

2. Create the video bucket and deploy. The last command prints your Worker's address.

```bash
npx wrangler r2 bucket create meta-ads-videos
```

```bash
npm run deploy
```

3. Make an access key. Keep it private: it is the only thing protecting your server.

```bash
openssl rand -hex 32
```

4. Set each secret from the table below. The command asks for the value, so it does not end up in a file or in your shell history.

```bash
npx wrangler secret put ACCESS_KEY
```

5. In Claude, add a custom connector with the URL `https://<worker>/mcp/<ACCESS_KEY>`.

Changing ads is off until you set `WRITES_ENABLED` to `true`. Try the read tools first.

Never commit tokens. For local development put them in `.dev.vars`, which git ignores.

## URLs

| Path | What it is |
| --- | --- |
| `/mcp/<ACCESS_KEY>` | The MCP endpoint (Streamable HTTP) |
| `/upload/<ACCESS_KEY>` | Upload page, and the upload endpoint |
| `/media/<expiry>/<signature>/<file>` | Expiring link to one video, created only when Meta or a transcription provider has to download it. It never contains the access key. |
| `/icon.png`, `/favicon.ico` | The icon. Public, because apps fetch it without the key. |

Anything else, including a wrong key, returns 404. Treat both keyed URLs like passwords.

Upload a video or an image (JPG or PNG, up to 30 MB) from a script. One request takes up to 100 MB; the page handles videos up to 4 GB:

```bash
curl -T video.mp4 "https://<worker>/upload/<ACCESS_KEY>?filename=video.mp4"
```

## Secrets

| Name | Value |
| --- | --- |
| `META_TOKEN` | Meta access token with `ads_read`, `ads_management`, `pages_read_engagement`. Lead forms and answers also need `leads_retrieval`, `pages_show_list` and `pages_manage_ads`. |
| `AD_ACCOUNT_ID` | Numeric ad account ID, with or without `act_` |
| `ACCESS_KEY` | Random string of at least 24 characters |
| `OPENROUTER_KEY` | OpenRouter API key |
| `WRITES_ENABLED` | `true` turns the write tools on. Anything else, or missing, keeps them off. |

Set one with `npx wrangler secret put <NAME>`, or in the Cloudflare dashboard under the Worker's Settings, Variables and Secrets. Changing `ACCESS_KEY` changes both URLs.

## Tools

Always on, and read-only on Meta: `list_campaigns`, `list_ad_sets`, `list_ads`, `list_creatives`, `get_daily_insights`, `list_videos`, `transcribe_video`, and:

| Tool | What it does |
| --- | --- |
| `get_performance` | Totals with frequency, split by age, gender, placement, device, country, region or hour, and compared with the period before |
| `rate_ads` | What to scale, pause or refresh, by fixed rules that come with the answer |
| `list_leads` | Instant form leads with their answers. Needs `leads_retrieval`. |
| `list_assets` | Pages with their lead forms, Instagram accounts, pixels, custom conversions |
| `check_account` | Rejected ads, payment problems, spending limit, learning limited ad sets, silent pixels, missing permissions |
| `get_change_history` | Who changed what, with old and new values |

Only with `WRITES_ENABLED` = `true`:

| Tool | What it does |
| --- | --- |
| `get_settings` | Every setting of one campaign, ad set, ad, creative or audience |
| `search_targeting` | Keys for countries, states, cities, zip codes, interests, behaviors, demographics, languages |
| `list_audiences`, `list_images` | Audiences in the account, images in the library |
| `create_campaign`, `update_campaign` | Objective, budgets, bidding, spend cap, schedule, special ad categories |
| `create_ad_set`, `update_ad_set` | Targeting, placements, optimization, bidding, schedule, budgets. Can start from an existing ad set. |
| `create_ad`, `update_ad` | Video or image, texts, CTA, link, URL parameters, enhancements, in any ad set |
| `create_creative`, `update_creative` | Creatives without an ad, or a changed copy; renaming |
| `duplicate` | Copies a campaign, ad set or ad with everything inside it, up to 35 objects per call |
| `set_status` | Unpause, pause or archive a campaign, ad set or ad |
| `create_audience`, `update_audience` | Website, engagement, customer list and lookalike audiences |
| `send_lead_results` | Tells Meta what became of leads (Conversions API for CRM), from the last 7 days |
| `launch_video_ad` | Shortcut: a library video beside an existing ad, copying its texts, with every enhancement off |

Settings without their own input go through `fields` (or `creative_fields`), in the API's own format. `src/fields.ts` lists what is accepted.

Good to know:

- Advantage+ creative enhancements and multi-advertiser ads are off in new ads unless asked for. The creative is read back, and refused if Meta switched on anything else. Editing an ad keeps the enhancements it had.
- Meta does not allow changing a creative's content, so `update_ad` gives the ad a new creative, which goes through review again. Creatives cannot be paused or archived.
- Archiving is permanent: Meta never lets an archived object run or be edited again.
- Since v27.0 a lookalike takes no country. The locations of the ad set decide where it delivers.
- New ad sets always state whether Advantage+ audience is on, because Meta switches it on when it is not mentioned.
- A name that is already taken is refused when creating, so a repeated call does not create a duplicate.
- Customers are normalized and hashed on the server before they go to Meta.

## Safety rules

Enforced in the Meta client (`WriteGraph` in `src/graph.ts`), so no tool can skip them:

- Nothing is deleted. There is no DELETE request, the `DELETED` status is refused, and so is the `method` parameter, which can turn a POST into a deletion. No code deletes from R2 either.
- New campaigns, ad sets, ads and copies are always `PAUSED`.

Who asked decides whether a change runs. Every tool that changes the account takes a `user_request`: the user's own words asking for it. With it, the change runs immediately, budget raises of any size included. Without it, because the AI had the idea itself or runs on a schedule, nothing changes and the tool returns a dot list of what would change, with current and new values, for the user to approve (`src/propose.ts`). The server cannot check that the quoted words are real: it relies on the AI being honest.

Anyone with the connector link can use these tools, so treat it like a password.

## Transcription cost

The upload page extracts the audio in the browser while the video uploads, and only that audio is sent to OpenRouter. Most models charge per second of audio, so the model decides the price: `TRANSCRIBE_MODELS` in `wrangler.jsonc` starts with `openai/whisper-large-v3` (about $0.00045 per minute in December 2026). Videos sent with `curl` have no extracted audio, so the video file itself is sent.

## Develop

```bash
npm install && npm run typecheck && npm test
```

```bash
npm run deploy
```

Request logging is off because the access key is part of the URL.

## License

MIT, see [LICENSE](LICENSE). It comes without any warranty: this software can spend real money on ads, and you are responsible for what it does in your account.
