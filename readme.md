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

Limits and handling: a `mongoexport --jsonArray` file is read in one piece and is limited to 256 MB (export JSON lines instead, which stream with no limit). An uploaded file is kept in a private folder, and a SQLite copy found inside a zip is written to a private temporary file; both are removed when the import ends, whether it worked or not. Files taken from the server's backup folder are only read, never deleted. Backups are treated as trusted input from an administrator: a zip or gzip file is not checked for decompression size, so only import files you got from your own server.

## Permissions

**Nobody can use Connection Stats until an administrator grants a permission. The default for every permission is denied.** Grant them in MeshCentral's permissions dialog for this plugin, at global level, per device group or per device. The most specific level wins: device, then device group, then global, then the default. A value of "inherited" falls through to the next level.

| Permission | What it allows |
| --- | --- |
| View | The dashboard, the device tab and exports. |
| Manage | Settings, imports from events and backups, uploads and the retention sweep. Also requires a MeshCentral administrator account; the permission alone is not enough. |

There is no separate "run" permission. Everything that starts or changes something (an import, an upload, the retention sweep) needs Manage, which is stricter than View. Manage does not include View: someone with only Manage cannot read the statistics.

What a user sees once allowed is still limited by their MeshCentral rights: site administrators see every device and every admin; everyone else sees the device groups and devices they hold rights on, and only their own sessions unless they have the "manage users" right.

**After updating (2.0.0):** restart MeshCentral and hard-refresh every browser (Ctrl+F5); a cached tab or settings page from an older version has no permission checks, and an old settings page cannot send the request token that 1.1.1 requires. Then grant View (and Manage for those who administer the plugin). If MeshCentral's permissions dialog was saved before this version, check that View shows a default of denied there: a default saved in MeshCentral's database is used instead of the one the plugin registers.

**How it is enforced**

- The server checks the permission on every request that returns data (dashboard queries, session lists, exports, the device tab page, its files), and on every settings, import and upload action. Any error, missing permission API or unexpected answer means denied. If MeshCentral has no permission API at all, only full administrators are allowed.
- The permission is checked for the same scope the data is read for. A request names its scope once (all devices, a device group or a device) and both the check and the data filter use that one value; a device-level grant never unlocks the all-devices view, and a malformed scope counts as all devices, the strictest case. The device group of a device is taken from the server's own record, never from the browser.
- Changes made from the settings page (settings, imports, uploads, the retention sweep) also need a request token that the settings page receives only after the Manage check. It is tied to the user, held in a header that a page on another site cannot set, and changes when MeshCentral restarts.
- Uploaded backups are written to a private folder (readable by the MeshCentral account only) and removed after the import. CSV exports prefix text that starts with `=`, `+`, `-` or `@` with a single quote so a device or user name cannot run as a formula in a spreadsheet; JSON exports are unchanged.
- The pages and files are served with `X-Content-Type-Options: nosniff`, and the page may only be framed by MeshCentral itself.
- The device tab asks the server what it may do before it draws or starts anything. Without the View permission on that device the tab is not added at all, and the device's Plugins button is hidden too unless another plugin has a tab there. The tab re-checks about every 5 seconds while open. A grant or a revoke takes effect without a page reload: a revoked user's tab and live page are removed.
- Every decision is written to the server log, once per user, permission and device per minute (grants every five minutes), with the user's siteadmin value. The permission API found is logged once at startup, for example `CONNSTATS: plugin permissions registered; getAccessPermissions on the plugin handler: ...`.

**What cannot be enforced**

- A device-level "denied" is applied to that device's own tab and requests. Sessions of that device still count in a device group or all-devices total for someone allowed at that level, because totals are authorised at the level asked, not session by session.
- Input heartbeats (active time) are not gated, on purpose. They are sent by the person who is remoted in, who normally holds no permission here; they only add to that user's own open session and return nothing. Gating them would switch off active time for the people it measures. A user can therefore overstate their own active time by sending heartbeats by hand: active time is a measurement taken in the browser, not a tamper-proof record.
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

## Upgrading from a version with Kimai (before 2.0.0)

2.0.0 removes the Kimai integration: the Kimai settings page, "Send to Kimai", the device toolbar controls, the sync scheduler and the Kimai files. Nothing is sent to Kimai any more and the plugin no longer reads or writes Kimai data. What the old version stored is left alone:

- The encrypted personal API tokens, the sync ledger and the operation records stay in the plugin's settings store.
- The encryption key stays in `meshcentral-data/plugin-connectionstats-kimai.key` (or in MeshCentral's configured config-file directory).
- Entries already sent to Kimai stay in Kimai.

If you will not use the integration again, revoke the personal API tokens in Kimai, then delete the key file; without the key the stored tokens cannot be read. Keep a backup of the key and the database first if you might need the ledger later.

## License

Apache-2.0