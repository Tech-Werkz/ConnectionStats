# MeshCentral Connection Stats

How long you were remoted into each device, split by Desktop, Terminal, Files and the other connection types, per device or device group, at any zoom from an hour to a year. Everything on screen can be exported.

![Dashboard](https://raw.githubusercontent.com/v3DJG6GL/MeshCentral-ConnectionStats/master/docs/dashboard.png)

## What you get

| Where | What |
| --- | --- |
| My Server > Plugins > Connection Stats | The full dashboard: scope (all devices, a group, a device), connection type chips, admin filter, period presets from today to everything ever recorded and a custom range, granularity by hour, day, week or month, comparison with the previous period, totals, the time chart, share by type, top devices or groups, a weekday-by-hour punchcard coloured by type that filters the list, a calendar heatmap for long ranges, a per-device timeline for a single day, and a paged session list. |
| Device page > Plugins > Connection Stats | The same dashboard scoped to that device. |
| Export menu | Sessions as CSV or JSON, totals per bucket as CSV, the chart as PNG, print or save as PDF, copy a link to the current view. |
| Settings (administrators with the Manage permission) | Retention, minimum session length, which types to record, active-time measurement, import of past sessions from MeshCentral's event log, import from MeshCentral backups. |

![Twelve months for a group](https://raw.githubusercontent.com/v3DJG6GL/MeshCentral-ConnectionStats/master/docs/year.png)

### Two measures

**Connected time** is how long the session was open. **Active time** is how long you were giving input in the Desktop, Terminal or Files view, measured in the browser and reported as "still active" heartbeats, never the input itself. Both are shown; nothing is trimmed from the stored session. A Desktop, Terminal or Files session from another client, such as MeshCentral Router or MeshCentral Assistant, cannot be observed and shows "no data"; the other types show a dash because no input is measured for them. The totals row tells you how much of the connected time had input data. Heartbeats are sent from the signed-in user's own browser while MeshCentral is open, so any user's sessions are measured; guest sessions opened through a share link cannot be, and show "no data". Sessions recorded before 1.0.2 that show "no data" stay that way.

The dashboard is live: new and ended sessions appear within about ten seconds while the page is open, and ongoing sessions keep counting.

### Session types

Desktop, Terminal, Files, Web RDP/SSH/SFTP, Messenger, Intel AMT KVM, Router tunnel (MeshCentral Router and other port tunnels, which carry no protocol so RDP, SSH, VNC or any forwarded port all land here), Plugin (data tunnels plugins open to the agent, for example the Event Log plugin's live view), Registry (MeshCentral's remote registry editor), and everything else as "Other". For "Other" the share-by-type legend and the session list name the relay protocol, so you can tell an RDP relay from a tunnel a third-party plugin opened. Device-share guests are recorded separately with the guest name, are off by default in the dashboard, and never count into admin totals.

![Night mode, one day](https://raw.githubusercontent.com/v3DJG6GL/MeshCentral-ConnectionStats/master/docs/night-day.png)

## Install

1. Enable plugins in your MeshCentral `config.json`:
   ```json
   "settings": { "plugins": { "enabled": true } }
   ```
   and restart MeshCentral.
2. In the web UI go to My Server > Plugins, click "Download plugin" and paste
   `https://raw.githubusercontent.com/v3DJG6GL/MeshCentral-ConnectionStats/master/config.json`
3. Enable the plugin. It starts recording immediately and imports what MeshCentral still has in its event log (20 days by default).

Manual install: clone this repository into `meshcentral-data/plugins/connectionstats` and add `connectionstats` to `settings.plugins.list`, or install it through the Plugins page as above.

## Storage

Sessions are kept in the plugin's own store because MeshCentral can expire its events. The store follows MeshCentral's database: with PostgreSQL, MariaDB, MySQL or SQLite the sessions live in a `plugin_connectionstats_sessions` table inside MeshCentral's database; with MongoDB in a `plugin_connectionstats_sessions` collection; otherwise in `meshcentral-data/plugin-connectionstats-sessions.db`. Every backend is exercised by the test suite against a real server. Retention defaults to **0 (disabled)**, keeping all sessions. A positive number enables cleanup of closed sessions older than that many days; open sessions are never removed. Existing installations keep their saved setting: set "Keep sessions for" to 0 and save to disable cleanup.

## Getting sessions back from before the plugin was installed

MeshCentral defaults to 20-day event retention (`settings.dbExpire.events`, in seconds), but older records may still be present depending on configuration and expiration behavior. To import directly from the **live database**, open settings, leave **days back = 0 (all history)** under "Import past sessions from MeshCentral's event log", and click **Import now**. This uses MeshCentral's `GetAllEvents` database method, filters relay events and pairs them into sessions. It has no 400-day cutoff or early stop after empty weeks. A positive day count scans that entire period in weekly windows. Existing sessions are skipped.

If records have already been deleted from the live database, use "Import from a backup" instead. It lists files in the server's backup folder and accepts uploads. The plugin reads events from the backup and adds missing sessions; re-importing also repairs missing device/group names when the backup contains them.

| MeshCentral database | What the plugin reads from the backup |
| --- | --- |
| NeDB | `meshcentral-data/meshcentral-events.db` |
| MongoDB | the `mongodump` archive at the root of the zip (`*mongodump-*.archive`, with or without the database name in front, plain or gzip); also a `mongoexport` JSON file |
| MariaDB, MySQL | the `mysqldump` or `mariadb-dump` file |
| PostgreSQL | the `pg_dump` file |
| SQLite | the database copy (`*-sqlitedump-*.db3`) |

Files are recognised by their content, so the same files work outside a zip. A password-protected backup cannot be read directly: unzip it with the password and upload the file from inside it. Sessions from a backup carry the source `backup` in exports.

## Permissions

**Nobody can use Connection Stats until an administrator grants a permission. The default for every permission is denied.** Grant them in MeshCentral's permissions dialog for this plugin, at global level, per device group or per device. The most specific level wins: device, then device group, then global, then the default. A value of "inherited" falls through to the next level.

| Permission | What it allows |
| --- | --- |
| View | The dashboard, the device tab and exports. |
| Manage | Settings, imports from events and backups, and the Kimai integration. Also requires a MeshCentral administrator account; the permission alone is not enough. |

What a user sees once allowed is still limited by their MeshCentral rights: site administrators see every device and every admin; everyone else sees the device groups and devices they hold rights on, and only their own sessions unless they have the "manage users" right.

**After updating:** restart MeshCentral and hard-refresh every browser (Ctrl+F5); a cached tab from an older version has no permission checks. Then grant View (and Manage for those who administer the plugin). If MeshCentral's permissions dialog was saved before this version, check that View shows a default of denied there: a default saved in MeshCentral's database is used instead of the one the plugin registers.

**How it is enforced**

- The server checks the permission on every request that returns data (dashboard queries, session lists, exports, the device tab page, its files), and on every settings, import and Kimai action. Any error, missing permission API or unexpected answer means denied. If MeshCentral has no permission API at all, only full administrators are allowed.
- The device tab asks the server what it may do before it draws or starts anything, shows a short notice when denied, and re-checks about every 5 seconds while open. A grant or a revoke takes effect without a page reload, and a revoked user's live page is closed.
- Every decision is written to the server log, once per user, permission and device per minute (grants every five minutes), with the user's siteadmin value. The permission API found is logged once at startup, for example `CONNSTATS: plugin permissions registered; getAccessPermissions on the plugin handler: ...`.

**What cannot be enforced**

- A device-level "denied" is applied to that device's own tab and requests. Sessions of that device still count in a device group or all-devices total for someone allowed at that level, because totals are authorised at the level asked, not session by session.
- Input heartbeats (active time) are not gated. They only add to the sender's own open session and return nothing.
- The Kimai device controls load only for site administrators and their requests are refused by the server without the permissions above, but controls already loaded in an open page keep showing until the page is reloaded.
- Full administrators: whether MeshCentral treats them as always allowed is not assumed. The log line for each decision shows the user's siteadmin value and what the permission check returned.
- MeshCentral issue #8307: on MeshCentral 1.3.1 with MySQL, `parent.db.getPluginPermissions is not a function` can stop saved permissions from loading. It appears in the console or `meshcentral-data/mesherrors.txt` and is a MeshCentral bug that a plugin cannot fix.

## Supported web UIs

Tested with the classic web UI. The Bootstrap UI uses the same plugin hooks and element ids, so it should work the same; please report differences. Night mode is followed live.

## Notes

- A session whose start or end the plugin did not see (server restart, plugin installed mid-session) is kept with the length MeshCentral reported and marked with an asterisk in the list.
- Dates follow the "Dates & Time" locale from My Account > Localization Settings, like the rest of MeshCentral; times are shown in your browser's time zone. A session that crosses midnight gives each day its share, and daylight-saving days are 23 or 25 hours long as they should be.
- Exports use ISO 8601 timestamps with offset and integer seconds. The first line of a CSV records the filters, the time zone, the user and the plugin version.
- Desktop multiplexing (several admins on one desktop) is counted per viewer.

![Device tab](https://raw.githubusercontent.com/v3DJG6GL/MeshCentral-ConnectionStats/master/docs/device-tab.png)

## Development

```
npm install
npm test
```
runs the unit tests with Node's built-in test runner, including the store contract on NeDB and SQLite (Node's built-in `node:sqlite` and the `sqlite3` driver MeshCentral uses).

```
npm run test:live
```
additionally runs the store contract, the retention sweep and an end-to-end relay session against real PostgreSQL, MariaDB, MySQL and MongoDB servers started with Docker Compose (`test/docker-compose.yml`, shifted ports, removed again afterwards). The same tests run on GitHub Actions for every push, see `.github/workflows/test.yml`; each backend is skipped when its `CS_TEST_*` connection URL is not set.

## License

Apache-2.0

## Kimai integration (0.4.0)

Open **Kimai** from the dashboard. A site administrator first configures one HTTPS
Kimai base URL. Each user then supplies a personal Bearer API token using **Test
and save token**. One Kimai account can be linked to one MeshCentral user. The
connection checks the current user, timezone, version, timesheet configuration,
and API read access. Tested with Kimai 2.66.0. Default and duration tracking modes
are supported; incompatible modes and ambiguous daylight-saving timestamps are
reported rather than silently converted. API create/update permissions are also
required; permission and lockdown failures appear in the sync history.

Configure ordered rules matching group, device and connection type. Select a
customer, project, activity, connected/active time, billable status, description,
and tags. The first matching rule wins; unmatched and guest sessions are excluded.
Unmatched sessions do not create automatic Kimai reviews; explicitly started manual
timers remain reviewable without a rule. Disabling connected-time live timers does
not disable after-disconnect processing for matching active-time rules.
Description placeholders: `{device}`, `{group}`, `{types}`, `{admin}`, `{date}`,
`{sessions}`. The `meshcentral` tag and a stable description marker identify entries.
Do not remove markers while an entry is managed by the integration. Missing tags
are created explicitly as visible tags. Give the API user tag-creation permission,
or pre-create the visible `meshcentral` tag and any configured tags in Kimai.

Use **Export → Send to Kimai** to preview the current range and filters. Only your
own currently permitted sessions are included. Sessions intersecting the range
are included in full and split at midnight in your Kimai timezone. Preview is
limited to 2,000 entries / 20,000 source sessions; use smaller ranges for a large
historical import. Adjust times, destinations and descriptions, exclude rows, and
review flagged entries before sending. Seconds are preserved; differences in the
duration returned by Kimai (including configured rounding) are shown in history.

Connected-time rules merge overlapping/adjacent intervals for the same destination
and billing choice, without counting overlap twice or filling disconnected gaps.
Active-time entries are sent after disconnect. From 0.5.0 onward, observed activity
windows are persisted and unioned across connections for the same destination.
Idle gaps are excluded and entries keep their actual activity-window timestamps.
These windows still use the configured idle timeout; they are not a measure of
continuous typing. Older totals-only records use start plus measured duration and
still require review when overlapping. Missing data never falls back to connected time.

**Both automation options start disabled.** For users who open the new device
controls, live automation starts a local shared recording for matching connected-time
sessions. It closes after the last contributing connection disconnects. Completed
recordings are reviewed or synchronized according to the personal review preference.
The default preference is **Always review**. For new complete active-time recordings,
**Only when attention is needed** or **Never automatically** allows automatic sync
after all overlapping same-task connections close, independently of the connected-time
live-timer switch and nightly schedule. Always retains manual review. Conflicts,
missing measurements, restart uncertainty and edited drafts prevent automatic sending.

### Device controls and review

A compact Kimai control appears in the device's Desktop, Terminal and Files toolbars.
Use it to open the side editor and start tracking an owned connection even without a
mapping rule or live automation. Choose customer, project, activity, description,
tags and billing. Project/activity creation is available when your Kimai permissions
allow it. Manual starts count from now by default; including earlier connection time
requires overlap checks. Destination changes switch from now by default.

Stopping tracking leaves remote access connected. Stop one contributor or all
contributors, keep the recorded time, and resume later without filling the gap.
Discarding time excludes it from subsequent exports; it does not delete the underlying
ConnectionStats session. Removing an already-sent entry requires confirmation and
is allowed only for an unchanged, unlocked entry owned by the integration.

The side editor and disconnect review edit the same recording. Review is offered
after your last connection ends, with personal **always / only issues / never**
prompt preferences and drawer/modal presentation, configured in Kimai settings.
Each mapping rule can override the prompt or inherit the personal default. For a
shared recording, the strictest contributing prompt wins (always, issues, never).
These preferences do not enable
live or nightly automation. Unresolved items remain in **Kimai → Review inbox**.
The inbox supports **Approve**, **Discard**, and opening the editor; flagged entries
require review in the editor. Approving, discarding or choosing **Review later**
returns to the inbox. Confirmations appear inline instead of browser dialogs.

Personal settings and mapping rules also offer a **minimum session length in
seconds** (default 0, disabled). The threshold uses the full connected session
length, including for active-time rules; equality is included. Rules can override
or inherit the personal minimum. Short automatic recordings are durably excluded
from Kimai without deleting statistics. Manual starts and existing remote entries
are exempt. Open recordings snapshot their contributing rules; changing settings
does not resurrect excluded time or retroactively rewrite existing reviews.

Kimai can round an entry's end upward, overlapping a later session even when the
original sessions were separate. Conflicts now show the existing entry ID and
actual interval. **Start after existing entry** edits the draft start for explicit
review, reducing the time to send. It never modifies the existing Kimai entry.
Check Kimai's [time rounding settings](https://www.kimai.org/documentation/configurations.html#time-rounding)
if rounding repeatedly recreates overlaps. Genuine overlap remains blocked to
prevent duplicate billing; adjust the reviewed interval or correct it in Kimai.

Drafts survive closing the editor. Concurrent changes require an explicit refresh
before editing the newer revision; remote edits require keeping Kimai's version or
explicitly reviewing a replacement.

**Remote-timer compatibility fallback:** new device recordings count locally and
send completed entries. They deliberately do not start a running Kimai timer:
Kimai's default tracking mode can stop another timer when a competing client starts
one, and a preflight check cannot make that operation atomic. Existing timers owned
by earlier integration versions are reconciled and stopped on closure; unrelated
timers are never stopped. Profiles that have not opened the new controls retain the
legacy live workflow. Keep automation disabled until your installation is validated.

Nightly sync runs after 02:00 in your Kimai timezone. It includes the previous day,
late closures and outstanding work since enabling sync; backup/backfill history
requires manual preview. Failed requests are retried with a five-minute delay.
All modes share a durable coverage ledger, so repeat exports do not create duplicates.
Allocations and explicit stop/discard intervals also prevent an older preview from
re-exporting time reserved by the device controls.
Remote edits and deletions are flagged. **Keep Kimai version** relinquishes updates;
**Review replacement** lets you explicitly review a replacement or a retry after
checking Kimai. Locked/exported entries remain untouched. An uncertain create is
reconciled by its marker before any automatic retry; absence of a marker requires
explicit review. Changed source membership is flagged instead of creating another
entry. A reviewed send can update a single existing block that contains the original
sources. Cases spanning multiple existing blocks require reconciliation in Kimai.

### Token and state backups

Tokens are encrypted using AES-256-GCM. The random 32-byte key is stored in
`meshcentral-data/plugin-connectionstats-kimai.key` (or MeshCentral's configured
config-file directory), created with permissions `0600`. Back up this key securely
alongside the plugin database; it is never returned through the plugin API. A
missing/corrupt key fails closed: restore it or reconnect personal tokens. Never
replace the key while tokens encrypted with it are still needed.

Personal configuration, operation state and individual block records use the
plugin's existing settings store on NeDB, MongoDB, PostgreSQL, MariaDB, MySQL and
SQLite. The ledger is independent of session retention. Preserve it when restoring
backups to avoid losing remote ownership. Changing the server URL requires users
to reconnect; an existing ledger cannot be reassigned to another server/account.

### Integration tests

`npm test` runs unit/regression tests; `test/live.sh` additionally exercises all
supported database services in disposable Docker containers. For a disposable
Kimai instance, run:

```sh
CS_TEST_KIMAI_URL=https://your-test-instance \
CS_TEST_KIMAI_TOKEN=your-test-token \
node test/kimai_live.test.js
```

This test creates and deletes a test customer, project, activity and timesheets.
Use a dedicated test instance/account with those permissions. It exercises the
real HTTPS client, connection setup, preview, create/update, legacy live timers,
manual device recording, destination creation and owned-entry discard. Browser
regressions cover device controls; the classic MeshCentral toolbar integration has
been visually checked in a fixture. Bootstrap layouts and your deployed instance
still need installation-specific validation.
Automation should remain disabled on a deployment until connection testing and a
small manual preview/send have succeeded against that installation.

### Concurrent Kimai connections (0.4.9)

Mapping rules accept several connection types using checkboxes. No selected types means any type; existing single-type rules remain compatible. Group and device filters still apply, and the first matching rule wins.

For connected-time rules, overlapping or adjacent untouched automatic recordings share elapsed time when project, activity, duration basis and billing mode match—even across computers, groups and connection types. A shared running recording closes only when its last contributor disconnects. Gaps remain separate. Different destinations require review instead of parallel automatic billing.

Active-time rules finalize after disconnect. Complete interval measurements are merged across tracked connections from 0.5.0 onward; older per-session totals cannot establish unique activity across computers and still need review when overlapping. Unmatched connections are not automatically tracked for Kimai. Explicit manual starts remain available.

Each device toolbar shows tracking status for its own connection type. A Terminal connection does not inherit the Desktop rule or clock. Its quick-stop action stops only that type on that device, preserving other contributors. The editor still shows all contributors to a shared recording; changing the whole recording affects that shared entry.