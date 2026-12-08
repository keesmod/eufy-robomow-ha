# Changelog

Changes to the dedicated mower bridge in `bridge/` and to its local Home
Assistant app candidate in `ha_app/`, which always carries the bridge's version.
The integration has its own [changelog](../CHANGELOG.md). Every version pins
`@keesmod/eufy-mega-client` to one release tarball, with its sha512 integrity
in the lockfile. No image is published, no app repository is listed and no
version has been released.

Every entry states its evidence. "Software-verified" means CI and synthetic
tests without a mower. Hardware evidence comes from the owned E15, recorded in
dated comments on
[issue #8](https://github.com/keesmod/eufy-robomow-ha/issues/8) unless another
record is named.

Upgrade and rollback follow the [deployment guide](../docs/bridge-deployment.md).
The data directory holds `mower-session.json` and `bridge-id`. The library's
changelog records no change of the persisted session or of the mower ids from
0.13.0 to 0.22.0, so every version below reads the data of another. Keep both
files, because the mower id the integration stores depends on them. A rollback
of the app restores the app backup that the update created, which brings back
the previous version with its options and data.

## 0.14.3 - 2026-12-08

### Fix Supervisor options healthcheck and HTTP/teardown edge cases

- `parseOptions()` now accepts string `hosts` values (matching Supervisor's
  `ha_app/config.yaml` `hosts: str?` schema) so the app container healthcheck
  succeeds when `hosts` is configured.
- Malformed HTTP request URLs now return `400 invalid_request` instead of
  throwing an uncaught exception in the bridge HTTP server.
- Bridge `#teardown()` now awaits in-flight cloud state reads before calling
  `client.shutdown()`.

Evidence: software-verified through bridge config, HTTP server and lifecycle
tests plus container smoke checks.
Upgrade: rebuild or reinstall bridge/app 0.14.3 and keep the existing data
directory. Rollback: restore bridge/app 0.14.2.

## 0.14.2 - 2026-11-22

### Lock qs 6.17.1

- The bridge and app lockfiles resolve `qs` 6.17.1 instead of 6.16.0. It
  reaches the bridge as a dependency of library 0.27.0.
  [GHSA-6pq8-jhm2-2vcw](https://github.com/advisories/GHSA-6pq8-jhm2-2vcw)
  lists versions 6.7.0 to 6.16.0 and made the bridge dependency audit fail.
  6.17.1 is outside that range. The library's main branch and the camera
  bridge already lock it.
- The library calls `qs.stringify` once, in its push registration, with string
  values only, no arrays and no options. The advisory needs
  `arrayFormat: 'comma'`, so that path is not in use. No other package,
  library, route, option or behavior changes. The library pin stays 0.27.0.

Evidence: software-verified. The 6.17.1 tarball from the npm registry matches
the locked sha512 integrity. The bridge dependency audit, the bridge tests and
the container and app smoke tests pass in CI.

Upgrade: install the matching app with a backup. Options, data, the session
and the mower id stay unchanged. The integration needs no update.
Rollback: restore the 0.14.1 app backup.

## 0.14.1 - 2026-10-13

### Lock http-cache-semantics 4.3.0

- The bridge and app lockfiles resolve `http-cache-semantics` 4.3.0 instead of
  4.2.0. It reaches the bridge through library 0.27.0, `got` and
  `cacheable-request`.
  [GHSA-ch52-4w7c-c8xp](https://github.com/advisories/GHSA-ch52-4w7c-c8xp)
  lists versions up to 4.2.0 and made the bridge dependency audit fail.
  4.3.0 is outside that range and clears the audit. Its `max-stale` handling
  is unchanged, and the upstream maintainer disputes the report.
- The library passes no response cache to `got`, so that cache logic is not
  in use in the bridge. No other package, library, route, option or behavior
  changes. The library pin stays 0.27.0.

Evidence: software-verified. The 4.3.0 tarball from the npm registry matches
the locked sha512 integrity. The bridge dependency audit, the bridge tests and
the container and app smoke tests pass in CI.

Upgrade: install the matching app with a backup. Options, data, the session
and the mower id stay unchanged. The integration needs no update.
Rollback: restore the 0.14.0 app backup.

## 0.14.0 - 2026-09-29

### Serve the cloud charger contact

- Pin library 0.27.0 from its published tarball with verified integrity.
- Serve `cloud_status.charger` beside activity. Both fields come from the
  same cloud record, share its receipt time and 90-second age bound, refresh
  together, and retain their last values marked stale after a failed read.
- The contact remains cloud evidence and never confirms a command. A failed
  cloud read does not invalidate local telemetry. No raw DP 108 is served.

Evidence: the release tarball matches its published SHA-256 checksum.
Software tests cover connected, disconnected, missing, invalid and unavailable
contacts, caching, failure, expiry and local command gates. The first hardware
read through this library passed on the owned E15 on 2026-09-29: connected
at the station, disconnected during mowing and a stop on the lawn, connected
on return. See the
[#86 receipt](https://github.com/keesmod/eufy-robomow-ha/issues/86#issuecomment-5891236606),
including the separate map cancellation and recovery observation.
Upgrade: rebuild the app or container and use integration 0.17.0 to display
`docked` from the contact. Rollback: restore bridge/app 0.13.4 and its lockfile.
Existing options and data directories keep their format.

## 0.13.4 - 2026-09-28

### Keep a command within the integration's timeout

- In `control` mode the bridge refuses to start when
  `2 × local_timeout_ms + control_read_back_ms` is not below 75000 ms, the
  integration's command timeout. A command's LAN part takes up to two
  `local_timeout_ms` steps, to connect and then for the command, plus the
  read-back. Before, each option was checked only against its own range.
- The configuration error names `control_read_back_ms` and both values. With
  the default `local_timeout_ms` of 10000 the largest read-back is 54999 ms.
  The defaults need 40000 ms.
- 0.13.2 raised the default `local_timeout_ms` to 10000. An installation that
  kept a read-back of 60000 ms then needed up to 80000 ms, so Home Assistant
  could report a command uncertain while the bridge still confirmed it.
- `observe_only` is unaffected. Settings writes use the library's own
  read-back bound and are not covered. No command replay, new option, route
  or library update.

Evidence: software-verified. The bridge suite covers the boundary at the
default and a changed `local_timeout_ms`, the defaults and `observe_only`.

Upgrade: in `control` mode, first bring `control_read_back_ms` within the rule
for the configured `local_timeout_ms`, for example 54000 with the default. Then
install the matching app with a backup. An over-budget configuration stops the
app at startup with `invalid configuration`. The integration needs no update.
Rollback: restore the 0.13.3 app backup. The lowered read-back also works with
0.13.3.

## 0.13.3 - 2026-09-28

### One recovery probe after an unconfirmed map cancellation

- After `cancel_unconfirmed` with confirmed local cleanup and returned
  shutdown, wait fifteen minutes. The next map request starts exactly one
  fresh acquisition, even if a stream lease is active. Only a valid new map
  plus confirmed cancellation and cleanup restores the normal schedule.
- Any failed probe, including failed provisioning or a demand without a valid
  map, blocks acquisition until restart. Unconfirmed local cleanup always
  requires restart. The last good map stays served with its stale flag and
  error while recovery is pending.
- The state document adds `maps.recovery` and `maps.last_recovery`. The latter
  keeps the latest probe result when ordinary demands resume, so a later
  observation can read its times and cancellation and cleanup confirmations.
- No command replay, settings write, new option or library update.

Evidence: software-verified with synthetic HTTP-route regressions for the
cool-down, clock corrections, concurrent requests, one probe, recovery, failed
probes, delayed shutdown and stopping the bridge. Hardware recovery was not
observed. #71 was closed on 2026-09-28 at the owner's request with that
observation waived. On 2026-09-28 the owner accepted the unknown remote lifetime for
this bounded rule and its future use. Local exclusivity remains required.
The fifteen-minute policy exceeds the observed interval between the failed
cancellation and a working map after the 2026-09-28 installation restart.
That observation does not establish a firmware timeout or prove that waiting
alone terminates a peer transfer. See the [recovery evidence and limits](../docs/map-recovery.md).

Upgrade: install the matching app with a backup of its options and private
state. The integration needs no update. Rollback: restore the 0.13.2 app
backup. This restores the permanent block after an unconfirmed cancellation.

## 0.13.2 - 2026-09-28

### Wait ten seconds for each LAN step by default

- The default of `local_timeout_ms` rises from 5000 to 10000. Its range of
  1000 to 60000 is unchanged. The library applies it to each step of a LAN
  session: connecting with the session-key exchange is one step, and a query
  is another. Library 0.25.2 stays pinned and the bridge code is otherwise
  unchanged.
- The owned E15 drops off Wi-Fi for 5 to 7 seconds at a time, docked and while
  mowing, even at 77 % signal, at rates from none for hours to several per
  10 minutes. TCP resends the connection request after about 1, 3 and 7
  seconds, so with 5 seconds a state query that started in such an outage
  ended with `request_timeout`, and the integration marked the mower entities
  unavailable for one poll. Over 13 hours in the night to 2026-09-28 there were
  30 such timeouts, and every one that was checked fell inside an outage. With
  10 seconds the attempt at about 7 seconds reaches the mower once it is back
  and leaves about 3 seconds for the session-key exchange.
- Trade-off: a mower that is really unreachable now fails a step after 10
  seconds instead of 5. A state query that connects and then gets no answer
  can take up to 20 seconds at the bridge. The integration's HTTP timeout of
  15 seconds still bounds each state request, so such a poll still ends within
  15 seconds with the entities unavailable. Commands and settings writes open
  their LAN session with the same deadline. A command's LAN part takes up to
  two `local_timeout_ms` steps, to connect and then for the command, plus
  `control_read_back_ms`. The integration waits 75 seconds for a command, so
  `2 × local_timeout_ms + control_read_back_ms` must stay below 75000 ms,
  which with the default 10000 ms means a read-back below 55000 ms. This
  does not count a session renewal or discovery that the bridge may run before
  the LAN session. Each is bounded by 30 seconds and was already outside the
  budget before this change. Past the timeout the integration keeps the
  command uncertain. The bridge may still write the command and finish its
  read-back, but that outcome is not reported. Nothing is repeated.

Evidence: software-verified. The bridge suite passes with the new default and
pins the 10000 ms deadline of the state, command and setting sessions. On the
owner's installation the app option `local_timeout_ms` was set to 10000 on
bridge 0.13.1 at 07:56 UTC on 2026-09-28. In the first 70 minutes 4 outages
caused no timeout, where before about half of the outages did. The final
measurement follows separately in #8.

Upgrade: install the matching app with a backup of its options and private
state. An installation that sets `local_timeout_ms` keeps its value. Without
the option the bridge now waits up to 10000 ms per step. No new option,
identity or persisted-session migration. The integration needs no update.
Rollback: restore the 0.13.1 app backup, or set `local_timeout_ms: 5000`.

## 0.13.1 - 2026-09-27

### Renew the cloud session before map provisioning is refused

- Pins library 0.25.2. With cloud map provisioning the library now reports the
  cloud session as lapsed once at most 65 seconds plus one request timeout and
  a five-second margin remain, 85 seconds with the default `cloud_timeout_ms`.
  The bridge's existing renewal then runs before the next provisioning, and the
  following discovery restores the device binding. Before, a session with at
  most 65 seconds left still counted as connected, so every provisioning in
  that window failed with `mower_map_invalid_provisioning` until the session
  expired and the next idle demand arrived.
- The bridge code is unchanged. Every route that calls the library already
  renews a lapsed session first. A renewal now starts while the old session is
  still valid. A cloud state read, provisioning or LAN handshake still running
  on it fails once with `request_aborted`, and a work parameter write refuses
  with `mower_setting_evidence_missing`, both before any write and without
  retry. A failed map demand is followed by the next one after the retry
  interval. After signaling, a running map demand uses only its carrier and
  the relay credentials of its RTC read, so a renewal is not expected to end
  it. That has not been observed yet. Without cloud map provisioning the
  session window is unchanged.
- Evidence: software-verified. The library's synthetic regressions pin the
  boundary, restore, fresh login and lease behavior, and the bridge suite
  passes on the published archive. A natural renewal on the owned E15
  installation has not been observed yet. That remains part of #8.

Upgrade: install the matching app with a backup of its options and private
state. No new option, identity or persisted-session migration. The integration
needs no update. Rollback: restore the 0.13.0 app backup, which reintroduces
the near-expiry provisioning refusal.

## 0.13.0 - 2026-09-26

### Cloud activity and confirmed map cancellation

- Pins library 0.25.1. State requests obtain typed cloud mission activity and
  work parameters in one library request, alongside independent LAN telemetry.
  Activity refreshes at most once per 30 seconds and expires after 90 seconds
  without a new receipt. `cloud_status` exposes source, receipt time, age and
  errors. Cloud failures preserve LAN telemetry. Work parameter caching and
  confirmed-write precedence remain intact.
- A completed map is retained after an acquisition fails, but no longer hides
  an unconfirmed cancellation or other acquisition failure. Unconfirmed
  cancellation or cleanup blocks further demands until the bridge restarts.
  A bounded cancellation failure category is available for diagnostics.
- Evidence: synthetic cloud, cache, write-boundary and map-route regressions.
  The library's cancellation change drains late file traffic while waiting for
  its correlated reply. Its carrier heartbeat keeps longer demands connected
  through cancellation. Real moving-map acceptance remains open in #8.

Upgrade: install the matching app with a backup of its options and private
state. No new option or identity migration. Integration 0.16.0 consumes the
new status. Rollback: restore the 0.12.1 app backup and integration 0.15.4.
No mower release, tag or container image is published.

## 0.12.1 - 2026-09-25

### Home Assistant cloud-map option

- The app bootstrap now passes `map_provisioning_mode` to the bridge. In 0.12.0
  the Supervisor accepted `cloud`, but the bootstrap omitted that option and
  the running bridge kept its map route disabled.
- Evidence: the first owned-E15 trial stopped before acquisition because the
  route stayed disabled. Original options and the Android source were restored.
  Container CI now starts the real app with synthetic cloud-map options and no
  network, checks that the map route is enabled and that command and settings
  writes remain disabled. The default file-mode smoke test remains.

Upgrade: install the matching app with a backup and retain the existing options.
Rollback: restore the 0.12.0 app backup. Cloud maps then remain unavailable in
the app. Library 0.24.0 and the integration are unchanged. Fresh native hardware
acceptance remains open in #8.

## 0.12.0 - 2026-09-25

### Fresh map provisioning

- Pins library 0.24.0. `map_provisioning_mode: cloud` explicitly enables fresh
  map provisioning from the mower account before every acquisition. The
  existing session renewal handles expired authentication before that read.
- The default file route retains its behavior. File and cloud configuration
  cannot be combined. A provisioning failure retains the last good map and
  marks it stale. Shutdown aborts a pending RTC request before any map
  connection opens. Account credentials and private map inputs remain outside
  public state, diagnostics and logs.
- Evidence: software checks cover renewal, fresh inputs, concurrent requests, failure
  retention, shutdown and file compatibility. Fresh E15 map transfer and the
  source-switch rehearsal remain acceptance work in #8.

Upgrade: back up options and the private data directory, install the matching
app, then explicitly select cloud provisioning for the intended map owner.
The session file gains private MQTT credentials without changing mower ids.
Keep the external Android source recoverable. Rollback: restore the 0.11.0 app
backup, including its options and data, and the previous map-source option.
The integration's map-source contract is unchanged. No mower release is published.

## 0.11.0 - 2026-09-25

### Work parameters

- Pins library 0.23.0, which reads the DP 155 work parameters from the cloud
  record and writes the mow and blade speeds as one partial message each.
- The state route serves `work_parameters`: `mow_speed` and `blade_speed` with
  their value, `writable` flag and the values the library writes, and the
  device's `edge_distance`, `mow_spacing` and `direction`. They come from a
  cloud reading taken next to a state query at most every five minutes, or
  from the report that confirmed a write through the bridge. A state answer
  waits at most three seconds for a running reading. A failed reading keeps
  the last values and names its code. Raw values are never served.
- With `settings_mode: write` the settings route also writes `mow_speed`
  (`low`, `medium`, `adaptive_high`) and `blade_speed` (`low`, `medium`,
  `high`). `edge_distance`, `mow_spacing` and `direction` answer
  `409 mower_setting_read_only`. The outcome carries the previous value from
  the library's cloud reading and is never retried.
- Upgrade: update the app with a backup. No option change. Rollback: return
  to 0.10.1.
- Evidence: on 2026-09-25 the state route served the owned E15's work
  parameters from the library's cloud reading, and the settings route changed
  and restored `mow_speed` and `blade_speed` through Home Assistant, each
  write `confirmed` from a fresh report that kept the other fields
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5833748272)).

## 0.10.1 - 2026-09-25

### Library 0.22.0, the mission status

- Pins library 0.22.0, which reads DP 107 as the mower's mission status, as
  the official app does. Every mowing mission, the Box, zone and scheduled
  tasks included, reports `mowing` or `paused`. The recharge mission reports
  `returning`, and a message without a mission reports `idle`.
- Command reflection follows the same reading, so a Box pause or resume is
  confirmed.
- The bridge code is unchanged. The route tests follow the pinned registry.
- Upgrade: update the app with a backup. No option changes. Rollback: return
  to 0.10.0.
- Evidence: deployed on 2026-09-25. In bridge mode a Box task's pause and
  resume were confirmed in 0.56 and 0.58 seconds, and its dock reported
  `returning` and then the map save at the arrival
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5830638474)).
  The settings window ran on it with `settings_mode: write`
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5830926513)).

## 0.10.0 - 2026-09-25

### Settings

- Pins library 0.20.0.
- The state route serves `settings` from the same query: `mow_height`,
  `volume`, `smart_no_go_zones`, `sparse_lawn_optimization`,
  `rain_auto_return`, `child_lock` and `bird_view_capture`. Each is `reported`
  with its value and `writable` flag, or `missing`, or `invalid`.
- New option `settings_mode`, `read_only` by default and independent of
  `operating_mode`. With `write`, `POST /v1/mowers/{id}/settings/{key}?value=…`
  writes the mow height, the volume, smart no-go zones or sparse lawn
  optimization. Rain and child protection and the bird-view capture answer
  `409 mower_setting_read_only`.
- One write runs per mower, shared with commands. The outcome is `confirmed`,
  `failed` or `uncertain` with the previous value, and it is never retried.
- `routes.settings` in the bridge state reports the opt-in. The app passes
  `settings_mode`.
- Upgrade: update the app with a backup. Without `settings_mode` the settings
  stay read only. Rollback: return to 0.9.0.
- Evidence: deployed on 2026-09-25 with the settings read only. The supervised
  write ran on 0.10.1.

## 0.9.0 - 2026-09-24

### Command progress

- Pins library 0.19.0 and passes its `onProgress` callback to every command.
- `GET /v1/mowers/{id}/state` gains `command`. While a command runs it holds
  the class, the acknowledgement time and the latest confirmed activity.
  Otherwise it is `null`.
- Progress never ends, repeats or changes a command, and the typed `status`
  stays what the query reported.
- Upgrade: update the app with a backup. Rollback: return to 0.8.0.
- Evidence: in the third control window of 2026-09-24 the library received
  `returning` 2.6 seconds after a dock, and Home Assistant showed it from the
  next poll
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5815137640)).

## 0.8.0 - 2026-09-24

### Cloud session renewal

- The library reuses a cloud session for at most one hour. A route that needs
  the cloud now renews a lapsed session through one bounded attempt that
  concurrent routes join, at most once a minute after a failure.
- A refused sign-in is never repeated. A renewal happens only before a
  command's write, and commands are never retried or replayed.
- A new session runs discovery again before its LAN session. `auth.state`
  follows the library, and each renewal logs one line.
- Upgrade: update the app with a backup. Rollback: return to 0.7.1, which
  answers `authentication_required` about an hour after its sign-in until a
  restart.
- Evidence: on 2026-09-24 the next poll renewed a lapsed session, and the
  mower entity stayed available
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5811629836)).

## 0.7.1 - 2026-09-23

### The startup log names the stop route

- The `control` startup log names every routed command class, `stop`
  included.
- Upgrade: none. Rollback: return to 0.7.0.
- Evidence: the first app installed on the owner's Home Assistant on
  2026-09-24, in `observe_only`
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5809904636)).
  The first control window ran on it
  ([receipt](https://github.com/keesmod/eufy-robomow-ha/issues/8#issuecomment-5810889297)).

## 0.7.0 - 2026-09-23

### Read-only map route

- Pins library 0.18.0.
- With an operator-supplied map provisioning file, `GET /v1/mowers/{id}/map`
  serves the map bundle the integration validates. A bundle is published only
  after the library's decoder accepted the snapshot. It comes with an `ETag`
  and an explicit age, and the last good bundle is served after a failed
  acquisition. `routes.maps` reports the route.
- Acquisition is request driven, one demand at a time. The provisioning file
  is read for every demand and never logged, served or stored.
- The app gains `map_provisioning_file` and `map_mower_id` and maps its own
  configuration folder read-only at `/config`.
- Upgrade: no new required option. Rollback: switch the integration's map
  source to `external` first, then return to 0.6.0.
- Evidence: software-verified. The app's configuration folder mapping ran on a
  Supervisor on 2026-09-24. No live map has been acquired through the bridge.

## 0.6.0 - 2026-09-20

### Stop route

- Pins library 0.17.0.
- `POST /v1/mowers/{id}/commands/stop` sits behind the same `control` opt-in.
  On the owned E15 a stop ends the task and the mower returns to the dock by
  itself. The command document gains `payload`, the map-saving payload that
  reflects a stop at the dock arrival.
- `return` keeps answering `409 command_unsupported`, because the firmware
  ignores DP 3 from paused and from the stopped task.
- Upgrade: none. Rollback: return to 0.5.0.
- Evidence: the library's
  [stop and return receipt](https://github.com/keesmod/eufy-mega-client/blob/19d47a7144e505702e1ef98dfc7d84dfeb956cd6/docs/research/E15_STOP_RETURN_WINDOW_2026-09-20.md)
  of 2026-09-20. Stops through the bridge were confirmed in the control
  windows of 2026-09-24.

## 0.5.0 - 2026-09-19

### Opt-in command routes

- Pins library 0.16.0.
- `operating_mode` accepts `control`, which requires `control_stop_route`, the
  operator's own stop route, never logged or served. `control_max_state_age_ms`
  and `control_read_back_ms` are bounded options.
- `POST /v1/mowers/{id}/commands/{start|pause|resume}`. In `observe_only` every
  command route answers `403 control_disabled`. In `control` the bridge checks
  the class, the id, exclusive ownership, discovery, the host and the state's
  age before it opens one bounded LAN session for one command.
- The outcome is `confirmed`, `failed` or `uncertain`. Nothing is retried,
  replayed or reconnected.
- The state document reports `routes.control` and a `control` block.
- Upgrade: `observe_only` stays the default. Rollback: return to 0.4.0.
- Evidence: software-verified at release. The bridge first ran in `control`
  mode against the mower on 2026-09-24.

## 0.4.0 - 2026-09-19

### Confirmed E15 activity

- Pins library 0.15.0. The state route's `status` reports `mowing`, `paused` or
  `returning` with the query's observation time, `missing` without DP 107 and
  `invalid` for the withheld payloads.
- Upgrade: none. Rollback: return to 0.3.0.
- Evidence: the library's
  [robot status receipt](https://github.com/keesmod/eufy-mega-client/blob/ee1ac36bead945445aee63fe049b295e81b9eafc/docs/research/E15_ROBOT_STATUS_REPRODUCTION_2026-09-19.md).
  A query reply of the owned E15 carries no DP 107, so a poll reports
  `missing`.

## 0.3.0 - 2026-09-19

### Container image and app candidate

- A two-stage `bridge/Dockerfile` from the Node 24 slim image pinned by its
  digest. It runs `npm ci --ignore-scripts` from the committed lockfile, keeps
  only production dependencies, runs as the unprivileged `node` user, and has
  the `/data` volume, port 8090 and a `HEALTHCHECK` on the authenticated state
  route.
- `ha_app/`, the local Home Assistant app candidate on the same base image.
  `bootstrap.mjs` maps the Supervisor options, creates `/data/eufy-mower` with
  owner-only permissions and drops root. The app starts with `boot: manual`.
- `scripts/prepare_ha_app.py` stages the bridge sources into the app and fails
  on a version or base image mismatch. CI builds both images and runs the
  container smoke test on each.
- Upgrade: none. Rollback: earlier versions ran from source only.
- Evidence: software-verified. The app was first installed on a Supervisor on
  2026-09-24, as 0.7.1.

## 0.2.0 - 2026-09-19

### Discovery and state routes

- `GET /v1/mowers`, contract 1, lists the discovered E15 mowers with the
  library's opaque ids, served from a cache.
- `GET /v1/mowers/{id}/state`, contract 1, runs one bounded read-only LAN
  session with one typed query. It serves `status`, `battery`, `progress` and
  `network` with their states, plus `observed_at`, `age_ms`, `stale` and
  `error`. Raw data points, keys and hosts are never served.
- Hosts come from `EUFY_MOWER_HOST` or `EUFY_MOWER_HOSTS`.
- Upgrade: set `EUFY_MOWER_HOST`, or `EUFY_MOWER_HOSTS` for more than one
  mower, before the state route can reach a mower. Rollback: return to 0.1.0.
- Evidence: software-verified.

## 0.1.0 - 2026-09-19

### Lifecycle foundation

- Pins library 0.13.0 as the exact release tarball with its sha512 integrity.
  One library client runs with only the mower module.
- A validated configuration, a private data directory with the session file
  and the bridge identity, and a bearer-protected private HTTP server with
  `GET /v1/state`. It makes one explicit authentication attempt without retry
  and shuts down within a bound on `SIGTERM`.
- `operating_mode` accepts only `observe_only`.
- Upgrade: none, this is the first version. Rollback: none.
- Evidence: software-verified.
