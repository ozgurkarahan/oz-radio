# Usage measurement

The template defaults to off. Enable `TELEMETRY_ENABLED=true` only after deploying
the same-origin `/privacy` page and setting `TELEMETRY_CONNECTION_STRING` to an
approved existing Application Insights component. These settings are already
plumbed through the azd environment, Bicep and backend boot block. `azd deploy`
builds/deploys the app; it does not necessarily update Bicep-managed environment
variables. Apply only these two runtime settings when enabling an existing app.
Do not change replicas, authentication, budgets or shared analytics ingestion.

GPC, DNT, `site-analytics-opt-out=1` and unreadable storage suppress measurement.
The `/privacy` control stores only this preference, synchronizes across tabs and
discards unsent data without stopping playback. Re-enabling starts observation
from that point, never backfills the opted-out interval. The server kill switch
affects new page loads; already-open pages retain their boot configuration.

## Definitions and limits

- `oz_load` is an initial page load, not a unique person or every SPA route.
  It includes a route template, referring domain and allow-listed campaign tags.
- `oz_first_value` is the first registered media playback or avatar first word
  on that page load. `oz_demo` records the furthest live-demo stage and outcome.
  A socket acceptance or RTC connection alone is not avatar activation.
- `oz_media` measures published library podcast audio/video and narrated-video
  audio/video, not creator previews, decorative media or avatar streams.
  Category and format are sent, never titles, content IDs, source URLs or SAS.
- A media attempt begins with actual advancing playback. Pause/resume,
  minimized background audio and same-item signed-link recovery retain it.
  Stop, replacement, format switch, unrecoverable error, natural end or page
  exit end it. A replay is a new attempt. Format renditions have independent
  durations and coverage.
- `active_s` is cumulative active wall-clock playback, rounded down to seconds.
  Pauses, stalls, seeks and muted audio do not add time. Faster playback accrues
  less wall time; genuinely progressing background audio counts. It is not
  proof of attention. `covered_pct` merges distinct played intervals; replaying
  the same passage increases time but not coverage.
- `completed=true` requires the native ended state AND at least 90% distinct
  played coverage of a known duration. Seek-to-end alone does not qualify.
  Unknown/invalid durations never complete.
- One random in-memory `operation_Id` per page load, no persistent visitor ID.
  Media `attempt` and `sample` are bounded page-scoped ordinals.
  At most 8 media attempts/page, each with start, up to 3 pause/hide checkpoints
  and 1 reserved terminal snapshot (40 media events). Total event ceiling is
  60/page; older event-specific ceilings remain unchanged. Range storage is
  bounded to 512 intervals; exceptionally fragmented playback can undercount.
- Beacon delivery, browser shutdown and background suspension are best-effort.
  A missing terminal event is **incomplete observation**, not proven abandonment.
  Opt-outs, blockers, daily ingestion caps and test traffic affect coverage.

## Reports (Application Insights Logs)

Always filter the shared resource by `cloud_RoleName == "oz-radio"`. Exclude
verification using `utm_medium=test` or `utm_campaign=live-verify-*`. Tag all live
checks accordingly. Untagged automation is not reliably distinguishable from
people. Location is approximate network geography, not identity.

### Page-load activation by source

```kusto
let events = customEvents
    | where timestamp > ago(7d) and cloud_RoleName == "oz-radio";
let arrivals = events
    | where name == "oz_load"
    | extend medium=tostring(customDimensions.utm_medium), campaign=tostring(customDimensions.utm_campaign)
    | where medium !~ "test" and campaign !startswith "live-verify"
    | summarize arg_min(timestamp, *) by operation_Id
    | project operation_Id, country=client_CountryOrRegion,
        source=coalesce(tostring(customDimensions.utm_source), tostring(customDimensions.referrer), "direct / unknown");
let activation = events
    | summarize media_started=countif(name == "oz_media" and tostring(customDimensions.phase) == "start"),
        media_completed=countif(name == "oz_media" and tostring(customDimensions.completed) == "true"),
        avatar_heard=countif((name == "oz_first_value" and tostring(customDimensions.kind) == "avatar")
            or (name == "oz_demo" and tostring(customDimensions.stage_reached) in ("first_word", "complete"))),
        demos_finished=countif(name == "oz_demo" and tostring(customDimensions.stage_reached) == "complete") by operation_Id;
arrivals | join kind=leftouter activation on operation_Id
| summarize page_loads=count(), listening_or_watching=countif(media_started > 0),
    completed_media=countif(media_completed > 0), heard_avatar=countif(avatar_heard > 0),
    finished_demo=countif(demos_finished > 0) by source, country
| order by page_loads desc
```

### Playback time and completion (do not sum cumulative snapshots)

```kusto
let events = customEvents
    | where timestamp > ago(7d) and cloud_RoleName == "oz-radio";
let arrivals = events | where name == "oz_load"
    | where tostring(customDimensions.utm_medium) !~ "test"
        and tostring(customDimensions.utm_campaign) !startswith "live-verify"
    | distinct operation_Id;
events | where name == "oz_media"
| join kind=inner arrivals on operation_Id
| extend attempt=toint(customDimensions.attempt), snapshot_ordinal=toint(customDimensions["sample"])
| summarize arg_max(snapshot_ordinal, *) by operation_Id, attempt
| summarize attempts=count(), active_minutes=sum(todouble(customDimensions.active_s))/60.0,
    completed=countif(tostring(customDimensions.completed) == "true"),
    incomplete_observation=countif(tostring(customDimensions.phase) != "end")
    by category=tostring(customDimensions.category), format=tostring(customDimensions.kind)
```

Count the latest snapshot per operation/attempt, then aggregate. A resumed
bookmark may naturally reach the end but not cover 90% in this attempt; it is
not reported as a completion. Sources come from the initial page load, not a
cross-site tracking identifier. Use separate reports for tagged verification
and external traffic; never infer unique visitors from these page-scoped IDs.

## Rollback

Set the app's `TELEMETRY_ENABLED=false` in both the azd environment and runtime.
If code rollback is needed, restore the captured prior image/revision and check
health, logs and browser flows. Never disable ingestion on a shared component.
Opting out does not delete already received events. Operational/security logs
and local playback-resume preferences are separate from optional usage telemetry.
