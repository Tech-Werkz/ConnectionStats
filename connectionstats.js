/**
* @description MeshCentral Connection Stats plugin
* @license Apache-2.0
*
* Records how long each admin was remote-connected to each device, by connection type, and shows
* it per device, per device group and server-wide, with export. Sessions are captured from the
* server event bus (every relay start/end is dispatched there) and kept in the plugin's own store,
* because MeshCentral's own events can expire according to its retention settings.
*/

"use strict";

module.exports.connectionstats = function (parent) {
    var obj = {};
    obj.parent = parent;                 // pluginHandler
    obj.meshServer = parent.parent;      // meshcentral
    obj.db = null;                       // plugin store, see db.js
    obj.settings = null;
    obj.pairer = null;
    obj.events = require(__dirname + '/events.js');
    obj.aggregate = require(__dirname + '/aggregate.js');
    obj.activity = require(__dirname + '/activity.js');
    obj.exporter = require(__dirname + '/export.js');
    obj.backfill = require(__dirname + '/backfill.js');
    obj.backfillStatus = null;
    obj.tracker = new obj.activity.Tracker(300);
    obj.perms = new (require(__dirname + '/permissions.js').Permissions)(obj.meshServer);

    // ------------------------------------------------------------------
    //  Permissions. MeshCentral's plugin permission system (global > device group > device).
    //  EVERY default is 'denied': nobody can use the plugin until an administrator grants a
    //  permission in MeshCentral's permissions dialog. Never register 'inherited' here: MeshCentral
    //  treats an inherited default as allowed.
    //    view    the dashboard, the device tab and exports
    //    manage  settings, imports, uploads and the retention sweep (also needs a MeshCentral administrator)
    //  Everything that returns data or changes anything goes through these two checks, on the server,
    //  for every request. The one exception is the input heartbeat ('beat' / 'observe'): it is sent by
    //  the person who is remoted in, who normally holds no permission here, it can only add to that
    //  user's OWN open session, and it returns nothing. Gating it would switch off active time for the
    //  very people it measures.
    // ------------------------------------------------------------------
    obj.PERMISSIONS = {
        view: { title: 'Connection Stats: view', desc: 'View the dashboard, the device tab and exports of connection statistics.', default: 'denied' },
        manage: { title: 'Connection Stats: manage', desc: 'Change settings, import past sessions and run the retention sweep. Also requires a MeshCentral administrator account.', default: 'denied' }
    };

    obj.registerPermissions = function () {
        if (obj._permsRegistered) return true;
        var cands = [obj.parent, obj.meshServer && obj.meshServer.pluginHandler];
        for (var i = 0; i < cands.length; i++) {
            if (cands[i] != null && typeof cands[i].registerPermissions == 'function') {
                try { cands[i].registerPermissions('connectionstats', obj.PERMISSIONS); obj._permsRegistered = true; return true; }
                catch (e) { console.log('CONNSTATS: could not register plugin permissions: ' + (e.message || e)); }
            }
        }
        return false;
    };
    obj.registerPluginPermissions = function () { return obj.registerPermissions(); };   // earlier name

    obj.permissionCall = function (user, ctx) {
        if (typeof obj.getAccessPermissions == 'function') {           // attached to the plugin object
            obj._permMode = 'plugin object: getAccessPermissions(user, context)';
            return Promise.resolve(obj.getAccessPermissions(user, ctx));
        }
        var hosts = [obj.parent, obj.meshServer && obj.meshServer.pluginHandler];
        for (var i = 0; i < hosts.length; i++) {
            var host = hosts[i];
            if (host == null || typeof host.getAccessPermissions != 'function') continue;
            var src = ''; try { src = Function.prototype.toString.call(host.getAccessPermissions); } catch (e) { }
            var m = src.match(/^[^(]*\(\s*([A-Za-z_$][\w$]*)/);
            var takesName = (m != null) && /^(plugin|pluginname|plugin_name|pluginid|shortname|name|id)$/i.test(m[1]);
            obj._permMode = takesName ? 'plugin handler: getAccessPermissions(pluginName, user, context)' : 'plugin handler: getAccessPermissions(user, context)';
            return Promise.resolve(takesName ? host.getAccessPermissions('connectionstats', user, ctx) : host.getAccessPermissions(user, ctx));
        }
        return null;                                                    // no permission API in this MeshCentral
    };

    obj.describePermissionApi = function () {                           // one startup log line
        if (typeof obj.getAccessPermissions == 'function') return 'getAccessPermissions on the plugin object';
        var hosts = [obj.parent, obj.meshServer && obj.meshServer.pluginHandler];
        for (var i = 0; i < hosts.length; i++) {
            if (hosts[i] != null && typeof hosts[i].getAccessPermissions == 'function') {
                var src = ''; try { src = Function.prototype.toString.call(hosts[i].getAccessPermissions).split('\n')[0].substring(0, 120); } catch (e) { }
                return 'getAccessPermissions on the plugin handler: ' + src;
            }
        }
        return 'no getAccessPermissions found';
    };

    obj._decisionLogged = {};
    obj.logDecision = function (granted, user, key, ctx, detail) {
        try {
            var k = (granted ? 'g|' : 'd|') + (user && user._id) + '|' + key + '|' + (ctx && (ctx.nodeid || ctx.meshid)), now = Date.now();
            if (obj._decisionLogged[k] != null && (now - obj._decisionLogged[k]) < (granted ? 300000 : 60000)) return;
            if (obj._decisionLogged[k] == null && (obj._decisionCount = (obj._decisionCount || 0) + 1) > 2000) { obj._decisionLogged = {}; obj._decisionCount = 1; }   // bounded: ids come from requests
            obj._decisionLogged[k] = now;
            console.log('CONNSTATS: permission "' + key + '" ' + (granted ? 'granted to ' : 'refused for ') + (user && (user.name || user._id)) +
                ' (siteadmin=' + (user && user.siteadmin) + ') on ' + ((ctx && (ctx.nodeid || ctx.meshid)) || 'all devices') + ' - ' + detail + ' [' + (obj._permMode || 'no API') + ']');
        } catch (e) { }
    };

    // Resolves true / false. Fails closed. `quiet` skips the log line (used while probing several contexts).
    obj.canUse = function (user, key, ctx, quiet) {
        ctx = ctx || {};
        var log = function (g, d) { if (!quiet) obj.logDecision(g, user, key, ctx, d); };
        try {
            if (user == null) return Promise.resolve(false);
            var call = obj.permissionCall(user, ctx);
            if (call == null) {
                var admin = ((user.siteadmin >>> 0) === 0xFFFFFFFF);
                log(admin, 'no plugin permission API; only full administrators are allowed');
                return Promise.resolve(admin);
            }
            return call.then(function (has) {
                var allowed = false, what;
                if (typeof has == 'function') { var r = has(key); allowed = (r === true); what = 'the permission check returned ' + String(r); }
                else if (has != null && typeof has == 'object') { var r2 = has[key]; allowed = (r2 === true); what = 'the permission object has ' + key + ' = ' + String(r2); }
                else what = 'getAccessPermissions returned ' + String(has);
                log(allowed, what);
                return allowed;
            }).catch(function (e) { log(false, 'permission check threw: ' + ((e && e.message) || e)); return false; });
        } catch (e) { log(false, 'permission check threw: ' + ((e && e.message) || e)); return Promise.resolve(false); }
    };

    // MeshCentral administrator (any site right), checked on the server for every admin action.
    obj.isPluginAdminUser = function (user) { try { return (user != null && (user.siteadmin & 0xFFFFFFFF) != 0); } catch (e) { return false; } };
    obj.isPluginAdmin = function (myparent) { return obj.isPluginAdminUser(myparent && myparent.user); };

    // One normalised scope per request, used by BOTH the permission check and the data filter so the
    // two cannot disagree: 'node:<id>', 'mesh:<id>' or 'all'. Anything malformed becomes 'all', which
    // needs the permission at global level (the strictest case).
    var NODE_ID = /^node\/[^\/\s]{0,64}\/[^\/\s]{1,200}$/, MESH_ID = /^mesh\/[^\/\s]{0,64}\/[^\/\s]{1,200}$/;
    obj.isNodeId = function (v) { return typeof v == 'string' && NODE_ID.test(v); };
    obj.normScope = function (v) {
        var sc = (typeof v == 'string') ? v : '';
        if (sc.indexOf('node:') == 0 && NODE_ID.test(sc.substring(5))) return sc;
        if (sc.indexOf('mesh:') == 0 && MESH_ID.test(sc.substring(5))) return sc;
        return 'all';
    };
    // Permission context of a data request: from its scope ONLY. A separate nodeid parameter must never
    // widen or narrow it (a device-level grant would otherwise unlock scope=all).
    obj.scopeContext = function (q) {
        var sc = obj.normScope(q && q.scope);
        if (sc.indexOf('node:') == 0) return { nodeid: sc.substring(5) };
        if (sc.indexOf('mesh:') == 0) return { meshid: sc.substring(5) };
        return {};
    };
    // Permission context of the device tab page: the device in the nodeid
    // parameter, or null when that is not a device id.
    obj.nodeContext = function (q) { var n = q && q.nodeid; return obj.isNodeId(n) ? { nodeid: n } : null; };
    obj.canView = function (user, nodeid, meshid) { return obj.canUse(user, 'view', { nodeid: nodeid, meshid: meshid }); };

    // 'view' granted globally, or on any device group or directly linked device the user can see. Used
    // for the page shell and static files, which carry no data; the data endpoints check their own scope.
    obj.canViewAnywhere = function (user) {
        if (user == null) return Promise.resolve(false);
        return obj.canUse(user, 'view', {}).then(function (ok) {
            if (ok) return true;
            return obj.perms.visibleScope(user).then(function (vis) {
                var targets = [];
                (vis.meshids || []).forEach(function (m) { targets.push({ meshid: m }); });
                if (user.links) { for (var k in user.links) { if (k.indexOf('node/') == 0) targets.push({ nodeid: k }); } }
                targets = targets.slice(0, 60);
                var i = 0, next = function () {
                    if (i >= targets.length) return Promise.resolve(false);
                    return obj.canUse(user, 'view', targets[i++], true).then(function (g) { return g ? true : next(); });
                };
                return next();
            }).catch(function () { return false; }).then(function (found) {
                obj.logDecision(found, user, 'view', { nodeid: '(any device or group)' }, found ? 'granted on a device group or device' : 'not granted anywhere');
                return found;
            });
        });
    };

    // Admin actions (settings, imports, uploads, the retention sweep): a MeshCentral administrator AND the 'manage' permission.
    obj.canManageAction = function (user) {
        if (!obj.isPluginAdminUser(user)) { obj.logDecision(false, user, 'manage', {}, 'not a MeshCentral administrator'); return Promise.resolve(false); }
        return obj.canUse(user, 'manage', {});
    };
    obj.canManage = function (user) { return obj.canManageAction(user); };
    obj.manageGuard = function (user, run) {
        return obj.canManageAction(user).then(function (ok) { return ok ? run() : { error: 'Permission denied', status: 403 }; });
    };
    obj.viewGuard = function (user, q, run) {
        return obj.canUse(user, 'view', obj.scopeContext(q)).then(function (ok) { return ok ? run() : { error: 'Permission denied', status: 403 }; });
    };
    // Answer for the browser: which permissions this user has on this device. The device group is taken
    // from the server's own record of the device, never from the browser, and any doubt means "no".
    obj.sendAccess = function (myparent, command, grandparent) {
        var nodeid = command.nodeid, user = myparent.user, keys = Object.keys(obj.PERMISSIONS);
        var reply = function (allowed) { try { myparent.ws.send(JSON.stringify({ action: 'plugin', plugin: 'connectionstats', method: 'onAccess', nodeid: nodeid, allowed: allowed })); } catch (e) { } };
        var none = {}; keys.forEach(function (k) { none[k] = false; });
        if (!obj.isNodeId(nodeid)) { reply(none); return Promise.resolve(); }
        return new Promise(function (resolve) { obj.resolveNames(nodeid, resolve); }).then(function (names) {
            var rights = false;
            try { rights = (grandparent != null && typeof grandparent.GetNodeRights == 'function') && (grandparent.GetNodeRights(user, names.meshid, nodeid) != 0); } catch (e) { }
            if (!rights) { reply(none); return null; }
            var ctx = { nodeid: nodeid, meshid: names.meshid };
            return Promise.all(keys.map(function (k) { return obj.canUse(user, k, ctx); })).then(function (r) {
                var allowed = {}; keys.forEach(function (k, i) { allowed[k] = (r[i] === true); });
                reply(allowed);
            });
        }).catch(function () { reply(none); });
    };

    var PLUGIN_VERSION = (function () { try { return require(__dirname + '/config.json').version; } catch (e) { return '0.0.0'; } })();

    // ------------------------------------------------------------------
    //  Client side. Every function listed here is serialised with
    //  .toString() and runs in the browser. They must be self-contained and
    //  reach each other only through pluginHandler.connectionstats.<name>.
    // ------------------------------------------------------------------
    obj.exports = [
        'onWebUIStartupEnd',
        'onDeviceRefreshEnd',
        'csShowTab',
        'csHideTab',
        'csNight',
        'csTabUrl',
        'csEnsureTab',
        'csOnMessage',
        'csFitFrame',
        'csActivityInit',
        'csKindOf',
        'csActivitySession',
        'csBeat',
        'csObserve',
        'elCan',
        'requestAccess',
        'accessGate',
        'onAccess'
    ];

    // Runs once when the web UI has loaded: keep embedded pages in step with night mode and
    // listen for their size reports. Active time is measured for every signed-in user.
    // MeshCentral calls this hook from startup() on body load, BEFORE the websocket has delivered
    // the 'userinfo' message, so userinfo is still null here and csIsAdmin() would be false for
    // everyone. Wait for userinfo instead of giving up: otherwise the heartbeat listeners are never
    // installed and every session's active time stays null ("no data").
    obj.onWebUIStartupEnd = function () {
        try {
            if (window.__csStarted || window.__csStartPoll) return;
            var tries = 0;
            var begin = function () {
                try {
                    if (typeof userinfo == 'undefined' || userinfo == null) return false;   // not signed in / not loaded yet
                    if (window.__csStarted) return true;
                    window.__csStarted = true;                                              // userinfo is known: decide once
                    // Active time is measured for every signed-in user, not only admins: the server
                    // matches a heartbeat to the sender's own open session by user id.
                    pluginHandler.connectionstats.csActivityInit();
                    // The device tab is drawn for anyone the permission system allows, so its frame needs these.
                    window.addEventListener('message', function (ev) { pluginHandler.connectionstats.csOnMessage(ev); });
                    window.addEventListener('resize', function () { pluginHandler.connectionstats.csFitFrame(); });
                    var mo = new MutationObserver(function () {
                        var f = document.getElementById('csDeviceFrame');
                        if (f && f.contentWindow) { try { f.contentWindow.postMessage({ cs: 'night', night: pluginHandler.connectionstats.csNight() }, window.location.origin); } catch (e) { } }
                    });
                    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
                    return true;
                } catch (e) { return true; }
            };
            if (begin()) return;
            window.__csStartPoll = setInterval(function () {
                if (begin() || ++tries > 900) { clearInterval(window.__csStartPoll); }   // up to ~15 minutes
            }, 1000);
        } catch (e) { }
    };

    // ---- active time: input in the Desktop, Terminal and Files views becomes heartbeats ----
    // Which view an input event belongs to, by the element it landed on. Null for anything else.
    // MeshCentral's DOM is versioned and newer builds use different generic ids/classes for the
    // same views, so match the live container names as well as the legacy ones.
    obj.csKindOf = function (el) {
        try {
            while (el != null && el.nodeType == 1) {
                var id = (el.id || '').toLowerCase();
                var cls = (typeof el.className == 'string') ? el.className.toLowerCase() : String(el.className || '').toLowerCase();
                var data = (el.getAttribute && el.getAttribute('data-view')) ? String(el.getAttribute('data-view')).toLowerCase() : '';
                var text = [id, cls, data].join(' ');
                if (id == 'desk' || id == 'deskparent' || id == 'deskarea3x' || id.indexOf('desktop') >= 0 || id.indexOf('desk') >= 0 ||
                    text.indexOf('desktop') >= 0 || text.indexOf('remote-desktop') >= 0 || text.indexOf('screen') >= 0 && text.indexOf('desktop') >= 0) return 'desktop';
                if (id == 'p12' || id == 'term' || id == 'termtable' || id == 'termarea3xdiv' || id == 'termarea3x' ||
                    id.indexOf('terminal') >= 0 || id.indexOf('term') >= 0 || text.indexOf('xterm') >= 0 ||
                    text.indexOf('terminal') >= 0 || text.indexOf('tty') >= 0 || text.indexOf('shell') >= 0 || text.indexOf('console') >= 0) return 'terminal';
                if (id == 'p13filetable' || id == 'p13' || id.indexOf('filetable') >= 0 || id.indexOf('file') >= 0 ||
                    cls.indexOf('filetable') >= 0 || cls.indexOf('file-list') >= 0 || cls.indexOf('filelist') >= 0 || cls.indexOf('sftp') >= 0 || data.indexOf('file') >= 0 ||
                    text.indexOf('filetable') >= 0 || text.indexOf('sftp') >= 0 || text.indexOf('filebrowser') >= 0 || text.indexOf('file-list') >= 0 || text.indexOf('filelist') >= 0 || text.indexOf('files') >= 0) return 'files';
                el = el.parentNode;
            }
        } catch (e) { }
        return null;
    };

    // Resolve the connection's own node, not the device currently selected elsewhere in the UI.
    // SSH/SFTP use the same Terminal/Files surfaces but different server relay protocols.
    obj.csActivitySession = function (kind) {
        var transport = kind == 'desktop' ? (typeof desktop == 'undefined' ? null : desktop) :
            kind == 'terminal' ? (typeof terminal == 'undefined' ? null : terminal) :
            kind == 'files' ? (typeof files == 'undefined' ? null : files) : null;
        if (!transport || transport.State != 3) return null;
        var node = kind == 'desktop' ? (typeof desktopNode == 'undefined' ? null : desktopNode) :
            kind == 'terminal' ? (typeof terminalNode == 'undefined' ? null : terminalNode) :
            (typeof filesNode == 'undefined' ? null : filesNode);
        var nodeid = transport.nodeid || (node && node._id);
        if (!nodeid) return null;
        var protocol = transport.urlname == 'sshterminalrelay.ashx' ? 202 : transport.urlname == 'sshfilesrelay.ashx' ? 203 : null;
        var st = window.__csAct || (window.__csAct = { last: {}, seen: {}, transports: {} });
        if (!st.transports) st.transports = {};
        var key = nodeid + '|' + kind;
        if (st.transports[key] !== transport) {
            st.transports[key] = transport; delete st.last[key]; delete st.seen[key];
        }
        return { nodeid: nodeid, kind: kind, protocol: protocol, key: key };
    };

    // Only a heartbeat leaves the browser, never keys, pasted text, filenames or file contents.
    obj.csBeat = function (kind) {
        try {
            if (typeof meshserver == 'undefined') return;
            var c = pluginHandler.connectionstats.csActivitySession(kind); if (!c) return;
            var st = window.__csAct, now = Date.now();
            if (st.last[c.key] != null && now - st.last[c.key] < 30000) return;
            st.last[c.key] = now; st.seen[c.key] = now;
            meshserver.send({ action: 'plugin', plugin: 'connectionstats', pluginaction: 'beat', nodeid: c.nodeid, kind: c.kind, protocol: c.protocol });
        } catch (e) { }
    };

    // A connected view with no input is observed as zero, independently of input heartbeats.
    obj.csObserve = function () {
        try {
            if (typeof meshserver == 'undefined') return;
            ['desktop', 'terminal', 'files'].forEach(function (kind) {
                var c = pluginHandler.connectionstats.csActivitySession(kind); if (!c) return;
                var st = window.__csAct;
                if (st.seen[c.key] != null && Date.now() - st.seen[c.key] < 120000) return;
                st.seen[c.key] = Date.now();
                meshserver.send({ action: 'plugin', plugin: 'connectionstats', pluginaction: 'observe', nodeid: c.nodeid, kind: c.kind, protocol: c.protocol });
            });
        } catch (e) { }
    };

    obj.csActivityInit = function () {
        try {
            if (window.__csActInit) return; window.__csActInit = true;
            var handler = function (ev) {
                var k = pluginHandler.connectionstats.csKindOf(ev.target);
                // MeshCentral's legacy terminal handles keyboard events at document level.
                if (k == null && ev.type == 'keydown' && (typeof xxdialogMode == 'undefined' || !xxdialogMode) &&
                    typeof xxcurrentView != 'undefined' && xxcurrentView == 12 && (typeof xterm == 'undefined' || xterm == null) &&
                    (ev.target === document.body || ev.target === document.documentElement)) k = 'terminal';
                if (k != null) pluginHandler.connectionstats.csBeat(k);
            };
            ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'paste', 'input', 'drop'].forEach(function (n) { document.addEventListener(n, handler, { capture: true, passive: true }); });
            setInterval(function () {
                var ph = pluginHandler.connectionstats;
                ph.csObserve();
                try {   // re-check the permission while the tab is on screen (requestAccess throttles itself)
                    var host = document.getElementById('pluginConnectionStats');
                    if (host != null && host.offsetParent !== null && typeof currentNode != 'undefined' && currentNode != null) ph.requestAccess();
                } catch (e) { }
            }, 5000);
        } catch (e) { }
    };

    obj.csNight = function () { return document.body.classList.contains('night'); };

    obj.csTabUrl = function (nodeid) {
        var base = (typeof domainUrl == 'string') ? domainUrl : '/';
        return base + 'pluginadmin.ashx?pin=connectionstats&view=device&nodeid=' + encodeURIComponent(nodeid) + '&night=' + (pluginHandler.connectionstats.csNight() ? '1' : '0');
    };

    // The embedded page reports its height so the tab never shows a scrollbar inside a scrollbar.
    obj.csOnMessage = function (ev) {
        var d = ev.data;
        if (ev.origin !== window.location.origin || d == null || d.cs != 'height') return;
        var f = document.getElementById('csDeviceFrame');
        if (f && f.contentWindow === ev.source) { f.setAttribute('data-h', Number(d.h) || 0); pluginHandler.connectionstats.csFitFrame(); }
    };

    // MeshCentral's fullscreen layout clips its content column (overflow: hidden), so a frame
    // taller than the visible space could never be scrolled to its end. There the frame is cut to
    // what is visible and the page scrolls inside it.
    obj.csFitFrame = function () {
        var f = document.getElementById('csDeviceFrame');
        if (f == null) return;
        var h = Math.max(300, Math.min(6000, Number(f.getAttribute('data-h')) || 900));
        try {
            for (var e = f.parentElement; e != null && e != document.body; e = e.parentElement) {
                var ov = getComputedStyle(e).overflowY;
                if (ov == 'auto' || ov == 'scroll') break;
                if (ov == 'hidden' || ov == 'clip') {
                    var room = e.getBoundingClientRect().top + e.clientTop + e.clientHeight - f.getBoundingClientRect().top - 8;
                    if (room >= 300) h = Math.min(h, room);
                    break;
                }
            }
        } catch (ex) { }
        f.style.height = h + 'px';
    };

    // MeshCentral wipes the plugin tab area before every device refresh, so the tab is registered
    // each time; the iframe is only recreated when the device changes, not on every refresh.
    obj.csEnsureTab = function (nodeid) {
        var host = document.getElementById('pluginConnectionStats');
        if (host == null) return;
        var f = document.getElementById('csDeviceFrame');
        if (f != null && f.getAttribute('data-nodeid') == nodeid) return;
        host.innerHTML = '<iframe id="csDeviceFrame" data-nodeid="' + nodeid.replace(/"/g, '') + '" src="' + pluginHandler.connectionstats.csTabUrl(nodeid) + '" style="width:100%;height:900px;border:0;background:transparent" title="Connection Stats"></iframe>';
    };

    // MeshCentral clears the plugin tabs and hides the Plugins button before every device refresh,
    // then calls this hook. The tab is only registered once the server has said 'view' is granted
    // for THIS device, so a user without the permission gets no tab at all (and no Plugins button,
    // unless another plugin has a tab). The answer for the current device is kept, so a refresh of
    // the same device re-registers the tab at once; a device not asked about yet gets it when
    // onAccess arrives.
    obj.onDeviceRefreshEnd = function (nodeid, panel, refresh, event) {
        try {
            if (typeof currentNode == 'undefined' || currentNode == null) return;
            var ph = pluginHandler.connectionstats;
            ph.requestAccess();                                      // on every refresh; throttled per device
            if (!ph.elCan('view')) return;                           // denied or not answered yet: no tab
            ph.csShowTab();
            if (!ph.accessGate()) return;
            ph.csEnsureTab(currentNode._id);
        } catch (e) { }
    };

    // Registers the tab, which also shows the Plugins button. `late` is set when the server's answer
    // came after MeshCentral finished the refresh, so MeshCentral will not restore the remembered
    // plugin page by itself: do that here, and keep the new page hidden behind a tab that is selected.
    obj.csShowTab = function (late) {
        var id = 'pluginConnectionStats', had = (Q(id) != null);
        pluginHandler.registerPluginTab({ tabId: id, tabTitle: 'Connection Stats' });
        if (late && !had) {
            var hdr = Q('p19ph-' + id), last = getstore('_curPluginPage', null);
            if (hdr != null && last == id) pluginHandler.callPluginPage(id, hdr);
            else if (Q(id) != null && !(hdr != null && hdr.classList.contains('on'))) Q(id).style.display = 'none';
        }
    };

    // Removes the tab and its page (which ends the embedded page and its timers). When it was the only
    // plugin tab, the Plugins button goes too, and a user standing on that panel is sent to General.
    obj.csHideTab = function () {
        try {
            var id = 'pluginConnectionStats', hdr = Q('p19ph-' + id), page = Q(id);
            if (hdr == null && page == null) return;
            var wasOn = (hdr != null && hdr.classList.contains('on'));
            if (hdr != null && hdr.parentNode != null) hdr.parentNode.removeChild(hdr);
            if (page != null && page.parentNode != null) page.parentNode.removeChild(page);
            var rest = Q('p19headers') ? Q('p19headers').querySelectorAll('span') : [];
            if (rest.length == 0) {
                QV('MainDevPlugins', false);
                if (typeof xxcurrentView != 'undefined' && xxcurrentView == 19 && typeof go == 'function') go(10);
            } else if (wasOn) {
                pluginHandler.callPluginPage(rest[0].id.substring(6), rest[0]);   // 'p19ph-' is 6 characters
            }
        } catch (e) { }
    };

    // ---- permission handling in the browser (the server enforces; this only shows what is allowed) ----
    // true only when the server said yes for THIS device
    obj.elCan = function (key) {
        var a = pluginHandler.connectionstats.access;
        return (a != null && typeof currentNode != 'undefined' && currentNode != null && a.nodeid == currentNode._id && a.allowed[key] === true);
    };
    // one request per device and 5 s
    obj.requestAccess = function () {
        var ph = pluginHandler.connectionstats;
        if (typeof currentNode == 'undefined' || currentNode == null) return;
        var now = Date.now(), asked = ph._accessAsked;
        if (asked != null && asked.nodeid == currentNode._id && (now - asked.t) < 5000) return;
        ph._accessAsked = { nodeid: currentNode._id, t: now };
        meshserver.send({ action: 'plugin', plugin: 'connectionstats', pluginaction: 'checkAccess', nodeid: currentNode._id, meshid: currentNode.meshid });
    };
    // true only when the server said 'view' is granted for THIS device and the tab exists. A device
    // without the permission never gets the tab (see onDeviceRefreshEnd), so there is no notice to draw.
    obj.accessGate = function () {
        var ph = pluginHandler.connectionstats;
        return Q('pluginConnectionStats') != null && ph.elCan('view');
    };
    obj.onAccess = function (server, message) {
        var ph = pluginHandler.connectionstats, prev = ph.access;
        ph.access = { nodeid: message.nodeid, allowed: message.allowed || {} };
        if (typeof currentNode == 'undefined' || currentNode == null || currentNode._id != message.nodeid) return;
        if (ph.access.allowed.view !== true) { ph.csHideTab(); return; }    // denied or revoked: the tab goes away
        var same = prev != null && prev.nodeid == ph.access.nodeid && JSON.stringify(prev.allowed) == JSON.stringify(ph.access.allowed);
        if (same && Q('csDeviceFrame')) return;                              // unchanged: leave the tab alone
        // a permission that changed ends the live page (its timers and requests); then rebuild what is allowed
        if (!same && Q('csDeviceFrame')) QH('pluginConnectionStats', '');
        ph.csShowTab(true);
        if (ph.accessGate()) ph.csEnsureTab(currentNode._id);
    };

    // ------------------------------------------------------------------
    //  Settings
    // ------------------------------------------------------------------
    obj.defaultSettings = function () {
        return {
            retentionDays: 0,
            minSeconds: 0,
            recordTypes: obj.events.TYPES.slice(),
            activity: { enabled: true, idleMinutes: 5, beatSeconds: 30 },
            tz: ''
        };
    };

    obj.sanitizeSettings = function (input) {
        var d = obj.defaultSettings();
        if (input == null || typeof input != 'object') return d;
        var num = function (v, dflt, min, max) { var n = Number(v); if (!isFinite(n)) return dflt; return Math.min(Math.max(n, min), max); };
        d.retentionDays = Math.round(num(input.retentionDays, d.retentionDays, 0, 3650));
        d.minSeconds = Math.round(num(input.minSeconds, d.minSeconds, 0, 3600));
        if (Array.isArray(input.recordTypes)) {
            var rt = input.recordTypes.filter(function (t) { return obj.events.TYPES.indexOf(t) >= 0; });
            d.recordTypes = rt;
        }
        if (input.activity != null && typeof input.activity == 'object') {
            d.activity.enabled = (input.activity.enabled !== false);
            d.activity.idleMinutes = num(input.activity.idleMinutes, d.activity.idleMinutes, 1, 120);
            d.activity.beatSeconds = Math.round(num(input.activity.beatSeconds, d.activity.beatSeconds, 10, 300));
        }
        if (typeof input.tz == 'string' && input.tz.length < 64) d.tz = input.tz;
        return d;
    };

    obj.loadSettings = function () {
        return obj.db.getSetting('settings').then(function (s) {
            obj.settings = obj.sanitizeSettings(s);
            obj.db.setRetentionDays(obj.settings.retentionDays);
            obj.tracker.idleSeconds = obj.settings.activity.idleMinutes * 60;
            return obj.settings;
        }).catch(function (e) {
            console.log('CONNSTATS: could not read settings: ' + (e.message || e));
            obj.settings = obj.defaultSettings();
            return obj.settings;
        });
    };

    obj.saveSettings = function (input) {
        obj.settings = obj.sanitizeSettings(input);
        obj.db.setRetentionDays(obj.settings.retentionDays);
        obj.tracker.idleSeconds = obj.settings.activity.idleMinutes * 60;
        return obj.db.setSetting('settings', obj.settings).then(function () { return obj.settings; });
    };

    // ------------------------------------------------------------------
    //  Startup
    // ------------------------------------------------------------------
    obj.server_startup = function () {
        if (!obj.registerPermissions()) console.log('CONNSTATS: no plugin permission API (registerPermissions); limited to full administrators');
        else console.log('CONNSTATS: plugin permissions registered; ' + obj.describePermissionApi());
        obj.meshServer.pluginHandler.connectionstats_db = require(__dirname + '/db.js').CreateDB(obj.meshServer);
        obj.db = obj.meshServer.pluginHandler.connectionstats_db;
        obj.pairer = new obj.events.Pairer();

        // A reload (plugin install, upgrade) calls server_startup again on a new object; the old
        // one must stop receiving events or every session would be recorded twice.
        try {
            var prevSub = obj.meshServer.pluginHandler.connectionstats_sub;
            if (prevSub != null) obj.meshServer.RemoveEventDispatch(['*'], prevSub);
        } catch (e) { }
        obj.meshServer.pluginHandler.connectionstats_sub = obj;
        obj.meshServer.AddEventDispatch(['*'], obj);

        // exposed as obj.ready so tests and other code can wait for the store and settings
        obj.ready = obj.loadSettings().then(function () { return obj.retypeOnce(); }).then(function () { return obj.restoreOpenSessions(); }).then(function () { return obj.maybeAutoBackfill(); }).catch(function (e) {
            console.log('CONNSTATS: startup error: ' + (e.message || e));
        });
        // Versions before 2.0.0 had a Kimai integration. After a reload without a restart one may still be
        // running in this process (timers, network calls): stop it. A restart makes this a no-op.
        try { var stale = obj.meshServer.pluginHandler.connectionstats_kimai; if (stale != null && typeof stale.close == 'function') stale.close(); delete obj.meshServer.pluginHandler.connectionstats_kimai; } catch (e) { }
        // heartbeats reach the store once a minute, so a crash loses at most a minute of active time
        if (obj.meshServer.pluginHandler.connectionstats_flush != null) { try { clearInterval(obj.meshServer.pluginHandler.connectionstats_flush); } catch (e) { } }
        var flush = setInterval(function () { obj.flushActivity(); }, 60000);
        try { flush.unref(); } catch (e) { }
        obj.meshServer.pluginHandler.connectionstats_flush = flush;
        console.log('CONNSTATS: plugin ' + PLUGIN_VERSION + ' started');
        return obj.ready;
    };

    // 0.2.2 split "Other" into port tunnels (no protocol) and plugin tunnels (protocol 7). Records
    // written before that are re-typed once, and the two new types start out recorded when
    // "Other" was.
    obj.retypeOnce = function () {
        return obj.db.getSetting('retype_v3').then(function (done) {
            if (done != null) return null;
            var work = Promise.resolve();
            if (obj.settings.recordTypes.indexOf('other') >= 0) {
                var rt = obj.settings.recordTypes.slice();
                ['tunnel', 'plugin', 'registry'].forEach(function (t) { if (rt.indexOf(t) < 0) rt.push(t); });
                work = obj.saveSettings(Object.assign({}, obj.settings, { recordTypes: rt }));
            }
            // collect first, update after: an updated row leaves the "other" filter and would shift the paging
            var todo = [], page = 500, domains = Object.keys((obj.meshServer.config && obj.meshServer.config.domains) || { '': {} });
            var collect = function (domain, skip) {
                return obj.db.listSessions({ domain: domain, start: 0, end: Date.now() + 366 * 86400000, types: ['other'], includeGuests: true }, { skip: skip, limit: page }).then(function (l) {
                    l.rows.forEach(function (d) {
                        var t = obj.events.typeOf(d.protocol == null ? 0 : d.protocol);
                        if (t != 'other') todo.push({ id: d._id, type: t });
                    });
                    return (l.rows.length < page) ? null : collect(domain, skip + page);
                });
            };
            domains.forEach(function (dom) { work = work.then(function () { return collect(dom, 0); }); });
            var n = 0;
            return work.then(function () {
                var w = Promise.resolve();
                todo.forEach(function (x) { w = w.then(function () { n++; return obj.db.updateSession(x.id, { type: x.type }); }); });
                return w;
            }).then(function () {
                if (n) console.log('CONNSTATS: re-typed ' + n + ' "Other" sessions as tunnel, plugin or registry');
                obj.seq++;
                return obj.db.setSetting('retype_v3', { at: Date.now(), count: n });
            });
        }).catch(function (e) { console.log('CONNSTATS: retype error: ' + (e.message || e)); });
    };

    // Sessions that were open when the server last stopped can never receive their end event.
    // Close them at the last heartbeat (or their start) and flag them, so totals stay honest.
    obj.restoreOpenSessions = function () {
        return obj.db.getOpenSessions().then(function (docs) {
            var work = Promise.resolve(), closed = 0;
            (docs || []).forEach(function (d) {
                var end = (d.lastbeat != null) ? d.lastbeat : d.start;
                var patch = { end: end, seconds: Math.max(0, Math.round((end - d.start) / 1000)), truncated: true };
                closed++;
                work = work.then(function () { return obj.db.updateSession(d._id, patch); });
            });
            return work.then(function () { if (closed > 0) console.log('CONNSTATS: closed ' + closed + ' session(s) left open by the previous run'); });
        });
    };

    // ------------------------------------------------------------------
    //  Backfill from MeshCentral's own events (first start, or on request)
    // ------------------------------------------------------------------
    obj.startBackfill = function (days) {
        if (obj.backfillStatus != null && obj.backfillStatus.running) return obj.backfillStatus;
        obj.backfillStatus = obj.backfill.run({
            meshServer: obj.meshServer, db: obj.db, events: obj.events, resolveNames: obj.resolveNames,
            log: function (m) { console.log('CONNSTATS: ' + m); }
        }, { days: days == null ? 0 : days });
        obj.backfillStatus.promise.then(function (st) { if (st.error) return; obj.db.setSetting('backfill', { done: Date.now() }).catch(function () { }); });
        return obj.backfillStatus;
    };
    // A fresh install imports what MeshCentral still has (20 days by default) so the dashboard is
    // not empty on day one. Runs once; the settings page can run it again.
    obj.maybeAutoBackfill = function () {
        return obj.db.getSetting('backfill').then(function (b) {
            if (b != null && b.done != null) return null;
            return obj.db.listSessions({ domain: '', start: 0, end: Date.now() + 86400000, includeGuests: true }, { limit: 1 }).then(function (l) {
                if (l.total > 0) return obj.db.setSetting('backfill', { done: Date.now(), skipped: true });
                var t = setTimeout(function () { try { obj.startBackfill(); } catch (e) { } }, 15000);   // after the server has settled
                try { t.unref(); } catch (e) { }
                return null;
            });
        }).catch(function () { return null; });
    };
    obj.backfillInfo = function () {
        var st = obj.backfillStatus;
        if (st == null) return { running: false };
        return { running: st.running, startedAt: st.startedAt, finishedAt: st.finishedAt, scanned: st.scanned, found: st.found, imported: st.imported, skipped: st.skipped, windowFrom: st.windowFrom, days: st.days, coverage: st.coverage, error: st.error };
    };

    // ------------------------------------------------------------------
    //  Import from a backup: MeshCentral's backups keep the events it has already expired
    // ------------------------------------------------------------------
    obj.restoreStatus = null;
    var RESTORE_EXT = /\.(zip|db|db3|sqlite|archive|gz|sql|json|jsonl)$/i;
    obj.backupFolder = function () {
        var p = obj.meshServer.backuppath;
        if (typeof p != 'string' || p == '') return null;
        return require('path').resolve(p);
    };
    // Copies often share a new filesystem timestamp. Prefer the date embedded in
    // MeshCentral backup/dump names, including the older prefix without a dash.
    function backupTime(name) {
        var m = /(?:^|[^0-9])(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})(?:-(\d{2}))?(?=\.|$)/.exec(name);
        if (!m) return null;
        var y = +m[1], month = +m[2] - 1, day = +m[3], hour = +m[4], minute = +m[5], second = +(m[6] || 0);
        var d = new Date(y, month, day, hour, minute, second);
        if (d.getFullYear() != y || d.getMonth() != month || d.getDate() != day || d.getHours() != hour || d.getMinutes() != minute || d.getSeconds() != second) return null;
        return d.getTime();
    }
    // Files in MeshCentral's backup folder that the importer can read, newest first.
    obj.listBackups = function () {
        var dir = obj.backupFolder();
        return new Promise(function (resolve) {
            if (dir == null) { resolve({ folder: null, files: [] }); return; }
            var fs = require('fs');
            fs.readdir(dir, function (err, names) {
                if (err) { resolve({ folder: dir, files: [], error: (err.code == 'ENOENT') ? 'The backup folder does not exist yet.' : err.message }); return; }
                var files = [];
                names.forEach(function (n) {
                    if (!RESTORE_EXT.test(n)) return;
                    try { var stt = fs.statSync(require('path').join(dir, n)); if (stt.isFile()) files.push({ name: n, size: stt.size, mtime: stt.mtimeMs, backupTime: backupTime(n) }); } catch (e) { }
                });
                files.sort(function (a, b) { var at = a.backupTime == null ? a.mtime : a.backupTime, bt = b.backupTime == null ? b.mtime : b.backupTime; return bt - at || a.name.localeCompare(b.name); });
                resolve({ folder: dir, files: files });
            });
        });
    };
    obj.startRestore = function (file, label, cleanup) {
        if (obj.restoreStatus != null && obj.restoreStatus.running) return obj.restoreStatus;
        obj.restoreStatus = obj.backfill.runFile({
            meshServer: obj.meshServer, db: obj.db, events: obj.events, resolveNames: obj.resolveNames,
            log: function (m) { console.log('CONNSTATS: ' + m); }
        }, file, { label: label, cleanup: cleanup });
        return obj.restoreStatus;
    };
    obj.restoreInfo = function () {
        var st = obj.restoreStatus;
        if (st == null) return { running: false };
        return { running: st.running, label: st.label, file: st.file, files: st.files, phase: st.phase, startedAt: st.startedAt, finishedAt: st.finishedAt, scanned: st.scanned, relay: st.relay, found: st.found, imported: st.imported, skipped: st.skipped, updated: st.updated || 0, error: st.error };
    };
    // A file uploaded from the settings page, parsed with the multiparty module MeshCentral uses
    // for its own uploads. It lands in a private (0700) folder made for this upload, because a backup
    // holds events and must not be readable by other accounts on the server, and the file and the
    // folder are removed after the import.
    obj.handleUpload = function (req, res) {
        var multiparty = null;
        try { multiparty = require('multiparty'); } catch (e) { try { multiparty = require.main.require('multiparty'); } catch (e2) { } }
        if (multiparty == null) { res.status(500).json({ ok: false, error: 'Uploads need the multiparty module, which MeshCentral normally ships' }); return; }
        if (obj.restoreStatus != null && obj.restoreStatus.running) { res.status(409).json({ ok: false, error: 'An import is already running' }); return; }
        var fs = require('fs'), dir = null;
        try { dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'csimport-')); } catch (e) { res.status(500).json({ ok: false, error: 'Could not create a private upload folder' }); return; }
        var drop = function () { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { } };
        var form = new multiparty.Form({ uploadDir: dir, maxFilesSize: 8 * 1024 * 1024 * 1024 });
        form.parse(req, function (err, fields, files) {
            if (err) { drop(); res.status(400).json({ ok: false, error: 'Upload failed: ' + err.message }); return; }
            var f = (files && files.file && files.file[0]) || null;
            if (f == null) { drop(); res.status(400).json({ ok: false, error: 'No file received' }); return; }
            var label = String(f.originalFilename || 'uploaded file').replace(/[\u0000-\u001f\u007f]/g, '').substring(0, 120);
            obj.startRestore(f.path, label, true);
            res.json({ ok: true, restore: obj.restoreInfo() });
        });
    };

    // ------------------------------------------------------------------
    //  Capture: every event MeshCentral dispatches lands here
    // ------------------------------------------------------------------
    // bumps whenever a session is written, so the page can notice changes cheaply (api=seq)
    obj.seq = 0;
    var sessionWrites = new Map();
    function sessionWrite(id, fn) {
        var prior = sessionWrites.get(id);
        var work = prior ? prior.catch(function () {}).then(fn) : Promise.resolve().then(fn);
        sessionWrites.set(id, work);
        work.finally(function () { if (sessionWrites.get(id) === work) sessionWrites.delete(id); }).catch(function () {});
        return work;
    }
    function wrote(p) { return p.then(function (r) { obj.seq++; return r; }); }

    obj.HandleEvent = function (source, event, ids, id) {
        try {
            if (obj.db == null || obj.settings == null) return;
            var c = obj.events.classify(event);
            if (c == null) return;
            if (c.kind == 'start') {
                if (obj.settings.recordTypes.indexOf(c.type) < 0) return;
                var doc = obj.pairer.onStart(c);
                if (doc == null) return;
                obj.resolveNames(doc.nodeid, function (names) {
                    doc.meshid = names.meshid; doc.nodename = names.nodename; doc.meshname = names.meshname;
                    wrote(sessionWrite(doc._id, function () { return obj.db.upsertSession(doc); })).catch(function (e) { console.log('CONNSTATS: write error: ' + (e.message || e)); });
                });
            } else {
                var done = obj.pairer.onEnd(c);
                if (done == null) return;
                if (obj.settings.recordTypes.indexOf(done.type) < 0) return;
                if (done.seconds < obj.settings.minSeconds) {
                    // too short to be a session (a misclick): drop the open record if one was written
                    obj.tracker.forget(done._id);
                    wrote(sessionWrite(done._id, function () { return obj.db.removeSession(done._id); })).catch(function () { });
                    return;
                }
                obj.finalizeActive(done);
                if (done.truncated && done.nodename == null) {
                    obj.resolveNames(done.nodeid, function (names) {
                        done.meshid = names.meshid; done.nodename = names.nodename; done.meshname = names.meshname;
                        wrote(sessionWrite(done._id, function () { return obj.db.upsertSession(done); })).catch(function (e) { console.log('CONNSTATS: write error: ' + (e.message || e)); });
                    });
                } else {
                    wrote(sessionWrite(done._id, function () { return obj.db.upsertSession(done); })).catch(function (e) { console.log('CONNSTATS: write error: ' + (e.message || e)); });
                }
            }
        } catch (e) { console.log('CONNSTATS: event error: ' + (e.message || e)); }
    };

    // Active time is folded into the document when a session closes; sessions never observed
    // by a browser with the plugin keep active = null ("no data").
    obj.finalizeActive = function (doc) {
        if (!obj.tracker.has(doc._id)) return;
        doc.activeIntervals = obj.tracker.intervalsFor(doc._id, doc.start, doc.end);
        doc.active = obj.activity.seconds(doc.activeIntervals);
        doc.lastbeat = obj.tracker.lastBeat(doc._id);
        obj.tracker.forget(doc._id);
    };

    obj._flushMiss = {};
    obj.flushActivity = function () {
        try {
            // A heartbeat's idle window keeps accruing without another input event.
            // Recalculate observed open sessions even when no new beat made them dirty.
            obj.tracker.takeDirty();
            Object.keys(obj.tracker.beats).forEach(function (sid) {
                var open = obj.pairer.open[sid] || obj.pairer.open[sid.substring(2)];
                if (open == null) {
                    // Do not drop heartbeats on one miss: the end event (finalizeActive) normally
                    // consumes them. Only discard entries that stay orphaned for several flushes.
                    var miss = (obj._flushMiss[sid] = (obj._flushMiss[sid] || 0) + 1);
                    if (miss == 1) console.log('CONNSTATS: activity entry ' + sid + ' has no open session (pairer keys look like: ' + Object.keys(obj.pairer.open).slice(0, 2).join(', ') + ')');
                    if (miss >= 5) { obj.tracker.forget(sid); delete obj._flushMiss[sid]; }
                    return;
                }
                delete obj._flushMiss[sid];
                var patch = { activeIntervals: obj.tracker.intervalsFor(sid, open.start, null), active: obj.tracker.activeFor(sid, open.start, null), lastbeat: obj.tracker.lastBeat(sid) };
                if (!open._activityWriteFailed && open.active === patch.active && open.lastbeat === patch.lastbeat && Array.isArray(open.activeIntervals)) return;
                open.activeIntervals = patch.activeIntervals;
                open.active = patch.active; open.lastbeat = patch.lastbeat;
                wrote(sessionWrite(sid, function () { return obj.db.updateSession(sid, patch); })).then(function () { open._activityWriteFailed = false; }).catch(function () { open._activityWriteFailed = true; });
            });
        } catch (e) { console.log('CONNSTATS: flush error: ' + (e.message || e)); }
        return Promise.allSettled(Array.from(sessionWrites.values()));
    };

    // node and group names are stored with the session so history survives device deletion
    obj._nameCache = {};
    obj.resolveNames = function (nodeid, func) {
        var out = { meshid: null, nodename: null, meshname: null };
        if (nodeid == null) { func(out); return; }
        var hit = obj._nameCache[nodeid];
        if (hit != null && (Date.now() - hit.t) < 600000) { func(hit.v); return; }
        try {
            obj.meshServer.db.Get(nodeid, function (err, docs) {
                try {
                    if ((err == null) && Array.isArray(docs) && docs.length > 0 && docs[0] != null) {
                        out.nodename = docs[0].name || null;
                        out.meshid = docs[0].meshid || null;
                        var meshes = obj.meshServer.webserver.meshes;
                        if (out.meshid != null && meshes != null && meshes[out.meshid] != null) out.meshname = meshes[out.meshid].name || null;
                    }
                } catch (e) { }
                obj._nameCache[nodeid] = { t: Date.now(), v: out };
                func(out);
            });
        } catch (e) { func(out); }
    };

    // ------------------------------------------------------------------
    //  Messages from the web UI (action: 'plugin', plugin: 'connectionstats')
    // ------------------------------------------------------------------
    obj._serveraction = function (command, myparent, grandparent) {
        var user = myparent.user;
        if (user == null || obj.settings == null) return;
        switch (command.pluginaction) {
            case 'beat':
            case 'observe': {
                if (!obj.settings.activity.enabled) break;
                if (typeof command.nodeid != 'string' || command.nodeid.length > 300) break;
                var kind = (['desktop', 'terminal', 'files'].indexOf(command.kind) >= 0) ? command.kind : null;
                if (kind == null) break;
                // the session belongs to this user on this node: no rights check needed beyond that
                var protocol = (kind == 'terminal' && command.protocol === 202) ? 202 : (kind == 'files' && command.protocol === 203) ? 203 : null;
                var open = obj.pairer.findOpen(user._id, command.nodeid, protocol ? 'webapp' : kind, protocol);
                if (open == null) break;
                if (command.pluginaction == 'beat') obj.tracker.beat(open._id, Date.now());
                else if (!obj.tracker.has(open._id)) { obj.tracker.beats[open._id] = []; obj.tracker.dirty[open._id] = true; }
                break;
            }
            default: break;
        }
    };

    // Gate in front of the handler above. Agent traffic and the input heartbeats go straight through
    // (see the note at the top); checkAccess tells the browser what it may do. Nothing else is accepted.
    obj.serveraction = function (command, myparent, grandparent) {
        if (myparent == null || myparent.user == null) return;                      // agent traffic: nothing to do
        if (command.pluginaction == 'checkAccess') { obj.sendAccess(myparent, command, grandparent); return; }
        obj._serveraction(command, myparent, grandparent);
    };

    var FULLRIGHTS = 0xFFFFFFFF;
    obj.isAdmin = function (user) { return (user != null) && ((user.siteadmin >>> 0) === FULLRIGHTS); };

    // ------------------------------------------------------------------
    //  JSON API used by the dashboard page: GET /pluginadmin.ashx?pin=connectionstats&api=...
    //  Authentication is done by MeshCentral before handleAdminReq is called; the scope of
    //  every query is intersected with what the user may see (permissions.js).
    // ------------------------------------------------------------------
    var csv = function (v, max) { if (typeof v != 'string' || v == '') return null; return v.split(',').map(function (x) { return x.trim(); }).filter(function (x) { return x != ''; }).slice(0, max || 50); };
    var intq = function (v, dflt) { var n = Math.floor(Number(v)); return isFinite(n) ? n : dflt; };

    // request -> { start, end, bucket, tz, scope, types, userids, includeGuests, compare }
    obj.parseQuery = function (q) {
        var now = Date.now();
        var maxT = now + 366 * 86400000;   // nothing beyond a year ahead: a garbage timestamp would make Intl throw
        var end = Math.min(Math.max(intq(q.end, now), 0), maxT), start = Math.min(Math.max(intq(q.start, end - 7 * 86400000), 0), maxT);
        if (end - start > 10 * 366 * 86400000) start = end - 10 * 366 * 86400000;   // ten years at most per query
        if (end < start) { var t = start; start = end; end = t; }
        var tz = (typeof q.tz == 'string' && q.tz.length < 64) ? q.tz : 'UTC';
        var bucket = (obj.aggregate.BUCKETS.indexOf(q.bucket) >= 0) ? q.bucket : obj.aggregate.autoBucket(start, end);
        // a year of hour buckets would be 8760 bars: refuse silly combinations
        var edges = obj.aggregate.bucketEdges(start, end, bucket, tz).length;
        if (edges > 800) bucket = obj.aggregate.autoBucket(start, end);
        return {
            start: start, end: end, bucket: bucket, tz: tz,
            scope: obj.normScope(q.scope),
            types: csv(q.types, 10), userids: csv(q.users, 200),
            includeGuests: (q.guests == '1'), compare: (q.compare == '1')
        };
    };

    // the oldest session the user may see under the current scope, types and users: the "All"
    // preset starts there
    obj._apiRange = function (user, q) {
        var p = obj.parseQuery(q);
        p.start = 0; p.end = Date.now();
        return obj.perms.filterFor(user, p).then(function (f) {
            if (f == null) return { error: 'Not allowed to see this scope', status: 403 };
            return obj.db.firstSession(f).then(function (row) { return { oldest: row ? row.start : null }; });
        });
    };

    obj._apiQuery = function (user, q) {
        var p = obj.parseQuery(q);
        return obj.perms.filterFor(user, p).then(function (f) {
            if (f == null) return { error: 'Not allowed to see this scope', status: 403 };
            var work = [obj.db.findSessions(f)];
            var prevRange = null;
            if (p.compare) {
                prevRange = obj.aggregate.previousRange(p.start, p.end, p.bucket, p.tz);
                work.push(obj.db.findSessions(Object.assign({}, f, { start: prevRange.start, end: prevRange.end })));
            }
            work.push(obj.db.listSessions(f, { skip: 0, limit: Math.min(Math.max(intq(q.limit, 25), 1), 500) }));
            return Promise.all(work).then(function (r) {
                var out = { query: p, filter: { scope: p.scope, userids: f.userids || null }, aggregate: obj.aggregate.aggregate(r[0], { start: p.start, end: p.end, bucket: p.bucket, tz: p.tz }) };
                if (p.compare) out.previous = obj.aggregate.aggregate(r[1], { start: prevRange.start, end: prevRange.end, bucket: p.bucket, tz: p.tz });
                var list = r[r.length - 1];
                out.sessions = { rows: list.rows.map(obj.sessionRow), total: list.total };
                return out;
            });
        });
    };

    obj._apiSessions = function (user, q) {
        var p = obj.parseQuery(q);
        return obj.perms.filterFor(user, p).then(function (f) {
            if (f == null) return { error: 'Not allowed to see this scope', status: 403 };
            var skip = intq(q.skip, 0), limit = Math.min(Math.max(intq(q.limit, 50), 1), 500);
            var cell = (q.wd != null || q.hour != null), wd = intq(q.wd, -1), hour = intq(q.hour, -1);
            // a punchcard cell: sessions that start on that weekday and hour (local to tz). The
            // store cannot filter by that, so it is done in memory over the range.
            var inCell = function (rows) {
                return cell ? rows.filter(function (d) { var c = obj.aggregate.startCell(d, p.start, p.tz); return (wd < 0 || c.wd == wd) && (hour < 0 || c.h == hour); }) : rows;
            };
            if (q.group == 'day') {
                return obj.db.findSessions(f).then(function (rows) {
                    var days = obj.aggregate.byDay(inCell(rows), { start: p.start, end: p.end, tz: p.tz });
                    return { rows: days.slice(skip, skip + limit), total: days.length, skip: skip, group: 'day' };
                });
            }
            if (cell) {
                return obj.db.findSessions(f).then(function (rows) {
                    rows = inCell(rows);
                    rows.sort(function (a, b) { return b.start - a.start; });
                    return { rows: rows.slice(skip, skip + limit).map(obj.sessionRow), total: rows.length, skip: skip };
                });
            }
            return obj.db.listSessions(f, { skip: skip, limit: limit }).then(function (list) {
                return { rows: list.rows.map(obj.sessionRow), total: list.total, skip: skip };
            });
        });
    };

    // the fields the page needs, nothing more
    obj.sessionRow = function (d) {
        return {
            id: d._id, nodeid: d.nodeid, node: d.nodename || d.nodeid, meshid: d.meshid, group: d.meshname || null,
            user: d.username || d.userid, userid: d.userid, guest: d.guest || null, type: d.type, protocol: d.protocol,
            start: d.start, end: d.end, seconds: d.seconds, active: d.active, bytesin: d.bytesin, bytesout: d.bytesout,
            ip: d.ip || null, truncated: !!d.truncated, source: d.source
        };
    };

    // groups, devices and admins the user may pick from
    obj._apiMeta = function (user) {
        return obj.perms.visibleScope(user).then(function (vis) {
            var meshes = obj.meshServer.webserver.meshes || {}, groups = [], devices = [], users = [];
            var domain = user.domain || '';
            return new Promise(function (resolve) {
                obj.meshServer.db.GetAllTypeNoTypeField('node', domain, function (err, nodes) {
                    var allowed = {};
                    (nodes || []).forEach(function (n) {
                        if (n == null || typeof n._id != 'string') return;
                        if (!vis.all && vis.nodeids.indexOf(n._id) < 0) return;
                        if (devices.length < 5000) devices.push({ id: n._id, name: n.name || n._id, meshid: n.meshid || null });
                        if (n.meshid) allowed[n.meshid] = 1;
                    });
                    for (var mid in meshes) {
                        var m = meshes[mid];
                        if (m == null || m.deleted != null || (m.domain || '') != domain) continue;
                        if (!vis.all && vis.meshids.indexOf(mid) < 0 && !allowed[mid]) continue;
                        groups.push({ id: mid, name: m.name || mid });
                    }
                    if (vis.userids == 'all') {
                        var all = obj.meshServer.webserver.users || {};
                        for (var uid in all) { var u = all[uid]; if (u && (u.domain || '') == domain) users.push({ id: uid, name: u.name || uid }); }
                    } else {
                        users.push({ id: user._id, name: user.name || user._id });
                    }
                    groups.sort(function (a, b) { return a.name.localeCompare(b.name); });
                    devices.sort(function (a, b) { return a.name.localeCompare(b.name); });
                    users.sort(function (a, b) { return a.name.localeCompare(b.name); });
                    resolve({
                        groups: groups, devices: devices, users: users, canSeeUsers: (vis.userids == 'all'), isAdmin: obj.isAdmin(user),
                        me: { id: user._id, name: user.name || user._id }, types: obj.events.TYPES,
                        settings: { activity: obj.settings ? obj.settings.activity : null, tz: obj.settings ? obj.settings.tz : '' },
                        version: PLUGIN_VERSION
                    });
                });
            });
        });
    };

    // Streams the filtered sessions (or the bucket totals) as CSV or JSON under the same
    // permission check as the page. Sessions are read in pages of 500 so a year never sits in memory.
    obj._apiExport = function (req, res, user) {
        var q = req.query, p = obj.parseQuery(q);
        var format = (q.format == 'json') ? 'json' : 'csv', what = (q.what == 'buckets') ? 'buckets' : 'sessions';
        var meta = { scope: p.scope, scopeName: (typeof q.scopename == 'string') ? q.scopename.substring(0, 60) : null, start: p.start, end: p.end, bucket: p.bucket, tz: p.tz, user: user.name || user._id, version: PLUGIN_VERSION, types: p.types, users: p.userids, guests: p.includeGuests, now: Date.now() };
        return obj.perms.filterFor(user, p).then(function (f) {
            if (f == null) { res.status(403).json({ error: 'Not allowed to see this scope' }); return; }
            var name = obj.exporter.fileName(meta, what, format);
            res.set('Content-Disposition', 'attachment; filename="' + name + '"');
            res.set('Cache-Control', 'no-store');
            if (what == 'buckets') {
                return obj.db.findSessions(f).then(function (rows) {
                    var agg = obj.aggregate.aggregate(rows, { start: p.start, end: p.end, bucket: p.bucket, tz: p.tz });
                    var recs = obj.exporter.bucketRecords(agg, p.tz);
                    if (format == 'json') { res.set('Content-Type', 'application/json; charset=utf-8'); res.send(JSON.stringify({ meta: meta, buckets: recs }, null, 1)); return; }
                    res.set('Content-Type', 'text/csv; charset=utf-8');
                    var out = '\ufeff' + obj.exporter.headerLine(meta) + obj.exporter.csvRow(obj.exporter.BUCKET_COLUMNS);
                    recs.forEach(function (r) { out += obj.exporter.csvRow(obj.exporter.BUCKET_COLUMNS.map(function (c) { return r[c]; })); });
                    res.send(out);
                });
            }
            var now = Date.now(), first = true, page = 500;
            if (format == 'json') { res.set('Content-Type', 'application/json; charset=utf-8'); res.write('{"meta":' + JSON.stringify(meta) + ',"sessions":['); }
            else { res.set('Content-Type', 'text/csv; charset=utf-8'); res.write('\ufeff' + obj.exporter.headerLine(meta) + obj.exporter.csvRow(obj.exporter.SESSION_COLUMNS)); }
            var step = function (skip) {
                return obj.db.listSessions(f, { skip: skip, limit: page }).then(function (list) {
                    var chunk = '';
                    list.rows.forEach(function (d) {
                        if (format == 'json') { chunk += (first ? '' : ',') + '\n' + JSON.stringify(obj.exporter.sessionRecord(d, p.tz, now)); first = false; }
                        else chunk += obj.exporter.sessionCsvRow(d, p.tz, now);
                    });
                    if (chunk) res.write(chunk);
                    if (list.rows.length < page || skip + page >= 200000) return null;
                    return step(skip + page);
                });
            };
            return step(0).then(function () { res.end(format == 'json' ? '\n]}' : ''); });
        }).catch(function (e) { console.log('CONNSTATS: export error: ' + (e && e.stack ? e.stack : e)); try { res.end(); } catch (e2) { } });
    };

    // Permission gates in front of every data endpoint: 'view' at the level asked for (device, device
    // group or all devices), on top of the MeshCentral rights applied in permissions.js.
    obj.apiRange = function (user, q) { return obj.viewGuard(user, q, function () { return obj._apiRange(user, q); }); };
    obj.apiQuery = function (user, q) { return obj.viewGuard(user, q, function () { return obj._apiQuery(user, q); }); };
    obj.apiSessions = function (user, q) { return obj.viewGuard(user, q, function () { return obj._apiSessions(user, q); }); };
    obj.apiMeta = function (user) { return obj.canViewAnywhere(user).then(function (ok) { return ok ? obj._apiMeta(user) : { error: 'Permission denied', status: 403 }; }); };
    obj.apiExport = function (req, res, user) {
        return obj.canUse(user, 'view', obj.scopeContext(req.query)).then(function (ok) {
            if (!ok) { res.status(403).json({ error: 'Permission denied' }); return; }
            return obj._apiExport(req, res, user);
        });
    };

    obj.handleApi = function (req, res, user) {
        var api = String(req.query.api);
        if (api == 'export') { obj.apiExport(req, res, user); return; }
        var work;
        if (api == 'query') work = obj.apiQuery(user, req.query);
        else if (api == 'settings') work = obj.manageGuard(user, function () { return { settings: obj.settings, backfill: obj.backfillInfo(), types: obj.events.TYPES, version: PLUGIN_VERSION }; });
        else if (api == 'backfill') work = obj.manageGuard(user, function () { return obj.backfillInfo(); });
        else if (api == 'restore') work = obj.manageGuard(user, function () { return obj.restoreInfo(); });
        else if (api == 'backups') work = obj.manageGuard(user, function () { return obj.listBackups(); });
        else if (api == 'sessions') work = obj.apiSessions(user, req.query);
        else if (api == 'seq') work = Promise.resolve({ seq: obj.seq });
        else if (api == 'meta') work = obj.apiMeta(user);
        else if (api == 'range') work = obj.apiRange(user, req.query);
        else { res.status(404).json({ error: 'unknown api' }); return; }
        work.then(function (r) {
            if (r != null && r.error != null) { res.status(r.status || 400).json({ error: r.error }); return; }
            res.set('Cache-Control', 'no-store');
            res.json(r);
        }).catch(function (e) {
            console.log('CONNSTATS: api error: ' + (e && e.stack ? e.stack : e));
            res.status(500).json({ error: 'internal error' });
        });
    };

    // Static files of the page. There is no static-file plumbing for plugins in MeshCentral, so
    // the page fetches them from this same authenticated URL. Strict whitelist.
    var FILES = { 'dashboard.js': 'application/javascript; charset=utf-8', 'connectionstats.css': 'text/css; charset=utf-8', 'export.js': 'application/javascript; charset=utf-8' };
    obj.serveFile = function (req, res) {
        var name = String(req.query.file);
        if (!Object.prototype.hasOwnProperty.call(FILES, name)) { res.sendStatus(404); return; }
        var fs = require('fs'), path = require('path');
        fs.readFile(path.join(__dirname, 'public', name), function (err, data) {
            if (err) { res.sendStatus(404); return; }
            res.set('Content-Type', FILES[name]);
            res.set('X-Content-Type-Options', 'nosniff');
            res.set('Cache-Control', 'private, max-age=300');
            res.send(data);
        });
    };

    // Admin page: My Server > Plugins > Connection Stats (GET /pluginadmin.ashx?pin=connectionstats)
    // Also the device tab (view=device&nodeid=...) which embeds the same page in an iframe.
    // Rendered by string replacement rather than res.render: MeshCentral points the shared Express
    // 'views' directory at the plugin of the CURRENT request, so a concurrent request from another
    // plugin could swap the template underneath an async render.
    var pageCache = null;
    var MANAGE_APIS = ['settings', 'backfill', 'restore', 'backups'];
    obj.handleAdminReq = function (req, res, user) {
        if (obj.db == null) { res.status(503).send('Connection Stats is still starting'); return; }
        var q = req.query, api = (q.api != null) ? String(q.api) : null, view = (q.view != null) ? String(q.view) : '';
        // First gate, by kind of request. The data endpoints check their own scope again (viewGuard), and
        // that second check is the one that decides what data is returned.
        var check;
        if (view == 'settings' || MANAGE_APIS.indexOf(api) >= 0) check = obj.canManageAction(user);
        else if (view == 'device') { var dctx = obj.nodeContext(q); check = dctx ? obj.canUse(user, 'view', dctx) : Promise.resolve(false); }
        else { var ctx = obj.scopeContext(q); check = (ctx.nodeid || ctx.meshid) ? obj.canUse(user, 'view', ctx) : obj.canViewAnywhere(user); }
        check.then(function (ok) {
            if (!ok) { res.status(403).send('Permission denied'); return; }
            if (api != null) { obj.handleApi(req, res, user); return; }
            if (q.file != null) { obj.serveFile(req, res); return; }
            var boot = { view: 'full', night: (q.night == '1'), nightExplicit: (q.night == '1' || q.night == '0'), version: PLUGIN_VERSION, user: user._id, isAdmin: obj.isAdmin(user) };
            if (view == 'device') { boot.view = 'device'; boot.scope = 'node:' + q.nodeid; }          // nodeid was validated above
            else if (typeof q.scope == 'string') boot.scope = obj.normScope(q.scope);
            if (view == 'settings') { boot.view = 'settings'; boot.csrf = obj.csrfToken(user); }       // token only on the page that may change things
            try {
                if (pageCache == null || obj.meshServer.args.debug) pageCache = require('fs').readFileSync(require('path').join(__dirname, 'views', 'admin.handlebars')).toString();
                // function replacers: a '$&' or "$'" inside the data must not be read as a replacement pattern
                var json = JSON.stringify(boot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
                var html = pageCache.replace('{{{bootJson}}}', function () { return json; });
                html = html.replace(/\{\{\{assetVersion\}\}\}/g, function () { return encodeURIComponent(PLUGIN_VERSION); });
                res.set({
                    'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
                    'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'self'"
                });
                res.send(html);
            } catch (e) { res.status(500).send('Connection Stats page could not be rendered'); }
        }).catch(function (e) { console.log('CONNSTATS: admin request error: ' + ((e && e.stack) || e)); try { res.status(500).send('Connection Stats request failed'); } catch (e2) { } });
    };

    // Token for the changes made from the settings page (settings, imports, uploads, the retention sweep).
    // It is bound to the user, kept secret per process, and sent in a header that a form on another site
    // cannot set.
    var CSRF_KEY = require('crypto').randomBytes(32);
    obj.csrfToken = function (user) { return require('crypto').createHmac('sha256', CSRF_KEY).update('connectionstats-manage|' + String(user && user._id)).digest('hex'); };
    obj.csrfOk = function (req, user) {
        try {
            var got = Buffer.from(String(req.headers['x-cs-csrf'] || '')), want = Buffer.from(obj.csrfToken(user));
            return got.length == want.length && require('crypto').timingSafeEqual(got, want);
        } catch (e) { return false; }
    };

    // Settings and backfill changes come as form posts from the settings page. A MeshCentral
    // administrator holding the 'manage' permission only (checked here, before anything is read or changed).
    obj.handleAdminPostReq = function (req, res, user) {
        obj.canManageAction(user).then(function (ok) {
            if (!ok) { res.sendStatus(403); return; }
            obj._handleAdminPostReq(req, res, user);
        }).catch(function (e) { console.log('CONNSTATS: admin post error: ' + ((e && e.stack) || e)); try { res.sendStatus(500); } catch (e2) { } });
    };
    obj._handleAdminPostReq = function (req, res, user) {
        if (!obj.csrfOk(req, user)) { res.status(403).json({ ok: false, error: 'Invalid request token; reload the page' }); return; }
        if (obj.db == null) { res.status(503).json({ ok: false, error: 'Connection Stats is still starting' }); return; }
        if (/^multipart\/form-data/i.test(String(req.headers['content-type'] || ''))) { obj.handleUpload(req, res); return; }
        if (req.body == null) { res.status(400).json({ ok: false, error: 'No form data' }); return; }
        var action = String(req.body.action || '');
        if (action == 'settings') {
            var parsed = null;
            try { parsed = JSON.parse(String(req.body.settings || '')); } catch (e) { res.status(400).json({ ok: false, error: 'The settings are not valid JSON.' }); return; }
            obj.saveSettings(parsed).then(function (st) { res.json({ ok: true, settings: st }); }, function (e) { res.status(500).json({ ok: false, error: 'Could not save: ' + (e.message || e) }); });
            return;
        }
        if (action == 'backfill') {
            var days = Math.min(36500, Math.max(0, Math.floor(Number(req.body.days)) || 0));
            obj.startBackfill(days);
            res.json({ ok: true, backfill: obj.backfillInfo() });
            return;
        }
        if (action == 'restore') {
            // a file from MeshCentral's backup folder, by name only (no path separators)
            var name = String(req.body.file || ''), dir = obj.backupFolder();
            if (dir == null) { res.status(400).json({ ok: false, error: 'MeshCentral has no backup folder configured' }); return; }
            if (name == '' || name != require('path').basename(name) || !RESTORE_EXT.test(name)) { res.status(400).json({ ok: false, error: 'Not a backup file name' }); return; }
            if (obj.restoreStatus != null && obj.restoreStatus.running) { res.status(409).json({ ok: false, error: 'An import is already running' }); return; }
            var full = require('path').join(dir, name);
            if (!require('fs').existsSync(full)) { res.status(404).json({ ok: false, error: 'No such file in the backup folder' }); return; }
            obj.startRestore(full, name, false);
            res.json({ ok: true, restore: obj.restoreInfo() });
            return;
        }
        if (action == 'sweep') {
            obj.db.sweepRetention(obj.settings.retentionDays).then(function (n) { res.json({ ok: true, removed: n }); }, function (e) { res.status(500).json({ ok: false, error: e.message || String(e) }); });
            return;
        }
        res.status(400).json({ ok: false, error: 'Unknown action' });
    };

    return obj;
};