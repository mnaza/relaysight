// The dashboard, as one function of its context.
//
// This file used to be a script: it awaited loadRuntime() at module scope and
// then read `brand`, `locale` and `dict` from module bindings, so importing it
// from a test fetched brand.json and failed, and none of its render functions
// could be called. Everything below is now the body of `startDashboard`, and
// those three are its parameters.
//
// Note the four `innerHTML = \`` blocks: their continuation lines, and the line
// carrying the closing backtick, sit one level out from the code around them.
// That is not an oversight. Everything between the backticks is literal content,
// including the leading whitespace, so indenting those lines changes what the
// browser receives. They were left exactly as they were when this body moved out
// of dashboard.js, and the re-indent of everything else was checked against a
// hash of the rendered page — it comes out identical.

import { brandMark, localeSelect, t } from './theme.js';
import { wireAccountModal } from './auth.js';
import { createWall } from './wall.js';

export async function startDashboard({ brand, locale, dict }) {
  document.documentElement.lang = locale;
  document.querySelector('#app-brand').appendChild(brandMark(brand));
  document.querySelector('#app-locale').appendChild(localeSelect(brand, locale));
  document.querySelectorAll('[data-i18n]').forEach(node => node.textContent = t(dict, node.dataset.i18n, node.dataset.i18n, { freeCameras: brand.freeTier?.cameras ?? 3 }));
  document.querySelectorAll('[data-i18n-placeholder]').forEach(node => node.placeholder = t(dict, node.dataset.i18nPlaceholder));

  async function tryJson(url, timeoutMs = 1400) {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json();
  }

  async function loadFleet() {
    try { return await tryJson('api/v1/fleet'); }
    catch { return await fetch('demo-fleet.json').then(r => r.json()); }
  }
  async function loadTelemetry() {
    try { return await tryJson('api/v1/cameras'); }
    catch { return []; }
  }
  async function loadEdition() {
    try { return await tryJson('api/v1/system/edition'); }
    catch {
      return {
        edition: 'commercial', plan: 'commercial-free', self_hosted: false, managed: true,
        camera_limit: Number(brand.freeTier?.cameras ?? 3), capabilities: ['plugins','ai_plugins','storage_plugins']
      };
    }
  }
  async function loadPlugins() {
    try { return await tryJson('api/v1/plugins'); }
    catch { return await fetch('demo-plugins.json').then(r => r.json()).catch(() => []); }
  }

  async function loadGateways() {
    try { return await tryJson('api/v1/gateways'); }
    catch { return []; }
  }

  async function loadSources() {
    try { return await tryJson('api/v1/sources'); }
    catch { return []; }
  }

  async function loadIncidents() {
    try { return await tryJson('api/v1/incidents'); }
    catch { return []; }
  }

  // Who can get in. A 403 means this session is not an owner, and the panel
  // stays away: showing it would be a promise the control plane then breaks.
  // The audit log, and whether anybody has edited it. A 403 means this
  // session is not an owner and the panel stays away.
  async function loadAudit() {
    try {
      const [entries, integrity] = await Promise.all([
        tryJson('api/v1/audit'),
        tryJson('api/v1/audit/verify'),
      ]);
      return { entries, integrity };
    } catch { return null; }
  }

  async function loadUsers() {
    try { return await tryJson('api/v1/users'); }
    catch { return null; }
  }

  async function loadHealth() {
    try { return await tryJson('api/v1/health?days=7'); }
    catch { return null; }
  }

  async function loadEvents() {
    try { return await tryJson('api/v1/events'); }
    catch { return []; }
  }

  let [fleet, telemetry, edition, plugins, gateways, incidents, videoSources, alerts, health, users, auditLog] = await Promise.all([loadFleet(), loadTelemetry(), loadEdition(), loadPlugins(), loadGateways(), loadIncidents(), loadSources(), loadEvents(), loadHealth(), loadUsers(), loadAudit()]);
  let telemetryById = new Map(telemetry.map(camera => [camera.camera_id, camera]));
  const isLive = fleet.source === 'live';
  const sourceTag = document.querySelector('#fleet-source');
  sourceTag.textContent = t(dict, isLive ? 'app.liveData' : 'app.demo');
  sourceTag.classList.toggle('status', isLive);

  let rows = fleet.customers.flatMap(customer => customer.sites.map(site => ({ customer, site })));
  let allCameras = rows.flatMap(row => row.site.cameras);
  // Every number on this screen is computed from what the fleet actually
  // reported. There were five hardcoded ones here -- a 99.72% uptime and four
  // invented trends like "+1 this month" -- sitting beside three real ones,
  // with nothing to tell a reader which was which. A dashboard that mixes
  // measurements with decoration cannot be used to decide anything.
  const fill = (id, key, vars) => { document.querySelector(id).textContent = t(dict, key, key, vars); };

  function paintStats() {
    const online = allCameras.filter(camera => camera.status !== 'offline').length;
    const offline = allCameras.filter(camera => camera.status === 'offline').length;
    const warning = allCameras.filter(camera => camera.status === 'warning').length;
    const throughput = allCameras.reduce((n, camera) => n + (camera.bitrate_kbps || 0), 0);

    document.querySelector('#stat-online').textContent = `${online} / ${allCameras.length}`;
    document.querySelector('#stat-alerts').textContent = String(incidents.filter(incident => !incident.ended_at).length);
    document.querySelector('#stat-sites').textContent = String(rows.length);
    document.querySelector('#stat-throughput').textContent = throughput >= 1000
      ? `${(throughput / 1000).toFixed(1)} Mbps`
      : `${throughput} kbps`;
    fill('#sub-online', 'app.stat.sub.online', { offline });
    fill('#sub-alerts', 'app.stat.sub.alerts', { warning, offline });
    fill('#sub-sites', 'app.stat.sub.sites', { customers: fleet.customers.length });
    fill('#sub-throughput', 'app.stat.sub.throughput', { cameras: allCameras.length });
    // Uptime over the week, from the rollups the fleet wrote. Every number on
    // this screen is computed; a plausible-looking constant here would be the
    // easiest lie in the product.
    const uptime = document.querySelector('#stat-uptime');
    if (uptime) {
      const percent = health?.uptime_percent;
      uptime.textContent = percent == null ? '—' : `${percent}%`;
      const covered = health?.covered_percent;
      document.querySelector('#sub-uptime').textContent = covered == null
        ? t(dict, 'app.health.none')
        : t(dict, 'app.stat.sub.uptime').replace('{covered}', covered);
    }
  }
  paintStats();

  function formatDuration(ms) {
    const minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  }

  function paintIncidents() {
    const body = document.querySelector('#incidents-body');
    body.replaceChildren();
    document.querySelector('#incidents-empty').hidden = incidents.length > 0;
    const cell = text => { const td = document.createElement('td'); td.textContent = text; return td; };
    for (const incident of incidents) {
      const row = document.createElement('tr');
      const started = new Date(incident.started_at);
      const duration = incident.ended_at
        ? formatDuration(new Date(incident.ended_at) - started)
        : t(dict, 'app.incidents.ongoing');
      row.append(
        cell(`${incident.camera_name} · ${incident.site_name || incident.site_id}`),
        cell(started.toLocaleString()),
        cell(duration),
        cell(incident.detail || '—'),
      );
      body.appendChild(row);
    }
  }
  paintIncidents();

  // What left the building, and whether it arrived. An alert nobody could
  // deliver is the case an operator has to see: silence that means nobody was
  // listening rather than nothing happened.
  function deliveryText(event) {
    // A transition recorded while its camera was flapping was never queued:
    // the flapping message went out in its place. Not the same silence as
    // "no sink registered".
    if (event.metadata?.held === 'flapping') return t(dict, 'app.alerts.held');
    if (!event.deliveries?.length) return t(dict, 'app.alerts.nosinks');
    return event.deliveries.map(delivery => {
      if (delivery.delivered_at && !delivery.declined) return `${delivery.plugin_id}: ${t(dict, 'app.alerts.delivered')}`;
      if (delivery.declined) return `${delivery.plugin_id}: ${t(dict, 'app.alerts.declined')}`;
      const state = delivery.next_attempt_at ? t(dict, 'app.alerts.retrying') : t(dict, 'app.alerts.gaveUp');
      return `${delivery.plugin_id}: ${state}${delivery.last_error ? ` — ${delivery.last_error}` : ''}`;
    }).join(' · ');
  }

  function paintAlerts() {
    const body = document.querySelector('#alerts-body');
    if (!body) return;
    body.replaceChildren();
    document.querySelector('#alerts-empty').hidden = alerts.length > 0;
    const cell = (text, className) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (className) td.className = className;
      return td;
    };
    for (const event of alerts) {
      const row = document.createElement('tr');
      row.append(
        cell(new Date(event.occurred_at).toLocaleString()),
        cell(event.title, event.severity === 'critical' ? 'alert-critical' : ''),
        cell(deliveryText(event)),
      );
      body.appendChild(row);
    }
  }
  paintAlerts();

  function paintUsers() {
    const panel = document.querySelector('#users');
    const list = document.querySelector('#users-list');
    if (!panel || !list) return;
    panel.hidden = !Array.isArray(users);
    if (panel.hidden) return;
    list.replaceChildren();
    for (const user of users) {
      const card = document.createElement('article');
      card.className = 'plugin-card';
      card.innerHTML = `
        <div class="panel-head">
          <div><strong class="user-email"></strong><div class="metric-sub user-scope"></div></div>
          <span class="health-pill user-role"></span>
        </div>`;
      card.querySelector('.user-email').textContent = user.email;
      card.querySelector('.user-role').textContent = user.role;
      const scope = [];
      if (user.customer_id) scope.push(`${t(dict, 'app.users.scopedTo')} ${user.customer_id}`);
      if (user.disabled_at) scope.push(t(dict, 'app.users.disabled'));
      card.querySelector('.user-scope').textContent = scope.join(' · ') || '—';

      const toggle = document.createElement('button');
      toggle.className = 'button small';
      toggle.textContent = t(dict, user.disabled_at ? 'app.users.enable' : 'app.users.disable');
      toggle.addEventListener('click', async () => {
        const response = await fetch(`api/v1/users/${encodeURIComponent(user.id)}`, {
          method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ disabled: !user.disabled_at }),
        }).catch(() => null);
        if (!response || !response.ok) alert(t(dict, 'app.users.failed'));
        refresh();
      });
      card.appendChild(toggle);
      list.appendChild(card);
    }
  }
  paintUsers();

  function paintAudit() {
    const panel = document.querySelector('#audit');
    const body = document.querySelector('#audit-body');
    if (!panel || !body) return;
    panel.hidden = !auditLog;
    if (panel.hidden) return;
    const { entries = [], integrity } = auditLog;
    // Whether the log has been edited is the only thing on this screen that
    // is worth reading before the rows themselves.
    const line = document.querySelector('#audit-integrity');
    if (integrity?.broken_at) {
      line.textContent = t(dict, 'app.audit.broken').replace('{row}', integrity.broken_at);
      line.className = 'metric-sub alert-critical';
    } else {
      line.textContent = t(dict, 'app.audit.intact')
        .replace('{checked}', integrity?.checked ?? 0)
        .replace('{unchained}', integrity?.unchained ?? 0);
      line.className = 'metric-sub';
    }
    body.replaceChildren();
    const cell = text => { const td = document.createElement('td'); td.textContent = text; return td; };
    for (const entry of entries) {
      const row = document.createElement('tr');
      row.append(
        cell(new Date(entry.at).toLocaleString()),
        cell(entry.actor),
        cell(entry.action),
        cell(entry.detail ? `${entry.subject} · ${entry.detail}` : entry.subject || '—'),
      );
      body.appendChild(row);
    }
  }
  paintAudit();

  document.querySelector('#user-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const data = new FormData(event.target);
    const customer = String(data.get('customerId') || '').trim();
    const response = await fetch('api/v1/users', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        email: String(data.get('email') || '').trim(),
        password: String(data.get('password') || ''),
        role: String(data.get('role') || 'viewer'),
        customer_id: customer || null,
      }),
    }).catch(() => null);
    if (!response || !response.ok) { alert(t(dict, 'app.users.failed')); return; }
    event.target.reset();
    refresh();
  });

  document.querySelector('#send-test-alert')?.addEventListener('click', async event => {
    const button = event.target;
    button.disabled = true;
    const response = await fetch('api/v1/events/test', { method: 'POST' }).catch(() => null);
    if (!response || !response.ok) alert(t(dict, 'app.alerts.testFailed'));
    button.disabled = false;
    refresh();
  });

  const planTitle = document.querySelector('#plan-title');
  const planUsage = document.querySelector('#free-usage');
  const usageWrap = document.querySelector('#usage-wrap');
  const upgradeButton = document.querySelector('#upgrade-button');
  const entitlementLimit = edition.camera_limit == null ? 0 : Number(edition.camera_limit);
  const isCommunity = edition.edition === 'community';
  const isCommercialPaid = edition.edition === 'commercial' && edition.camera_limit == null;
  document.body.classList.toggle('edition-community', isCommunity);
  if (isCommunity) {
    planTitle.textContent = t(dict, 'app.communityPlan');
    planUsage.textContent = t(dict, 'app.communityUnlimited');
    usageWrap.hidden = true;
    upgradeButton.hidden = true;
  } else if (isCommercialPaid) {
    planTitle.textContent = t(dict, 'app.commercialPlan');
    planUsage.textContent = t(dict, 'app.commercialUnlimited');
    usageWrap.hidden = true;
    upgradeButton.hidden = true;
  } else {
    const freeLimit = entitlementLimit || Number(brand.freeTier?.cameras ?? 3);
    const freeUsed = Math.min(allCameras.length, freeLimit);
    planTitle.textContent = t(dict, 'app.freePlan');
    planUsage.textContent = t(dict, 'app.freeUsage', 'app.freeUsage', { used: freeUsed, freeCameras: freeLimit });
    document.querySelector('#free-usage-bar').style.width = `${freeLimit > 0 ? Math.min(100, (freeUsed / freeLimit) * 100) : 0}%`;
    // The marketing page is a separate deployment now, so this cannot be a
    // relative link. Only the hosted free plan ever reaches here — Community
    // and paid both hide the button above — but a dead link is still a bug.
    upgradeButton.addEventListener('click', () => { location.href = brand.pricingUrl || '/'; });
  }
  const limitNote = document.querySelector('#enrollment-limit-note');
  if (limitNote) {
    limitNote.textContent = isCommunity ? t(dict, 'app.onboarding.communityLimit')
      : isCommercialPaid ? t(dict, 'app.onboarding.commercialUnlimited')
      : t(dict, 'app.onboarding.freeLimit', 'app.onboarding.freeLimit', { freeCameras: entitlementLimit || Number(brand.freeTier?.cameras ?? 3) });
  }

  const body = document.querySelector('#fleet-body');
  // Kept rather than read back out of the input: see render() below.
  let currentFilter = '';
  function siteStatus(cameras) {
    if (cameras.some(camera => camera.status === 'offline')) return 'offline';
    if (cameras.some(camera => camera.status === 'warning')) return 'warning';
    return 'healthy';
  }
  function fmt(value, suffix = '') { return value == null ? '—' : `${typeof value === 'number' ? Math.round(value * 10) / 10 : value}${suffix}`; }
  function escapeHtml(value) { return String(value ?? '').replace(/[&<>'"]/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[char])); }

  function storagePluginId() {
    return plugins.find(plugin => plugin.reachable && plugin.manifest?.capabilities?.includes('storage_blob'))?.manifest?.id || null;
  }
  function aiPluginId() {
    return plugins.find(plugin => plugin.reachable && plugin.manifest?.capabilities?.includes('ai_analyze'))?.manifest?.id || null;
  }

  async function pollCommand(commandId, statusNode, labels = {}) {
    // Most callers have one node to write progress into. The wall has one per
    // tile and no node to hand over, so a function is allowed here too.
    const say = typeof statusNode === 'function' ? statusNode : text => { statusNode.textContent = text; };
    for (let attempt = 0; attempt < 70; attempt += 1) {
      const view = await tryJson(`api/v1/commands/${encodeURIComponent(commandId)}`, 3500);
      if (view.status === 'succeeded') return view.result;
      if (view.status === 'failed') throw new Error(view.result?.error || t(dict, labels.failed || 'app.command.failed'));
      say(view.status === 'queued' ? t(dict, labels.queued || 'app.command.queued') : t(dict, labels.running || 'app.command.running'));
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error(t(dict, labels.timeout || 'app.command.timeout'));
  }


  let activeLivePeer = null;
  const activeAiSnapshotUrls = new Set();

  function closeActiveLive() {
    if (activeLivePeer) {
      try { activeLivePeer.close(); } catch {}
      activeLivePeer = null;
    }
    const player = document.querySelector('#live-player');
    if (player) { player.srcObject = null; player.hidden = true; }
  }

  async function waitIceComplete(peer, timeoutMs = 12000) {
    if (peer.iceGatheringState === 'complete') return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error(t(dict,'app.live.iceTimeout'))); }, timeoutMs);
      const changed = () => { if (peer.iceGatheringState === 'complete') { cleanup(); resolve(); } };
      const cleanup = () => { clearTimeout(timer); peer.removeEventListener('icegatheringstatechange', changed); };
      peer.addEventListener('icegatheringstatechange', changed);
    });
  }

  // How far back "save the last minutes" reaches. The gateway hands over what
  // its ring still holds, which may be less.
  const CLIP_SECONDS = 300;

  // How a camera is recorded. A window is optional: continuous with no window
  // fills the ring for clipping and keeps nothing on its own.
  function minutesOf(value) {
    const [hours, minutes] = String(value || '').split(':');
    if (hours === undefined || minutes === undefined || hours === '') return null;
    return Number(hours) * 60 + Number(minutes);
  }
  function timeOf(minutes) {
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  }

  async function loadPolicy(cameraId, form, status) {
    const policy = await tryJson(`api/v1/cameras/${encodeURIComponent(cameraId)}/recording-policy`, 3500);
    if (!policy) return;
    form.querySelector('[name="mode"]').value = policy.mode || 'off';
    form.querySelector('[name="retention"]').value = policy.retention_days ?? 0;
    const schedule = (policy.keep || []).find(rule => rule.type === 'schedule');
    if (schedule) {
      form.querySelector('[name="from"]').value = timeOf(schedule.from_minute);
      form.querySelector('[name="to"]').value = timeOf(schedule.to_minute);
      for (const day of form.querySelectorAll('[name="day"]')) {
        day.checked = schedule.days === 0 || (schedule.days & (1 << Number(day.value))) !== 0;
      }
    }
    status.textContent = '';
  }

  async function savePolicy(cameraId, form, status) {
    const data = new FormData(form);
    const from = minutesOf(data.get('from'));
    const to = minutesOf(data.get('to'));
    const days = [...form.querySelectorAll('[name="day"]:checked')]
      .reduce((mask, day) => mask | (1 << Number(day.value)), 0);
    const keep = from === null || to === null || from === to
      ? []
      : [{ type: 'schedule', days: days === 0b0111_1111 ? 0 : days, from_minute: from, to_minute: to }];
    const payload = {
      mode: String(data.get('mode') || 'off'),
      retention_days: Number(data.get('retention') || 0),
      keep,
    };
    status.textContent = t(dict, 'app.policy.saving');
    const response = await fetch(`api/v1/cameras/${encodeURIComponent(cameraId)}/recording-policy`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
    }).catch(() => null);
    status.textContent = response && response.ok
      ? t(dict, 'app.policy.saved')
      : t(dict, 'app.policy.failed');
  }

  // One recording command, one camera. A camera's own card drives this, and so
  // does the wall, which calls it once per tile — so the duration, the segment
  // length and the clip window are decided in one place rather than per button.
  async function sendCameraCommand(cameraId, path, payload, say) {
    say(t(dict, 'app.archive.queued'));
    const response = await fetch(`api/v1/cameras/${encodeURIComponent(cameraId)}/${path}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const accepted = await response.json();
    await pollCommand(accepted.command_id, say);
    say(t(dict, 'app.archive.ready'));
  }

  function recordNow(cameraId, say) {
    return sendCameraCommand(cameraId, 'recordings',
      { duration_seconds: 10, segment_seconds: 2, storage_plugin_id: storagePluginId() }, say);
  }

  function saveClip(cameraId, say) {
    return sendCameraCommand(cameraId, 'clips',
      { seconds: CLIP_SECONDS, storage_plugin_id: storagePluginId() }, say);
  }

  // One live session, negotiated. Everything in here used to be the body of
  // startLive, which wrote straight into the modal's own player and kept the
  // single peer in a module variable — so a second player was impossible. The
  // caller now owns the peer: whoever opens it closes it.
  //
  // `onPeer` fires as soon as the peer exists, before the slow part. A caller
  // that gives up mid-negotiation needs the handle by then or it leaks a peer
  // that connects to nobody.
  async function openLivePeer(cameraId, { onStatus = () => {}, onTrack = () => {}, onStateChange, onPeer, sessionSeconds = 300 } = {}) {
    onStatus(t(dict, 'app.live.connecting'));
    const rtc = await tryJson('api/v1/rtc/config', 3500);
    const iceServers = (rtc.ice_servers || []).map(server => ({
      urls: server.urls, username: server.username || '', credential: server.credential || '',
    }));
    const peer = new RTCPeerConnection({iceServers});
    onPeer?.(peer);
    try {
      peer.addTransceiver('video', {direction:'recvonly'});
      peer.addEventListener('track', event => {
        onTrack(event.streams?.[0] || new MediaStream([event.track]));
      });
      if (onStateChange) {
        peer.addEventListener('connectionstatechange', () => onStateChange(peer.connectionState));
      }
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await waitIceComplete(peer);
      const local = peer.localDescription;
      // A browser that gathered no candidates has offered no path for the
      // video to take, and the gateway can only wait twenty seconds and give
      // up — which from here looks like loading forever. Say so instead.
      if (!/^a=candidate/m.test(local.sdp)) throw new Error(t(dict,'app.live.noCandidates'));
      const response = await fetch(`api/v1/cameras/${encodeURIComponent(cameraId)}/live`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({offer_sdp:local.sdp, offer_type:local.type, session_seconds:sessionSeconds}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const accepted = await response.json();
      const result = await pollCommand(accepted.command_id, onStatus, {
        queued:'app.live.queued', running:'app.live.starting', failed:'app.live.failed', timeout:'app.live.timeout',
      });
      if (!result?.live?.sdp) throw new Error(t(dict,'app.live.noAnswer'));
      await peer.setRemoteDescription({type:result.live.sdp_type || 'answer', sdp:result.live.sdp});
      onStatus(t(dict,'app.live.negotiating'));
      return peer;
    } catch (error) {
      try { peer.close(); } catch { /* never negotiated */ }
      throw error;
    }
  }

  async function startLive(cameraId) {
    closeActiveLive();
    const player = document.querySelector('#live-player');
    const status = document.querySelector('#live-player-status');
    status.hidden = false;
    const say = text => { status.hidden = false; status.textContent = text; };
    try {
      await openLivePeer(cameraId, {
        onStatus: say,
        onPeer: peer => { activeLivePeer = peer; },
        onTrack: stream => {
          player.srcObject = stream;
          player.hidden = false; status.hidden = true;
          player.play().catch(() => {});
        },
        onStateChange: state => {
          if (['failed','disconnected','closed'].includes(state)) {
            say(t(dict, state === 'failed' ? 'app.live.failed' : 'app.live.disconnected'));
          }
        },
      });
    } catch (error) {
      closeActiveLive();
      say(`${t(dict,'app.live.failed')}: ${error.message}`);
    }
  }

  async function browserSignedDownload(object) {
    const response = await fetch(`api/v1/plugins/${encodeURIComponent(object.storage_plugin_id)}/storage/downloads`, {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        context:{camera_id:null}, object_ref:object.object_ref, expires_seconds:300, audience:'browser',
      }),
    });
    if (!response.ok) throw new Error(`storage HTTP ${response.status}`);
    return response.json();
  }

  async function renderAnalysis(cameraId, host, result) {
    const analysis = result?.analysis;
    if (!analysis) throw new Error(t(dict,'app.ai.noResult'));
    const transfer = await browserSignedDownload(analysis.snapshot);
    const snapshotResponse = await fetch(transfer.url, {headers:transfer.headers || {}});
    if (!snapshotResponse.ok) throw new Error(`snapshot HTTP ${snapshotResponse.status}`);
    const snapshotUrl = URL.createObjectURL(await snapshotResponse.blob());
    activeAiSnapshotUrls.add(snapshotUrl);
    const mode = analysis.metadata?.mode;
    const detections = analysis.detections || [];
    host.innerHTML = `
    <div class="ai-result-head"><strong>${escapeHtml(t(dict,'app.ai.result'))}</strong><small>${escapeHtml(analysis.model || analysis.ai_plugin_id || '')}</small></div>
    ${mode === 'simulated' ? `<div class="ai-simulated">${escapeHtml(t(dict,'app.ai.simulated'))}</div>` : ''}
    <div class="ai-frame"><img alt="AI snapshot" src="${escapeHtml(snapshotUrl)}" />
      ${detections.map(detection => detection.bbox ? `<div class="bbox" style="left:${Math.max(0,detection.bbox.x)*100}%;top:${Math.max(0,detection.bbox.y)*100}%;width:${Math.max(0,detection.bbox.width)*100}%;height:${Math.max(0,detection.bbox.height)*100}%"><span>${escapeHtml(detection.label)} ${Math.round((detection.confidence || 0)*100)}%</span></div>` : '').join('')}
    </div>
    <div class="ai-detections">${detections.length ? detections.map(d => `<span>${escapeHtml(d.label)} · ${Math.round((d.confidence || 0)*100)}%</span>`).join('') : escapeHtml(t(dict,'app.ai.empty'))}</div>`;
  }

  async function analyzeCamera(cameraId, button, status, host) {
    const ai = aiPluginId(); const storage = storagePluginId();
    if (!ai) { status.textContent = t(dict,'app.ai.pluginMissing'); return; }
    if (!storage) { status.textContent = t(dict,'app.archive.storageMissing'); return; }
    button.disabled = true; status.textContent = t(dict,'app.ai.queued');
    try {
      const response = await fetch(`api/v1/cameras/${encodeURIComponent(cameraId)}/analyze`, {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ai_plugin_id:ai, storage_plugin_id:storage, tasks:['person','vehicle']}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const accepted = await response.json();
      const result = await pollCommand(accepted.command_id, status, {
        queued:'app.ai.queued', running:'app.ai.running', failed:'app.ai.failed', timeout:'app.ai.timeout',
      });
      status.textContent = t(dict,'app.ai.ready');
      await renderAnalysis(cameraId, host, result);
    } catch (error) {
      status.textContent = `${t(dict,'app.ai.failed')}: ${error.message}`;
    } finally { button.disabled = false; }
  }

  async function loadCameraTimeline(cameraId, container) {
    container.replaceChildren();
    const title = document.createElement('div');
    title.className = 'timeline-head';
    title.innerHTML = `<strong>${escapeHtml(t(dict,'app.archive.timeline'))}</strong>`;
    container.appendChild(title);
    const list = document.createElement('div');
    list.className = 'timeline-list';
    container.appendChild(list);
    if (!isLive) {
      list.innerHTML = `<small>${escapeHtml(t(dict,'app.archive.liveRequired'))}</small>`;
      return;
    }
    try {
      const timeline = await tryJson(`api/v1/cameras/${encodeURIComponent(cameraId)}/recordings`, 3500);
      if (!timeline.recordings?.length) {
        list.innerHTML = `<small>${escapeHtml(t(dict,'app.archive.empty'))}</small>`;
        return;
      }
      for (const recording of timeline.recordings) {
        const durationMs = Math.max(0, new Date(recording.ended_at) - new Date(recording.started_at));
        const row = document.createElement('div');
        row.className = 'timeline-row';
        const when = new Date(recording.started_at).toLocaleString(locale, {dateStyle:'short', timeStyle:'medium'});
        row.innerHTML = `<div><strong>${escapeHtml(when)}</strong><small>${escapeHtml(recording.codec)} · ${recording.width}×${recording.height}</small></div><small>${escapeHtml(t(dict,'app.archive.duration','app.archive.duration',{seconds:(durationMs/1000).toFixed(1),segments:recording.segments?.length || 0}))}</small><button class="button small" data-play>${escapeHtml(t(dict,'app.archive.play'))}</button>`;
        row.querySelector('[data-play]').addEventListener('click', () => playRecording(recording.recording_id));
        list.appendChild(row);
      }
    } catch (error) {
      list.innerHTML = `<small>${escapeHtml(error.message)}</small>`;
    }
  }

  async function appendBuffer(sourceBuffer, bytes) {
    await new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const failed = () => { cleanup(); reject(new Error('MediaSource append failed')); };
      const cleanup = () => {
        sourceBuffer.removeEventListener('updateend', done);
        sourceBuffer.removeEventListener('error', failed);
      };
      sourceBuffer.addEventListener('updateend', done, {once:true});
      sourceBuffer.addEventListener('error', failed, {once:true});
      try { sourceBuffer.appendBuffer(bytes); } catch (error) { cleanup(); reject(error); }
    });
  }

  function removeBuffer(sourceBuffer, from, to) {
    return new Promise((resolve, reject) => {
      const done = () => { sourceBuffer.removeEventListener('error', failed); resolve(); };
      const failed = () => { sourceBuffer.removeEventListener('updateend', done); reject(new Error('MediaSource remove failed')); };
      sourceBuffer.addEventListener('updateend', done, {once:true});
      sourceBuffer.addEventListener('error', failed, {once:true});
      try { sourceBuffer.remove(from, to); } catch (error) {
        sourceBuffer.removeEventListener('updateend', done);
        sourceBuffer.removeEventListener('error', failed);
        reject(error);
      }
    });
  }

  /// Append, making room when the browser's buffer is full: drop what has
  /// already been watched (keeping ten seconds to step back into), or wait for
  /// playback to move on when nothing has been watched yet.
  async function appendWithin(video, sourceBuffer, bytes) {
    for (;;) {
      try {
        return await appendBuffer(sourceBuffer, bytes);
      } catch (error) {
        if (error?.name !== 'QuotaExceededError') throw error;
        const from = video.buffered.length ? video.buffered.start(0) : 0;
        const to = video.currentTime - 10;
        if (to > from) await removeBuffer(sourceBuffer, from, to);
        else await new Promise(resolve => video.addEventListener('timeupdate', resolve, {once:true}));
      }
    }
  }

  async function fetchMediaBytes(url, headers = {}) {
    const response = await fetch(url, {headers});
    if (!response.ok) throw new Error(`storage HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  let activeArchiveObjectUrl = null;
  async function playRecording(recordingId) {
    const video = document.querySelector('#archive-player');
    const status = document.querySelector('#archive-player-status');
    status.hidden = false;
    status.textContent = t(dict,'app.archive.loading');
    video.hidden = true;
    let objectUrl = null;
    try {
      const manifest = await tryJson(`api/v1/recordings/${encodeURIComponent(recordingId)}/playback`, 6000);
      if (!('MediaSource' in window) || !MediaSource.isTypeSupported(manifest.mime_type)) {
        throw new Error(t(dict,'app.archive.unsupported'));
      }
      if (activeArchiveObjectUrl) {
        URL.revokeObjectURL(activeArchiveObjectUrl);
        activeArchiveObjectUrl = null;
      }
      const mediaSource = new MediaSource();
      objectUrl = URL.createObjectURL(mediaSource);
      activeArchiveObjectUrl = objectUrl;
      video.src = objectUrl;
      await new Promise((resolve, reject) => {
        mediaSource.addEventListener('sourceopen', resolve, {once:true});
        mediaSource.addEventListener('error', reject, {once:true});
      });
      const sourceBuffer = mediaSource.addSourceBuffer(manifest.mime_type);
      // A clip cut from a gateway's ring keeps the decode times of the
      // session it was recorded in, so its video can start minutes in, and
      // the viewer's clock would read 9:32 on a ten-second clip. In
      // 'sequence' mode the browser lays the segments end to end from zero,
      // whatever their times say — and a gap inside a clip no longer stalls
      // playback at its edge.
      sourceBuffer.mode = 'sequence';
      await appendBuffer(sourceBuffer, await fetchMediaBytes(manifest.init_url, manifest.init_headers));
      // Play as soon as there is something to play, and keep appending behind
      // it: ten minutes at 3 Mbit/s is more than a browser will buffer at once
      // (Firefox refused the 81st of 126 segments).
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        // Where the video starts, which is zero in 'sequence' mode; kept so a
        // browser that lays the first segment down elsewhere is not left
        // waiting at zero for video that never comes.
        if (video.buffered.length) video.currentTime = video.buffered.start(0);
        status.hidden = true;
        video.hidden = false;
        video.play().catch(() => {});
      };
      for (const segment of manifest.segments) {
        // Another recording was opened: this one is no longer wanted.
        if (activeArchiveObjectUrl !== objectUrl) return;
        await appendWithin(video, sourceBuffer, await fetchMediaBytes(segment.url, segment.headers));
        start();
      }
      if (mediaSource.readyState === 'open') mediaSource.endOfStream();
      start();
    } catch (error) {
      // A recording left for another fails once its MediaSource is detached;
      // the status line belongs to the one being watched now.
      if (objectUrl && activeArchiveObjectUrl !== objectUrl) return;
      status.hidden = false;
      status.textContent = `${t(dict,'app.archive.playError')}: ${error.message}`;
    }
  }

  function openSiteTelemetry(site) {
    const list = document.querySelector('#camera-telemetry-list');
    list.replaceChildren();
    const player = document.querySelector('#archive-player');
    player.pause(); player.removeAttribute('src'); player.load(); player.hidden = true;
    if (activeArchiveObjectUrl) { URL.revokeObjectURL(activeArchiveObjectUrl); activeArchiveObjectUrl = null; }
    const playerStatus = document.querySelector('#archive-player-status');
    playerStatus.hidden = false; playerStatus.textContent = t(dict,'app.archive.playerHint');
    for (const summary of site.cameras) {
      const camera = telemetryById.get(summary.id) || summary;
      const status = camera.status || 'warning';
      const item = document.createElement('article');
      item.className = 'telemetry-camera';
      item.innerHTML = `
      <div class="telemetry-camera-head"><div class="telemetry-camera-name">${escapeHtml(camera.name)}</div><span class="health-pill ${escapeHtml(status)}">${escapeHtml(t(dict, `app.${status}`))}</span></div>
      <div class="telemetry-grid">
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.fps'))}</span><strong>${fmt(camera.fps)}</strong></div>
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.bitrate'))}</span><strong>${fmt(camera.bitrate_kbps,' kbps')}</strong></div>
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.codec'))}</span><strong>${escapeHtml(camera.codec || '—')}</strong></div>
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.resolution'))}</span><strong>${camera.width && camera.height ? `${camera.width}×${camera.height}` : '—'}</strong></div>
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.loss'))}</span><strong>${fmt(camera.packet_loss)}</strong></div>
        <div class="telemetry-metric"><span>${escapeHtml(t(dict,'app.telemetry.reconnects'))}</span><strong>${fmt(camera.reconnects)}</strong></div>
      </div>
      ${camera.last_error ? `<div class="telemetry-error">${escapeHtml(t(dict,'app.telemetry.error'))}: ${escapeHtml(camera.last_error)}</div>` : ''}
      <div class="camera-actions"><button class="button small primary" data-live-camera>${escapeHtml(t(dict,'app.live.start'))}</button><button class="button small" data-analyze>${escapeHtml(t(dict,'app.ai.analyze'))}</button><button class="button small" data-record>${escapeHtml(t(dict,'app.archive.record10'))}</button><button class="button small" data-save-clip>${escapeHtml(t(dict,'app.archive.saveLast'))}</button><button class="button small" data-open-device>${escapeHtml(t(dict,'app.tunnel.open'))}</button></div>
      <form class="policy-form" data-policy-form>
        <label class="field"><span>${escapeHtml(t(dict,'app.policy.mode'))}</span><select name="mode">
          <option value="off">${escapeHtml(t(dict,'app.policy.off'))}</option>
          <option value="continuous">${escapeHtml(t(dict,'app.policy.continuous'))}</option>
        </select></label>
        <label class="field"><span>${escapeHtml(t(dict,'app.policy.from'))}</span><input name="from" type="time" /></label>
        <label class="field"><span>${escapeHtml(t(dict,'app.policy.to'))}</span><input name="to" type="time" /></label>
        <label class="field"><span>${escapeHtml(t(dict,'app.policy.retention'))}</span><input name="retention" type="number" min="0" max="3650" value="0" /></label>
        <div class="policy-days">${[0,1,2,3,4,5,6].map(day => `<label><input type="checkbox" name="day" value="${day}" />${escapeHtml(t(dict,`app.policy.day${day}`))}</label>`).join('')}</div>
        <button class="button small" type="submit">${escapeHtml(t(dict,'app.policy.save'))}</button>
        <span class="metric-sub" data-policy-status></span>
      </form>
      <div class="metric-sub" data-camera-health></div>
      <div class="recording-status" data-record-status></div>
      <div class="ai-result" data-ai-result hidden></div>
      <div class="timeline" data-timeline></div>`;
      const liveButton = item.querySelector('[data-live-camera]');
      const analyzeButton = item.querySelector('[data-analyze]');
      const recordButton = item.querySelector('[data-record]');
      const clipButton = item.querySelector('[data-save-clip]');
      const deviceButton = item.querySelector('[data-open-device]');
      const recordStatus = item.querySelector('[data-record-status]');
      const aiResult = item.querySelector('[data-ai-result]');
      const timeline = item.querySelector('[data-timeline]');
      const cameraId = camera.camera_id || camera.id;
      liveButton.disabled = !isLive;
      analyzeButton.disabled = !isLive;
      liveButton.addEventListener('click', () => startLive(cameraId));
      analyzeButton.addEventListener('click', async () => { aiResult.hidden = false; await analyzeCamera(cameraId, analyzeButton, recordStatus, aiResult); });
      if (!isLive) {
        recordButton.disabled = true;
        clipButton.disabled = true;
        recordStatus.textContent = t(dict,'app.archive.liveRequired');
      } else if (!storagePluginId()) {
        recordButton.disabled = true;
        clipButton.disabled = true;
        recordStatus.textContent = t(dict,'app.archive.storageMissing');
      } else {
        // What already happened, out of the gateway's ring buffer. It answers
        // with what it still holds, which may be less than asked for.
        clipButton.addEventListener('click', async () => {
          clipButton.disabled = true;
          const say = text => { recordStatus.textContent = text; };
          try {
            await saveClip(cameraId, say);
            await loadCameraTimeline(cameraId, timeline);
          } catch (error) {
            say(`${t(dict,'app.archive.failed')}: ${error.message}`);
          } finally { clipButton.disabled = false; }
        });
        recordButton.addEventListener('click', async () => {
          recordButton.disabled = true;
          const say = text => { recordStatus.textContent = text; };
          try {
            await recordNow(cameraId, say);
            await loadCameraTimeline(cameraId, timeline);
          } catch (error) {
            say(`${t(dict,'app.archive.failed')}: ${error.message}`);
          } finally { recordButton.disabled = false; }
        });
      }
      // The device's own web page, through the gateway. The host comes from
      // what the camera reported: the control plane refuses anything else,
      // and offering a box to type an address into would only invite it.
      const deviceHost = (() => {
        const endpoint = camera.rtsp_endpoint || '';
        const authority = endpoint.split('://')[1]?.split(/[/?]/)[0] || '';
        const hostOnly = authority.split('@').pop() || '';
        return hostOnly.replace(/:\d+$/, '');
      })();
      if (!deviceHost) {
        deviceButton.disabled = true;
        deviceButton.title = t(dict, 'app.tunnel.noAddress');
      } else {
        deviceButton.addEventListener('click', async () => {
          deviceButton.disabled = true;
          const response = await fetch(
            `api/v1/gateways/${encodeURIComponent(camera.gateway_id)}/tunnel`,
            { method: 'POST', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({ host: deviceHost, port: 80, minutes: 10 }) },
          ).catch(() => null);
          deviceButton.disabled = false;
          if (!response || !response.ok) { alert(t(dict, 'app.tunnel.refused')); return; }
          const session = await response.json();
          // A new tab, because a device's own page is somebody else's HTML
          // and does not belong inside this one.
          window.open(`api/v1/tunnels/${encodeURIComponent(session.id)}/`, '_blank', 'noopener');
        });
      }

      // How this camera's week went, out of the same rollups the overview
      // uses. A camera nobody heard from says so rather than showing 100%.
      const healthNode = item.querySelector('[data-camera-health]');
      healthNode.textContent = t(dict, 'app.health.loading');
      tryJson(`api/v1/cameras/${encodeURIComponent(cameraId)}/health?days=7`, 4000)
        .then(week => {
          healthNode.textContent = week?.uptime_percent == null
            ? t(dict, 'app.health.none')
            : t(dict, 'app.health.week')
                .replace('{uptime}', week.uptime_percent)
                .replace('{reconnects}', week.reconnects ?? 0)
                .replace('{covered}', week.covered_percent ?? 0);
        })
        .catch(() => { healthNode.textContent = t(dict, 'app.health.none'); });

      const policyForm = item.querySelector('[data-policy-form]');
      const policyStatus = item.querySelector('[data-policy-status]');
      loadPolicy(cameraId, policyForm, policyStatus);
      policyForm.addEventListener('submit', async event => {
        event.preventDefault();
        await savePolicy(cameraId, policyForm, policyStatus);
      });
      list.appendChild(item);
      loadCameraTimeline(cameraId, timeline);
    }
    openModal('#live-modal');
  }

  function render(filter = '') {
    const query = filter.trim().toLowerCase();
    body.replaceChildren();
    rows
      .filter(({ customer, site }) => !query || `${customer.name} ${site.name} ${site.city} ${site.cameras.map(c => c.name).join(' ')}`.toLowerCase().includes(query))
      .forEach(({ customer, site }) => {
        const status = siteStatus(site.cameras);
        const healthyCount = site.cameras.filter(c => c.status === 'healthy').length;
        const row = document.createElement('tr');
        const activity = site.cameras.map(c => new Date(c.last_seen)).sort((a,b) => b-a)[0] || new Date();
        row.innerHTML = `
        <td><div class="site-main"></div><div class="site-sub"></div></td>
        <td><span class="health-pill ${status}"></span></td>
        <td><strong>${healthyCount} / ${site.cameras.length}</strong><div class="metric-sub">${site.cameras.reduce((n,c) => n + (c.bitrate_kbps || 0), 0)} kbps</div></td>
        <td><span>${activity.toLocaleTimeString(locale, {hour:'2-digit',minute:'2-digit'})}</span><div class="metric-sub city-sub"></div></td>
        <td><button class="button small" data-live></button></td>`;
        row.querySelector('.site-main').textContent = site.name;
        row.querySelector('.site-sub').textContent = customer.name;
        row.querySelector('.city-sub').textContent = site.city;
        row.querySelector('.health-pill').textContent = t(dict, `app.${status}`);
        row.querySelector('[data-live]').textContent = t(dict, 'app.inspect');
        row.querySelector('[data-live]').addEventListener('click', () => openSiteTelemetry(site));
        body.appendChild(row);
      });
  }
  // The search box is the one piece of state a refresh must not stamp on, so
  // the current filter is kept rather than read back out of the input.
  render();
  document.querySelector('#fleet-search').addEventListener('input', event => {
    currentFilter = event.target.value;
    render(currentFilter);
    wall.repaint();
  });

  // Poll, because a dashboard that only tells the truth at page load is a
  // screenshot. Three rules, each for a reason that showed up in use:
  //
  //   - Skip while a modal is open. Repainting the fleet under someone who is
  //     reading a camera's telemetry or filling in the enrollment form is worse
  //     than showing them a number a few seconds old.
  //   - Skip ticks while the tab is hidden. Nobody is reading it, and a wall
  //     display left open for a week should not spend a week polling in the
  //     background. That test is on the tick rather than inside refresh().
  //   - A failed poll changes nothing. The old data stays on screen and the next
  //     tick tries again; blanking the fleet because one request timed out would
  //     turn a blip into an apparent outage.
  const REFRESH_MS = 5000;

  async function refresh() {
    // The modal guard lives here because it protects whoever is reading the
    // page, whatever caused the refresh. Whether the tab is worth polling at
    // all is a question about the tick, not about this function, so it is
    // asked below — an explicit refresh() should refresh.
    if (document.querySelector('.modal-backdrop.open')) return;
    let next;
    try {
      next = await Promise.all([loadFleet(), loadTelemetry(), loadGateways(), loadIncidents(), loadSources(), loadEvents(), loadHealth(), loadUsers(), loadAudit()]);
    } catch {
      return;
    }
    [fleet, telemetry, gateways, incidents, videoSources, alerts, health, users, auditLog] = next;
    telemetryById = new Map(telemetry.map(camera => [camera.camera_id, camera]));
    rows = fleet.customers.flatMap(customer => customer.sites.map(site => ({ customer, site })));
    allCameras = rows.flatMap(row => row.site.cameras);
    paintStats();
    paintIncidents();
    paintAlerts();
    paintUsers();
    paintAudit();
    render(currentFilter);
    wall.repaint();
    renderGateways();
    renderSources();
    markUpdated();
  }

  function markUpdated() {
    const stamp = new Date().toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    sourceTag.textContent = `${t(dict, isLive ? 'app.liveData' : 'app.demo')} · ${stamp}`;
  }
  markUpdated();

  const timer = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  // Node keeps a process alive for as long as an interval is pending, so a test
  // that starts the dashboard would hang on exit. `unref` releases that hold
  // without changing when the timer fires. Browsers return a plain number from
  // setInterval and have no unref, hence the optional calls.
  timer?.unref?.();
  // A tab coming back to the front should not wait out the rest of the interval.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

  function capabilityLabel(capability) {
    const key = {
      ai_analyze: 'app.plugins.cap.ai', storage_blob: 'app.plugins.cap.storage', event_sink: 'app.plugins.cap.events',
    }[capability];
    return key ? t(dict, key) : capability;
  }
  // The gateway is the thing that can take a whole site down, and until now it
  // was the one part of the fleet with no view. /api/v1/gateways has been
  // reporting uptime, version and per-status camera counts the whole time.
  function renderGateways() {
    const grid = document.querySelector('#gateways-grid');
    grid.replaceChildren();
    if (!Array.isArray(gateways) || gateways.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'metric-sub';
      empty.textContent = t(dict, 'app.gateways.none');
      grid.appendChild(empty);
      return;
    }
    for (const gateway of gateways) {
      const hb = gateway.heartbeat;
      const healthy = Number(hb?.healthy_cameras || 0);
      const warn = Number(hb?.warning_cameras || 0);
      const off = Number(hb?.offline_cameras || 0);
      const revoked = Boolean(gateway.revoked_at);
      // Revoked outranks everything; a silent gateway is offline; a loud one
      // is only as healthy as what it reports about.
      const status = revoked ? 'offline'
        : !gateway.online ? 'offline'
        : off > 0 ? 'offline' : warn > 0 ? 'warning' : 'healthy';
      const card = document.createElement('article');
      card.className = 'plugin-card';
      card.innerHTML = `
        <div class="panel-head">
          <div><strong class="gw-name"></strong><div class="metric-sub gw-site"></div></div>
          <span class="health-pill ${status}"></span>
        </div>
        <div class="telemetry-grid">
          <div class="telemetry-metric"><span class="gw-l-uptime"></span><strong class="gw-uptime"></strong></div>
          <div class="telemetry-metric"><span class="gw-l-cameras"></span><strong class="gw-cameras"></strong></div>
          <div class="telemetry-metric"><span class="gw-l-version"></span><strong class="gw-version"></strong></div>
          <div class="telemetry-metric"><span class="gw-l-seen"></span><strong class="gw-seen"></strong></div>
        </div>`;
      const set = (sel, value) => { card.querySelector(sel).textContent = value; };
      set('.gw-name', gateway.hostname || gateway.gateway_id);
      set('.gw-site', gateway.site_name || gateway.site_id || '');
      set('.health-pill', revoked ? t(dict, 'app.gateways.revoked') : t(dict, `app.${status}`));
      set('.gw-l-uptime', t(dict, 'app.gateways.uptime'));
      set('.gw-l-cameras', t(dict, 'app.gateways.cameras'));
      set('.gw-l-version', t(dict, 'app.gateways.version'));
      set('.gw-l-seen', t(dict, 'app.gateways.lastSeen'));
      set('.gw-uptime', hb ? formatUptime(hb.uptime_seconds) : '—');
      set('.gw-cameras', hb ? `${healthy} / ${healthy + warn + off}` : '—');
      set('.gw-version', gateway.version || '—');
      set('.gw-seen', gateway.last_seen ? new Date(gateway.last_seen).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) : '—');
      if (gateway.enrolled && !revoked) {
        const revoke = document.createElement('button');
        revoke.className = 'button small gw-revoke';
        revoke.textContent = t(dict, 'app.gateways.revoke');
        revoke.addEventListener('click', async () => {
          if (!confirm(t(dict, 'app.gateways.revokeConfirm'))) return;
          const response = await fetch(`api/v1/gateways/${encodeURIComponent(gateway.gateway_id)}/revoke`, { method: 'POST' }).catch(() => null);
          if (!response || !response.ok) alert(t(dict, 'app.gateways.revokeFailed'));
          refresh();
        });
        card.appendChild(revoke);
      }
      if (revoked) {
        // The only way to clear a revoked gateway's cameras out of the roster.
        // Nothing is lost: a gateway reporting them again brings them back.
        const retire = document.createElement('button');
        retire.className = 'button small gw-retire';
        retire.textContent = t(dict, 'app.gateways.retireCameras');
        retire.addEventListener('click', async () => {
          if (!confirm(t(dict, 'app.gateways.retireConfirm'))) return;
          const response = await fetch(`api/v1/gateways/${encodeURIComponent(gateway.gateway_id)}/cameras/retire`, { method: 'POST' }).catch(() => null);
          if (!response || !response.ok) alert(t(dict, 'app.gateways.retireFailed'));
          refresh();
        });
        card.appendChild(retire);
      }
      grid.appendChild(card);
    }
  }

  function formatUptime(seconds) {
    const total = Number(seconds);
    if (!Number.isFinite(total) || total < 0) return '—';
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  renderGateways();

  // Video a gateway carries that it did not discover. The address is all the
  // dashboard ever holds: a password belongs on the gateway, not in the cloud.
  // Default ports, because the control plane does not know what the gateway
  // was told to listen on: RTMP_LISTEN and SRT_LISTEN live on the box.
  function publishUrl(source) {
    const gateway = gateways.find(candidate => candidate.gateway_id === source.gateway_id);
    const host = gateway?.hostname || source.gateway_id;
    if (source.kind === 'rtmp') return `rtmp://${host}:1935/live/${source.address}`;
    if (source.kind === 'srt') return `srt://${host}:9000?streamid=${source.address}`;
    return null;
  }

  function renderSources() {
    const list = document.querySelector('#sources-list');
    const empty = document.querySelector('#sources-empty');
    if (!list) return;
    list.replaceChildren();
    empty.hidden = videoSources.length > 0;

    const gatewaySelect = document.querySelector('#source-form [name="gatewayId"]');
    const chosen = gatewaySelect.value;
    gatewaySelect.replaceChildren(...gateways.map(gateway => {
      const option = document.createElement('option');
      option.value = gateway.gateway_id;
      option.textContent = gateway.hostname || gateway.gateway_id;
      return option;
    }));
    if (chosen) gatewaySelect.value = chosen;

    for (const source of videoSources) {
      const card = document.createElement('article');
      card.className = 'plugin-card';
      card.innerHTML = `
        <div class="panel-head">
          <div><strong class="source-name"></strong><div class="metric-sub source-address"></div></div>
          <span class="health-pill source-kind"></span>
        </div>
        <div class="metric-sub source-gateway"></div>`;
      card.querySelector('.source-name').textContent = source.name;
      card.querySelector('.source-address').textContent = source.address;
      card.querySelector('.source-kind').textContent = source.kind.toUpperCase();
      card.querySelector('.source-gateway').textContent = source.gateway_id;
      // A pushed source is a key, not an address: whoever sets up the encoder
      // needs the URL to publish to, built from the gateway that carries it.
      const publishTo = publishUrl(source);
      if (publishTo) {
        const line = document.createElement('div');
        line.className = 'metric-sub source-publish';
        line.textContent = `${t(dict, 'app.sources.publishTo')} ${publishTo}`;
        card.appendChild(line);
      }
      const remove = document.createElement('button');
      remove.className = 'button small source-remove';
      remove.textContent = t(dict, 'app.sources.remove');
      remove.addEventListener('click', async () => {
        if (!confirm(t(dict, 'app.sources.confirmRemove'))) return;
        const response = await fetch(`api/v1/sources/${encodeURIComponent(source.id)}/delete`, { method: 'POST' }).catch(() => null);
        if (!response || !response.ok) alert(t(dict, 'app.sources.removeFailed'));
        refresh();
      });
      card.appendChild(remove);
      list.appendChild(card);
    }
  }

  renderSources();

  document.querySelector('#source-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const payload = {
      gateway_id: String(data.get('gatewayId') || ''),
      name: String(data.get('name') || '').trim(),
      kind: String(data.get('kind') || 'rtsp'),
      address: String(data.get('address') || '').trim(),
    };
    const response = await fetch('api/v1/sources', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
    }).catch(() => null);
    if (!response || !response.ok) {
      alert(t(dict, 'app.sources.addFailed'));
      return;
    }
    form.reset();
    refresh();
  });

  function renderPlugins() {
    const grid = document.querySelector('#plugins-grid');
    grid.replaceChildren();
    if (!plugins.length) {
      const empty = document.createElement('div');
      empty.className = 'plugin-card';
      empty.innerHTML = `<strong>${escapeHtml(t(dict,'app.plugins.emptyTitle'))}</strong><div class="plugin-description">${escapeHtml(t(dict,'app.plugins.emptyBody'))}</div>`;
      grid.appendChild(empty);
      return;
    }
    for (const plugin of plugins) {
      const manifest = plugin.manifest || {};
      const card = document.createElement('article');
      card.className = 'plugin-card';
      const caps = (manifest.capabilities || []).map(cap => `<span class="capability-pill">${escapeHtml(capabilityLabel(cap))}</span>`).join('');
      card.innerHTML = `
      <div class="plugin-head">
        <div class="plugin-icon">${manifest.capabilities?.includes('storage_blob') ? 'S3' : manifest.capabilities?.includes('ai_analyze') ? 'AI' : '✦'}</div>
        <div class="plugin-meta"><strong>${escapeHtml(manifest.name || manifest.id)}</strong><small>${escapeHtml(manifest.vendor || '')}${manifest.version ? ` · v${escapeHtml(manifest.version)}` : ''}</small></div>
        <i class="plugin-status ${plugin.reachable ? 'online' : ''}" title="${escapeHtml(plugin.reachable ? t(dict,'app.plugins.online') : t(dict,'app.plugins.offline'))}"></i>
      </div>
      <div class="plugin-description">${escapeHtml(manifest.description || '')}</div>
      <div class="capability-row">${caps}</div>
      <div class="plugin-actions"><small>${escapeHtml(plugin.cooling_off_seconds
        ? t(dict,'app.plugins.cooling').replace('{seconds}', plugin.cooling_off_seconds)
        : plugin.reachable ? t(dict,'app.plugins.online') : t(dict,'app.plugins.offline'))}</small><button class="button small" data-plugin-test>${escapeHtml(t(dict,'app.plugins.test'))}</button></div>`;
      const button = card.querySelector('[data-plugin-test]');
      button.addEventListener('click', async () => {
        button.disabled = true; button.textContent = t(dict,'app.plugins.testing');
        try {
          const health = await tryJson(`api/v1/plugins/${encodeURIComponent(manifest.id)}/health`, 5000);
          button.textContent = health.status === 'ok' ? t(dict,'app.plugins.ok') : health.status;
        } catch { button.textContent = t(dict,'app.plugins.failed'); }
        setTimeout(() => { button.textContent = t(dict,'app.plugins.test'); button.disabled = false; }, 1800);
      });
      grid.appendChild(card);
    }
  }
  renderPlugins();

  // Connecting a plugin used to mean a shell on the box and a file in
  // plugins.d. Owner-only, like the people panel: the API refuses anybody
  // else, and offering the form would be a promise it then breaks.
  const pluginForm = document.querySelector('#plugin-form');
  if (pluginForm) {
    pluginForm.hidden = !Array.isArray(users);
    pluginForm.addEventListener('submit', async event => {
      event.preventDefault();
      const data = new FormData(pluginForm);
      const response = await fetch('api/v1/plugins/registrations', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          plugin_id: '',
          endpoint: String(data.get('endpoint') || '').trim(),
          placement: 'control_plane',
          enabled: true,
          token_env: String(data.get('tokenEnv') || '').trim() || null,
          customer_id: String(data.get('customerId') || '').trim() || null,
        }),
      }).catch(() => null);
      if (!response || !response.ok) { alert(t(dict, 'app.plugins.connectFailed')); return; }
      pluginForm.reset();
      plugins = await loadPlugins();
      renderPlugins();
    });
  }
  document.querySelector('#plugins-link').addEventListener('click', () => setTimeout(() => document.querySelector('#plugins')?.scrollIntoView({behavior:'smooth'}), 0));
  document.querySelector('#reload-plugins').addEventListener('click', async event => {
    const button = event.currentTarget; button.disabled = true;
    try {
      const response = await fetch('api/v1/plugins/reload', {method:'POST'});
      if (!response.ok) throw new Error(String(response.status));
      plugins = await response.json(); renderPlugins();
    } catch { /* standalone demo has no API */ }
    finally { button.disabled = false; }
  });

  // What the wall shows: every camera, or the ones the search box matches. The
  // table filters by site, which is the right grain for a list of sites; a wall
  // is a list of cameras, so this matches the camera's own name too. The site
  // comes along for the tile's tooltip — on a wall spanning several, the camera
  // name alone does not say where it is.
  function wallCameras() {
    const query = currentFilter.trim().toLowerCase();
    return rows.flatMap(({ customer, site }) => site.cameras
      .filter(camera => !query
        || `${customer.name} ${site.name} ${site.city} ${camera.name}`.toLowerCase().includes(query))
      .map(camera => ({ ...camera, site_name: site.name })));
  }

  // The wall is its own view rather than a modal: a modal would stop the poll
  // (see refresh below), and a wall whose status pills freeze the moment it
  // opens is a wall nobody should trust.
  const wall = createWall({
    dict,
    cameras: wallCameras,
    isLive: () => isLive,
    storagePluginId,
    openLivePeer,
    recordNow,
    saveClip,
  });
  document.querySelector('#wall-link').addEventListener('click', event => { event.preventDefault(); wall.open(); });
  // The wall hides the dashboard, so every other way out of it has to put the
  // dashboard back. Otherwise a sidebar link scrolls to a section nobody can
  // see and the only way home is the browser's back button.
  for (const link of document.querySelectorAll('.sidebar-link')) {
    if (link.id === 'wall-link') continue;
    link.addEventListener('click', () => { if (wall.isOpen()) wall.close(); });
  }

  function openModal(selector) { document.querySelector(selector).classList.add('open'); }
  function closeModal(selector) { document.querySelector(selector).classList.remove('open'); }

  document.querySelector('#add-gateway').addEventListener('click', () => openModal('#onboarding-modal'));
  wireAccountModal(dict);
  document.querySelectorAll('[data-close-modal]').forEach(node => node.addEventListener('click', () => closeModal('#onboarding-modal')));
  document.querySelectorAll('[data-close-live]').forEach(node => node.addEventListener('click', () => { closeActiveLive(); for (const url of activeAiSnapshotUrls) URL.revokeObjectURL(url); activeAiSnapshotUrls.clear(); closeModal('#live-modal'); }));

  const enrollmentForm = document.querySelector('#enrollment-form');
  const enrollmentResult = document.querySelector('#enrollment-result');
  const enrollmentError = document.querySelector('#enrollment-error');
  const enrollmentTokenNode = document.querySelector('#enrollment-token');
  const enrollmentExpiry = document.querySelector('#enrollment-expiry');
  const installCommandNode = document.querySelector('#install-command');
  const copyCommand = document.querySelector('#copy-command');
  const gatewayWaiting = document.querySelector('#gateway-waiting');
  const discoveryList = document.querySelector('#discovery-list');
  let currentInstallCommand = '';
  let currentGatewayId = '';
  let gatewayPoll = null;

  function slug(value) {
    const normalized = String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return normalized.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'site';
  }
  function randomSuffix() {
    const bytes = new Uint8Array(4); crypto.getRandomValues(bytes);
    return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  }
  function apiBaseUrl() {
    return String(brand.gateway?.apiBaseUrl || location.origin).replace(/\/$/, '');
  }
  function buildInstallCommand({ enrollmentToken, gatewayId }) {
    const values = {
      apiUrl: apiBaseUrl(), enrollmentToken, gatewayId,
      installerUrl: brand.gateway?.installerUrl
        || 'https://github.com/mnaza/relaysight/releases/latest/download/install.sh',
      cameraLimit: String(edition.camera_limit == null ? 0 : edition.camera_limit),
      image: brand.gateway?.image || 'vms-gateway:latest',
    };
    // The signed installer, which sets up the service and its updates. Camera
    // passwords go in afterwards with relaysight-gateway-credentials, from stdin —
    // never on a command line an installer copies around.
    const template = brand.gateway?.installCommandTemplate || [
      'curl -fsSL {installerUrl} \\',
      "  | sudo sh -s -- --api-url '{apiUrl}' \\",
      "    --enrollment-token '{enrollmentToken}' --gateway-id '{gatewayId}'",
    ].join('\n');
    return template.replace(/\{(installerUrl|apiUrl|enrollmentToken|gatewayId|cameraLimit|image)\}/g, (_, key) => values[key]);
  }

  async function refreshEnrollmentStatus() {
    if (!currentGatewayId) return;
    try {
      const [gateways, cameras] = await Promise.all([tryJson('api/v1/gateways'), tryJson('api/v1/cameras')]);
      const gateway = gateways.find(item => item.gateway_id === currentGatewayId);
      const gatewayCameras = cameras.filter(camera => camera.gateway_id === currentGatewayId);
      gatewayWaiting.textContent = gateway
        ? t(dict, 'app.onboarding.connected').replace('{count}', String(gatewayCameras.length))
        : t(dict, 'app.onboarding.waiting');
      gatewayWaiting.classList.toggle('connected', Boolean(gateway));
      discoveryList.replaceChildren();
      for (const camera of gatewayCameras) {
        const item = document.createElement('div');
        item.className = 'discovery-item';
        item.innerHTML = `<div class="device-meta"><span>${escapeHtml(camera.name)}</span><small>${escapeHtml([camera.manufacturer, camera.model, camera.codec].filter(Boolean).join(' · ') || camera.camera_id)}</small></div><span class="health-pill ${escapeHtml(camera.status)}">${escapeHtml(t(dict, `app.${camera.status}`))}</span>`;
        discoveryList.appendChild(item);
      }
    } catch {
      gatewayWaiting.textContent = t(dict, 'app.onboarding.apiUnavailable');
    }
  }

  enrollmentForm.addEventListener('submit', async event => {
    event.preventDefault();
    enrollmentError.hidden = true;
    const submit = document.querySelector('#create-enrollment');
    submit.disabled = true;
    const data = new FormData(enrollmentForm);
    const customerName = String(data.get('customerName') || '').trim();
    const siteName = String(data.get('siteName') || '').trim();
    const city = String(data.get('city') || '').trim();
    const suffix = randomSuffix();
    currentGatewayId = `gw-${slug(siteName)}-${suffix}`;
    const payload = {
      customer_id: `${slug(customerName)}-${suffix}`, customer_name: customerName,
      site_id: `${slug(siteName)}-${suffix}`, site_name: siteName, city,
    };
    try {
      const response = await fetch('api/v1/enrollments', {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const created = await response.json();
      enrollmentTokenNode.textContent = created.enrollment_token;
      enrollmentExpiry.textContent = t(dict, 'app.onboarding.expires').replace('{time}', new Date(created.expires_at).toLocaleTimeString(locale, {hour:'2-digit', minute:'2-digit'}));
      enrollmentResult.hidden = false;
      currentInstallCommand = buildInstallCommand({ enrollmentToken: created.enrollment_token, gatewayId: currentGatewayId });
      installCommandNode.textContent = currentInstallCommand;
      copyCommand.disabled = false;
      gatewayWaiting.textContent = t(dict, 'app.onboarding.waiting');
      discoveryList.replaceChildren();
      if (gatewayPoll) clearInterval(gatewayPoll);
      await refreshEnrollmentStatus();
      gatewayPoll = setInterval(refreshEnrollmentStatus, 2500);
    } catch (error) {
      enrollmentError.textContent = `${t(dict, 'app.onboarding.error')}: ${error.message}`;
      enrollmentError.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });

  copyCommand.addEventListener('click', async event => {
    if (!currentInstallCommand) return;
    await navigator.clipboard?.writeText(currentInstallCommand);
    event.currentTarget.textContent = t(dict, 'app.onboarding.copied');
    setTimeout(() => event.currentTarget.textContent = t(dict, 'app.onboarding.copy'), 1400);
  });
  for (const modal of document.querySelectorAll('.modal-backdrop')) {
    modal.addEventListener('click', event => { if (event.target === modal) modal.classList.remove('open'); });
  }
  if (location.hash === '#onboarding') openModal('#onboarding-modal');

  // Runtime white-label preview editor.
  const brandModal = document.querySelector('#brand-modal');
  const brandForm = document.querySelector('#brand-form');
  const brandFields = {
    name: brand.name || '', legalName: brand.legalName || '', logoUrl: brand.logoUrl || '', faviconUrl: brand.faviconUrl || '',
    primary: brand.theme?.primary || '#6675f7', accent: brand.theme?.accent || '#23c6a8',
    background: brand.theme?.background || '#09111f', surface: brand.theme?.surface || '#0c1727',
    text: brand.theme?.text || '#eef4ff', muted: brand.theme?.muted || '#91a0b8', radius: brand.theme?.radius ?? 18,
    freeCameras: brand.freeTier?.cameras ?? 3, supportedLocales: (brand.supportedLocales || ['en']).join(', '),
    gatewayImage: brand.gateway?.image || '', apiBaseUrl: brand.gateway?.apiBaseUrl || '',
    installCommandTemplate: brand.gateway?.installCommandTemplate || '', customCssUrl: brand.customCssUrl || '',
  };
  Object.entries(brandFields).forEach(([name, value]) => { const input = brandForm.elements.namedItem(name); if (input) input.value = value; });
  document.querySelector('#brand-settings-link').addEventListener('click', event => { event.preventDefault(); brandModal.classList.add('open'); });
  document.querySelectorAll('[data-close-brand]').forEach(node => node.addEventListener('click', () => brandModal.classList.remove('open')));
  brandModal.addEventListener('click', event => { if (event.target === brandModal) brandModal.classList.remove('open'); });
  brandForm.addEventListener('submit', event => {
    event.preventDefault();
    const data = new FormData(brandForm);
    const locales = String(data.get('supportedLocales') || '').split(',').map(value => value.trim()).filter(Boolean);
    const override = {
      name: String(data.get('name') || '').trim() || brand.name, legalName: String(data.get('legalName') || '').trim(),
      logoUrl: String(data.get('logoUrl') || '').trim(), faviconUrl: String(data.get('faviconUrl') || '').trim(), customCssUrl: String(data.get('customCssUrl') || '').trim(),
      supportedLocales: locales.length ? locales : brand.supportedLocales,
      freeTier: { cameras: Math.max(0, Number(data.get('freeCameras') || 0)), sites: brand.freeTier?.sites ?? 1, requiresCard: brand.freeTier?.requiresCard ?? false },
      gateway: {
        image: String(data.get('gatewayImage') || '').trim(), apiBaseUrl: String(data.get('apiBaseUrl') || '').trim(),
        installCommandTemplate: String(data.get('installCommandTemplate') || ''),
      },
      theme: {
        primary: String(data.get('primary') || brand.theme?.primary), accent: String(data.get('accent') || brand.theme?.accent),
        background: String(data.get('background') || brand.theme?.background), surface: String(data.get('surface') || brand.theme?.surface),
        text: String(data.get('text') || brand.theme?.text), muted: String(data.get('muted') || brand.theme?.muted),
        radius: Math.max(0, Number(data.get('radius') || 0)),
      },
    };
    localStorage.setItem('brandOverride', JSON.stringify(override)); location.reload();
  });
  document.querySelector('#brand-reset').addEventListener('click', () => { localStorage.removeItem('brandOverride'); location.reload(); });
  if (location.hash === '#branding') brandModal.classList.add('open');

  // Handles worth reaching from a test. The rest close over local state that
  // only means anything mid-render. `stop` is here because anything that starts
  // this dashboard should be able to end it — a timer with no off switch is a
  // leak waiting for whoever embeds this next.
  return { siteStatus, fmt, escapeHtml, storagePluginId, aiPluginId, render, refresh, wall, stop: () => clearInterval(timer) };
}
