# VRCTH Tablet Cache

The shared feed for VRCTH Tablet, maintained by **Yunocat ༊∗·˚**. The service publishes the current shop directory, opening hours, live status, announcements and image atlases to GitHub Pages. World authors can use the configured prefab without running a mirror.

[Published feed](https://yunocat02.github.io/vrcthai-tablet-cache/) · [Workflow history](https://github.com/Yunocat02/vrcthai-tablet-cache/actions/workflows/pages.yml) · [VRCTHAI API](https://api.vrcthai.com/docs)

## Refresh cycle

A Cloudflare Worker dispatches [pages.yml](.github/workflows/pages.yml) on `main` every six minutes. The workflow accepts `workflow_dispatch` only. Keep the dispatch credential in the Worker secret store. A second scheduler would compete for the same update window.

The single-writer guard enforces at least 300 seconds between source refreshes. A job arriving up to 45 seconds early can wait and check again when no server cooldown applies. Queue delays, rate limits and Pages propagation can extend the time between published snapshots. To check freshness, compare the timestamps in the manifest with the latest successful deployment.

Each cycle reads all pages of [shops](https://api.vrcthai.com/shops) in batches of 50, deduplicates by shop ID and excludes archived entries. The service checks [live status](https://api.vrcthai.com/shops/live-status) using ETags when available and reads [community news](https://api.vrcthai.com/vrchat/news) once per cycle.

### Two lanes

Every cycle still runs as the single writer, but it deploys Pages only when it has to:

| Lane | Content | Where | When |
|---|---|---|---|
| Slow | `manifest.json`, `shops.json`, `status.json`, atlases | GitHub Pages | Shops, news or images changed, or the served status is `PAGES_REFRESH_MINUTES` old (default `0`: every cycle, which tablets built before the Gist lane need; set 30 once every world has the new tablet; at most 60). Each deployment refreshes `catalogCheckedAt` and `newsCheckedAt`; tablets mark shops and news stale after 2 hours |
| Fast | `status.json` with `statusCheckedAt` | A GitHub Gist | Every cycle, when its catalog matches the one Pages serves |

The Gist file has the Pages `status.json` fields plus `statusCheckedAt`. It is written only when its `catalogVersion` equals the catalog Pages currently serves. After a catalog change it pauses until Pages serves the new catalog. Readers must still check `catalogVersion` and never accept an older `statusCheckedAt`.

To turn the fast lane on, the repository owner creates a Gist with a file named `status.json`, then adds the repository variable `GIST_ID` (the Gist id) and the secret `GIST_TOKEN` (a fine-grained token with only the Gists read and write permission). Without both, the Gist step is skipped. A Gist failure is reported as a warning and never blocks the Pages deployment.

## Published files

| Path | Contents |
| --- | --- |
| [manifest.json](https://yunocat02.github.io/vrcthai-tablet-cache/manifest.json) | Schema, catalog and status versions, check times and per-sheet revisions |
| [shops.json](https://yunocat02.github.io/vrcthai-tablet-cache/shops.json) | Shop profiles, tags, age advisories, opening windows, image coordinates and news |
| [status.json](https://yunocat02.github.io/vrcthai-tablet-cache/status.json) | Status, attendance, source and check time keyed by shop ID |
| `atlas/logo-00.png` … `logo-07.png` | Up to 64 logos per sheet |
| `atlas/banner-00.png` … `banner-15.png` | Up to 32 banners per sheet |
| `atlas/news-00.png` and `news-01.png` | Alternating sheets of up to 32 news images each |
| `layout.json` | Slot assignments, ID and URL fingerprints and image check times for the next refresh |

### Reader contract

- Require schema version 1. Match `catalogVersion` and `statusVersion` to the manifest before replacing a working snapshot. Interpret each opening window as a half-open interval in Unix seconds. Display local times in GMT+7.
- Weekly, monthly, one-off and overnight openings are estimates. Use the per-shop `checkedAt` for live status. Treat readings older than 15 minutes as stale. HTTP 304 preserves the previous observation time. A null attendance count means unknown.
- Show an **18+** advisory for `adultOnly`. Older snapshots may require the `nsfw` or `18+` tag. The advisory also applies to linked news. All shops remain visible.
- Optional community fields, absent in older snapshots: `discord` (canonical `https://discord.gg/<code>` invite), `group` (VRChat group ID `grp_<uuid>`) and `worlds` (two to four world names, the first equal to `location`). The service never publishes `discord` or `group` for `adultOnly` shops; readers should also hide them there. Shop descriptions still strip links and identifiers.
- Optional `descriptionWrap`: the same description with U+200B between Thai words (at most 960 characters). Removing the marks gives `description` exactly. uGUI breaks lines only at spaces, so readers use it to break Thai lines between words; readers that ignore it keep the plain description.
- The news list contains up to 50 entries with pinned posts first. It may include one-off openings. Use `publishedAt` for post age and `start` and `end` for complete event intervals. An event without an end time remains a news item. Resolve shop links by `shopId` and display `shopName` for unlinked announcements. Treat an absent news list as empty.
- News titles are limited to 96 characters and bodies to 360. Missing translations use the source language. The feed strips links, contact details and platform identifiers. During a news outage the service can retain validated, unexpired entries and their original `newsCheckedAt`.

### Images

Sheets are 1024 × 1024 PNGs, allocated on demand. Coordinates in `{page, uv: [x, y, width, height]}` use a bottom-left origin and exclude a two-pixel gutter. Reuse matching revisions, center-crop banners to fill their frames and leave missing images empty.

The service checks changed URLs and revalidates unchanged images after 60 minutes. It processes up to 256 URLs per cycle, with a limit of 6 MiB and 12 megapixels per static JPEG, PNG or WebP file. News sheets have a 20-minute reuse delay. During that window the service retains only images that still match the corresponding news item.

Removed shops leave reserved slots to prevent stale clients from displaying another shop's image. Each shop image type has 512 lifetime slots. Expand the prefab URL arrays and [atlas limits](src/atlas.ts) together before reaching capacity. Preserve all existing page and slot numbers.

## Local verification

Use Node.js 24.12 or later in the 24.x series.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
```

The check runs the type checker and offline tests, exercises the guard in a temporary Git repository, then generates and validates fixtures in `out/`. Keep fixture output out of production.

## Deployment and recovery

The workflow runs on `Yunocat02/vrcthai-tablet-cache` with GitHub Actions selected as the Pages source. After confirming data permissions, configure the repository variables `VRCTHAI_APPROVED=yes` and `IMAGE_HOSTS=cdn.vrcthai.com`. Publish only validated `.live-site/` output. Keep snapshots and image files out of Git and remove temporary artifacts after deployment. Monitor [Pages usage limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) as adoption grows.

The `vrcth-sync-state` branch contains a single fileless commit that protects the update window. Preserve it during maintenance. For a migration, pause dispatches, wait for active jobs to finish, run `node src/migrate-guard.ts <branch> "<header>"` locally and verify the original SHA before publishing the code and state together.

Pages can acknowledge a deployment and keep serving an older snapshot, or time out and cancel it. When the served manifest does not match the guard, the next job logs `RESUMING_FROM_SERVED_DEPLOYMENT` and continues from the bundle Pages actually serves, because that is the only snapshot clients can have seen. It validates the complete bundle, discards the newer live-status ETag and honors the existing cooldown. Any other restore error still stops the refresh. The deploy job calls the Pages deployment API itself with a unique build version per run: the guard state commit that run pushed (Pages refuses a version that is not a commit). If that step fails for any reason, the job falls back to actions/deploy-pages. actions/deploy-pages always used the commit SHA, which every scheduled run shares, so Pages received duplicate versions and often kept serving older files while reporting success. The job waits up to 10 minutes for Pages, then up to about 3.5 minutes for the served manifest.json to match, and records the delay in the run summary. A miss raises a PAGES_NOT_LIVE warning; the next run recovers.

| Condition | Operator action |
| --- | --- |
| HTTP 429 | Stop the cycle and honor Retry-After. Without a server value, start at 15 minutes and double on recurrence. Allow at least 60 minutes if image checks began. |
| `GUARD_UNFINISHED` | Verify that the previous job stopped and its cooldown expired before clearing the busy flag. Preserve the image cooldown. |
| Persistent `CACHE_MISMATCH`, `SHEET_HASH`, or deploys that keep timing out | Pause dispatches and verify the last published bundle and slot assignments. Restore a known matching manifest checksum only after checking image ownership, clear the ETag and preserve all cooldowns. |
| `CATALOG_SUSPICIOUS_DROP` | Verify the source before adjusting thresholds. An empty catalog or loss of more than half the shops retains the previous version. |
| `NEWS_*` | Check the upstream schema, publication times and image associations. Inspect the previous news timestamp for `NEWS_UNAVAILABLE`. |
| `missing`, `deferred`, `full` | Check the image host and format, wait for the next cycle or review slot capacity respectively. |

## Data use

This independent community project uses data supplied by [VRCTHAI](https://vrcthai.com/guide). Keep the source credit or shop endpoint visible in the prefab. Commercial worlds may use the prefab. Distribution must remain free. Reselling the prefab or API data, archiving shop records externally and collecting player information are prohibited.
