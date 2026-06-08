const API = window.location.origin;
let authToken = '', currentUser = null, currentEvent = null;
let uploadQueue = [], uploadErrors = 0, uploadCancelled = false;
let syncInterval = null;
// Premium feature flags (refreshed from /auth/me when opening an event — 60s grace on toggle)
let featureManualCompression = false;
let featureAlbum = false;
let featureCollabEvents = false;
// Album state
let mgrAlbumSet = new Set();
let mgrAlbumPhotos = [];
// Library lazy-load flag — reset each time an event is opened
let mgrPhotosLoaded = false;
let mgrAllPhotos = [];
// Background prefetch promise — photos start loading immediately when event opens
let _mgrPhotosPrefetchPromise = null;
// Paid photo tracking — which photos have been purchased by any client for this event
let mgrPaidPhotoSet = new Set();

// ── Notification state — must be declared before boot() to avoid TDZ error ──
let mgrNotifPollInterval = null;
let mgrLastNotifCheck = null;
let mgrNotifFilter = 'all';
let mgrNotifData = [];
let mgrToastTimer = null;

// ── Auth & Access Guard ──
(function boot(){
  authToken = sessionStorage.getItem('authToken');
  const userStr = sessionStorage.getItem('authUser');
  if (!authToken || !userStr) { window.location.href = '/landing'; return; }
  currentUser = JSON.parse(userStr);
  if (currentUser.role !== 'manager' && currentUser.role !== 'admin') { window.location.href = '/landing'; return; }
  document.getElementById('hdr-user').textContent = currentUser.displayName;
  loadEvents();
  startMgrNotifPolling();
})();

function logout(){
  sessionStorage.removeItem('authToken');
  sessionStorage.removeItem('authUser');
  window.location.href = '/landing';
}

function showAccessRevoked(){
  clearInterval(syncInterval);
  document.getElementById('access-overlay').classList.add('visible');
}

function showSessionExpired(){
  clearInterval(syncInterval);
  const el = document.getElementById('session-expired-overlay');
  if(el) el.classList.add('visible');
}

// Central API fetch with access-revoked guard
// Reads the body once to check for ACCESS_REVOKED; re-attaches parsed body so callers can still .json()
async function apiFetch(path, opts={}){
  const r = await fetch(API+path, {
    ...opts,
    headers:{ 'Authorization':`Bearer ${authToken}`, ...(opts.headers||{}) }
  });
  if (r.status === 401 || r.status === 403 || r.status === 503) {
    // Read body once - do NOT clone (body can only be read once)
    let body = null;
    try { body = await r.json(); } catch(_){}
    if (r.status === 503 && body?.error === 'MAINTENANCE_MODE') { showMaintenanceMode(); throw new Error('MAINTENANCE_MODE'); }
    if (body?.error === 'ACCESS_REVOKED') { showAccessRevoked(); throw new Error('ACCESS_REVOKED'); }
    if (r.status === 401) { showSessionExpired(); throw new Error('SESSION_EXPIRED'); }
    // Re-attach the already-parsed body so callers can use .json() downstream
    const patched = new Response(JSON.stringify(body), { status: r.status, headers: r.headers });
    return patched;
  }
  return r;
}

function showBanner(msg, type='ok'){
  const el=document.getElementById('alert-banner');
  el.textContent=msg; el.className=`alert alert-${type}`; el.style.display='block';
  setTimeout(()=>{ el.style.display='none'; }, 5000);
}

function esc(s){const d=document.createElement('div');d.textContent=s;return d.innerHTML;}

// ── Events ──
async function loadEvents(){
  // Show skeleton
  document.getElementById('events-list').innerHTML = Array(4).fill(
    '<div class="skel-card skeleton"></div>'
  ).join('');
  try{
    const r=await apiFetch('/events/my');
    if(!r.ok) throw new Error();
    const events=await r.json();
    renderEvents(events);
  }catch(e){ if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to load events','err'); }
}

function renderEvents(events){
  const c=document.getElementById('events-list');
  if(!events.length){
    c.innerHTML=`<div class="empty" style="grid-column:1/-1"><div class="empty-icon">📸</div><div class="empty-title">No events yet</div><div style="font-size:13px;color:var(--muted);margin-top:.5rem">Create your first event to get started.</div></div>`;
    return;
  }
  c.innerHTML=events.map(e=>`
    <div class="event-card" onclick="openEvent('${e.id}')">
      <div class="event-name">${esc(e.name)}</div>
      <div class="event-meta">${e.bucket_name} · ${new Date(e.created_at).toLocaleDateString()}</div>
    </div>
  `).join('');
}

// ── Create Event (normal or collab) ──
let _createCollabMode = false;

async function openCreateEvent(forceCollab) {
  // Always fetch fresh flags before gate check — admin may have just changed the setting
  await refreshUserFlags();

  _createCollabMode = !!forceCollab;
  // Gate: if collab requested but feature disabled, block
  if (_createCollabMode && !featureCollabEvents) {
    alert('⛔ Collaborative events are disabled by admin. Please contact admin to enable this feature.');
    return;
  }
  document.getElementById('create-event-modal').classList.add('open');
  document.getElementById('new-evt-name').value = '';
  document.getElementById('new-evt-bucket').value = '';
  document.getElementById('event-err').style.display = 'none';
  // Pre-set the collab toggle based on which button was clicked
  const toggle = document.getElementById('collab-toggle');
  if (toggle) {
    toggle.setAttribute('aria-pressed', _createCollabMode ? 'true' : 'false');
    toggle.classList.toggle('active', _createCollabMode);
  }
  const row = document.getElementById('collab-toggle-row');
  // Visually disable + block interaction on the toggle row if collab feature is off
  if (row) {
    if (featureCollabEvents) {
      row.style.opacity = '1';
      row.style.pointerEvents = 'auto';
      row.title = '';
    } else {
      row.style.opacity = '0.4';
      row.style.pointerEvents = 'none';
      row.title = 'Collaborative events are disabled by admin';
    }
  }
}
function closeCreateEvent() {
  document.getElementById('create-event-modal').classList.remove('open');
}
// Auto-populate bucket name from event name
document.getElementById('new-evt-name').addEventListener('input', function(){
  document.getElementById('new-evt-bucket').value = this.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
});
async function submitCreateEvent() {
  const name = document.getElementById('new-evt-name').value.trim();
  const bucketName = document.getElementById('new-evt-bucket').value.trim();
  const errEl = document.getElementById('event-err');
  if (!name || !bucketName) { errEl.textContent='Name and Bucket ID are required.'; errEl.style.display='block'; return; }
  if (!/^[a-z0-9-]+$/.test(bucketName)) { errEl.textContent='Bucket ID must be lowercase alphanumeric with hyphens only.'; errEl.style.display='block'; return; }
  try {
    const res = await apiFetch('/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, bucketName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create event');
    closeCreateEvent();
    showBanner('Event created successfully');
    loadEvents();
  } catch (err) {
    if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(err.message)){ errEl.textContent=err.message; errEl.style.display='block'; }
  }
}

// ── Delete Event ──
function openDeleteEvent(){
  if(!currentEvent) return;
  document.getElementById('del-evt-name').textContent = `"${currentEvent.name}" (${currentEvent.bucket_name})`;
  document.getElementById('del-evt-password').value='';
  document.getElementById('delete-event-err').style.display='none';
  document.getElementById('del-evt-confirm-btn').disabled=false;
  document.getElementById('delete-event-modal').classList.add('open');
}
function closeDeleteEvent(){
  document.getElementById('delete-event-modal').classList.remove('open');
}
async function confirmDeleteEvent(){
  const password = document.getElementById('del-evt-password').value;
  const errEl = document.getElementById('delete-event-err');
  if(!password){ errEl.textContent='Password is required.'; errEl.style.display='block'; return; }
  const btn = document.getElementById('del-evt-confirm-btn');
  btn.disabled=true; btn.textContent='Deleting…';
  try {
    const res = await apiFetch(`/events/${currentEvent.id}/manager-delete`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Deletion failed');
    closeDeleteEvent();
    closeDetail();
    showBanner('Event deleted successfully');
    loadEvents();
  } catch(err){
    if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(err.message)){ errEl.textContent=err.message; errEl.style.display='block'; btn.disabled=false; btn.textContent='Delete Everything'; }
  }
}

// ── Event Detail ──
async function openEvent(eventId){
  // Show event detail shell immediately — never freeze the UI waiting for photos
  document.getElementById('event-detail').style.display='block';
  document.getElementById('events-list').style.display='none';
  document.querySelector('.section-header').style.display='none';
  document.getElementById('detail-name').textContent='Loading…';
  document.getElementById('detail-bucket').textContent='';
  document.getElementById('stat-total').textContent='—';
  document.getElementById('stat-indexed').textContent='—';
  document.getElementById('stat-general').textContent='—';
  // Reset lazy-load flag and prefetch promise every time a new event is opened
  mgrPhotosLoaded = false;
  mgrAllPhotos = [];
  _mgrPhotosPrefetchPromise = null;
  mgrPaidPhotoSet = new Set();
  // Hide paid stat card until data is loaded
  const paidCard = document.getElementById('stat-paid-card');
  if (paidCard) paidCard.style.display = 'none';
  // Show skeleton in upload tab area while loading event metadata
  document.getElementById('tab-upload').innerHTML=`<div class="skel-grid" style="margin-top:1rem">${Array(6).fill('<div class="skel-card skeleton" style="height:60px"></div>').join('')}</div>`;
  switchTab('upload');

  try{
    // Refresh feature flags from server (60s max delay per design)
    await refreshUserFlags();

    // ── Load event metadata ONLY (no photos) for instant open ──────────────
    // Photos are fetched lazily when the user clicks "Show Library"
    const r = await apiFetch(`/events/${eventId}`);
    if(!r.ok){
      const d=await r.json().catch(()=>({}));
      throw new Error(d.error||'Failed to load event');
    }
    currentEvent = await r.json();
    document.getElementById('detail-name').textContent=currentEvent.name;
    document.getElementById('detail-bucket').textContent=currentEvent.bucket_name;
    // Stats shown with a dash until library is loaded
    document.getElementById('stat-total').textContent='—';
    document.getElementById('stat-indexed').textContent='—';
    document.getElementById('stat-general').textContent='—';

    await loadMgrFavorites();

    // Restore upload tab with compression panel
    const qualityValue = currentEvent.jpeg_quality ?? 82;
    const isPremium = featureManualCompression;
    document.getElementById('tab-upload').innerHTML=`
      <div id="compression-panel" style="margin-bottom:1rem;background:var(--bg);border:.5px solid ${isPremium?'var(--border)':'rgba(217,119,6,0.3)'};border-radius:var(--r);padding:1rem;position:relative">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:.5rem">
          <div style="font-size:13px;font-weight:600">🎛️ JPEG Compression Quality ${isPremium?'':'<span style=&quot;font-size:11px;font-weight:600;padding:1px 7px;border-radius:20px;background:rgba(217,119,6,0.12);color:#d97706;border:1px solid rgba(217,119,6,0.3)&quot;>🔒 Premium</span>'}</div>
          <div style="font-size:12px;color:var(--muted)">Next upload takes effect · existing photos unchanged</div>
        </div>
        <div style="${isPremium?'':'opacity:0.4;pointer-events:none;user-select:none'}">
          <div style="display:flex;align-items:center;gap:12px;margin-bottom:.5rem">
            <span style="font-size:12px;color:var(--muted);width:32px">Low</span>
            <input type="range" id="quality-slider" min="0" max="100" value="${qualityValue}" step="1"
              style="flex:1;accent-color:var(--accent)"
              oninput="updateQualityDisplay(this.value)">
            <span style="font-size:12px;color:var(--muted);width:40px;text-align:right">High</span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <div>
              <span style="font-size:20px;font-weight:700;color:var(--accent)" id="quality-value">${qualityValue}</span>
              <span style="font-size:12px;color:var(--muted)"> / 100 · Max: </span>
              <span style="font-size:13px;font-weight:600" id="quality-res">${qualityToResLabel(qualityValue)}</span>
            </div>
            <div style="display:flex;gap:6px">
              <button class="btn btn-sm" id="quality-reset-btn" onclick="resetQuality()">Reset to Default</button>
              <button class="btn btn-sm btn-primary" id="quality-save-btn" onclick="saveQuality()">Apply ✔</button>
            </div>
          </div>
          <div id="quality-save-msg" style="font-size:12px;margin-top:.5rem;display:none"></div>
        </div>
        ${isPremium
          ? `<div style="margin-top:.6rem;font-size:12px;color:#d97706;background:rgba(217,119,6,0.08);border-radius:6px;padding:6px 10px">
               ⚠️ <strong>Note:</strong> Quality above 82 increases file size — uploads may be slower and face-search indexing may take longer for visitors.
             </div>`
          : `<div style="margin-top:.6rem;font-size:12px;color:#d97706">
               🔒 Manual compression control is a <strong>premium feature</strong>. Contact your administrator to enable it.
             </div>`
        }
      </div>
      <div class="upload-zone" id="upload-zone">
        <input type="file" id="file-input" multiple accept="image/*" onchange="handleFiles(this.files)">
        <div class="upload-icon">📷</div>
        <div class="upload-title">Drop photos here</div>
        <div class="upload-hint">or tap to browse · JPG, PNG, WEBP · up to 40MB each</div>
      </div>
      <div id="upload-actions" style="display:none;gap:8px;margin-top:1rem;flex-wrap:wrap">
        <button class="btn btn-primary" id="start-btn" onclick="startUpload()">Upload all</button>
        <button class="btn btn-sm" id="retry-all-btn" onclick="retryAllFailed()" style="display:none;align-items:center;gap:4px;background:rgba(99,102,241,0.12);border:1px solid rgba(99,102,241,0.35);color:#818cf8">↻ Retry failed</button>
        <button class="btn" onclick="clearQueue()">Clear</button>
      </div>
      <div id="upload-queue" class="upload-queue"></div>`;

    // Re-attach drag events
    attachUploadZone();
    // Library stays as placeholder until user clicks "Show Library"
    _renderLibraryPlaceholder();
    // ── Background prefetch: start loading photos immediately so the user
    // doesn't have to wait when they click Show Library.
    _mgrPhotosPrefetchPromise = apiFetch(`/events/${currentEvent.id}/photos`)
      .then(r => r.ok ? r.json() : null)
      .catch(() => null);
    // Show Sold stat card whenever paid download is enabled (starts at 0, updates async)
    if (currentEvent.allow_paid_download) {
      const paidCard = document.getElementById('stat-paid-card');
      const paidEl   = document.getElementById('stat-paid');
      if (paidCard) { paidCard.style.display = ''; if (paidEl) paidEl.textContent = '0'; }
      apiFetch(`/payments/event-paid-photos/${currentEvent.id}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (!d) return;
          mgrPaidPhotoSet = new Set(d.paidPhotoIds);
          if (paidEl) paidEl.textContent = d.photosSoldCount ?? mgrPaidPhotoSet.size;
        })
        .catch(() => {});
    }

    // Render download permission toggles panel (collapsible)
    renderDownloadPermissionsPanel();
    clearInterval(syncInterval);
    syncInterval = setInterval(()=>{ syncFavorites(); syncAlbum(); }, 10000);
  }catch(e){
    if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message)){
      showBanner(e.message||'Failed to load event','err');
      closeDetail();
    }
  }
}

/** Shows a placeholder in the library tab with a prominent "Show Library" button. */
function _renderLibraryPlaceholder(){
  const lib = document.getElementById('photo-library');
  if (!lib) return;
  lib.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;padding:3rem 1rem;gap:1rem;text-align:center">
      <div style="font-size:48px">🖼️</div>
      <div style="font-weight:600;font-size:16px;color:var(--text)">Library not loaded</div>
      <div style="font-size:13px;color:var(--muted);max-width:320px">Thumbnails are loaded on demand to save bandwidth. Click below to load the photo library for this event.</div>
      <button class="btn btn-primary" style="gap:8px;padding:0 24px;height:42px;font-size:14px" onclick="loadLibraryOnDemand()">
        📂 Show Library
      </button>
    </div>`;
}

/** Fetches photos from the server and renders the library. Called by the Show Library button.
 * Uses the background prefetch result if already available (no extra network round-trip). */
async function loadLibraryOnDemand(){
  if (!currentEvent) return;
  const lib = document.getElementById('photo-library');
  if (lib) lib.innerHTML = `<div class="skel-grid">${Array(12).fill('<div class="skel-thumb skeleton"></div>').join('')}</div>`;
  try {
    // Await background prefetch (already in-flight or done — no extra request needed)
    const data = _mgrPhotosPrefetchPromise ? await _mgrPhotosPrefetchPromise : null;
    if (!data) { showBanner('Failed to load library', 'err'); _renderLibraryPlaceholder(); return; }
    const photos = data.photos || [];
    mgrAllPhotos = photos;
    mgrPhotosLoaded = true;
    const withFaces = photos.filter(p=>p.has_faces).length;
    document.getElementById('stat-total').textContent = photos.length;
    document.getElementById('stat-indexed').textContent = withFaces;
    document.getElementById('stat-general').textContent = photos.length - withFaces;
    renderLibrary(photos);
    syncFavorites();
    syncAlbum();
  } catch(e) {
    if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) {
      showBanner('Failed to load library','err');
      _renderLibraryPlaceholder();
    }
  }
}

let mgrDlPanelCollapsed = true; // collapsed by default — user expands when needed

function toggleDlPanel() {
  mgrDlPanelCollapsed = !mgrDlPanelCollapsed;
  const body = document.getElementById('mgr-dl-perm-body');
  const arrow = document.getElementById('mgr-dl-perm-arrow');
  if (body) body.style.display = mgrDlPanelCollapsed ? 'none' : 'block';
  if (arrow) arrow.textContent = mgrDlPanelCollapsed ? '▶' : '▼';
}

/**
 * Renders (or refreshes) the download permissions panel in the manager event detail.
 * Placed right above the tabs — injected into a dedicated anchor div. Collapsible.
 */
function renderDownloadPermissionsPanel() {
  if (!currentEvent) return;
  let panel = document.getElementById('mgr-dl-perm-panel');
  if (!panel) {
    const tabs = document.querySelector('#event-detail .tabs');
    if (!tabs) return;
    panel = document.createElement('div');
    panel.id = 'mgr-dl-perm-panel';
    tabs.parentNode.insertBefore(panel, tabs);
  }

  const clientOn  = currentEvent.allow_client_download  !== false;
  const visitorOn = currentEvent.allow_visitor_download !== false;
  const paidOn    = currentEvent.allow_paid_download    === true;
  const price     = currentEvent.price_per_photo || '';

  // Build status summary for collapsed view
  const statusParts = [];
  if (clientOn)  statusParts.push('Client ✓');
  if (visitorOn) statusParts.push('Visitor ✓');
  if (paidOn)    statusParts.push(`Paid ₹${parseFloat(price||0).toFixed(0)}`);
  const statusSummary = statusParts.length ? statusParts.join(' · ') : 'All downloads off';

  panel.innerHTML = `
    <div class="dl-perm-panel" style="padding:0;overflow:hidden">
      <div class="dl-perm-header" onclick="toggleDlPanel()" style="cursor:pointer;user-select:none;display:flex;align-items:center;justify-content:space-between;padding:.85rem 1.25rem">
        <div style="display:flex;align-items:center;gap:.5rem">
          <span class="dl-perm-title">&#x1F4E5; Download Permissions</span>
          ${mgrDlPanelCollapsed ? `<span style="font-size:12px;color:var(--muted);margin-left:.5rem">${statusSummary}</span>` : ''}
        </div>
        <span id="mgr-dl-perm-arrow" style="font-size:12px;color:var(--muted);transition:transform .2s">${mgrDlPanelCollapsed ? '&#x25B6;' : '&#x25BC;'}</span>
      </div>
      <div id="mgr-dl-perm-body" style="display:${mgrDlPanelCollapsed ? 'none' : 'block'};padding:0 1.25rem 1.25rem">
        <div class="dl-perm-toggles">
          <div class="dl-perm-row">
            <div class="dl-perm-info">
              <span class="dl-perm-label">👤 Client Downloads</span>
              <span class="dl-perm-desc">Free download for clients (disables paid mode)</span>
            </div>
            <button id="mgr-toggle-client" class="dl-toggle ${clientOn?'on':''}" ${paidOn?'disabled title="Disable paid downloads first"':''}
              onclick="toggleDownloadPermission('client')">
              <span class="dl-toggle-knob"></span>
            </button>
            <span class="dl-perm-status ${clientOn?'status-on':'status-off'}">${clientOn?'Enabled':'Disabled'}</span>
          </div>
          <div class="dl-perm-divider"></div>
          <div class="dl-perm-row">
            <div class="dl-perm-info">
              <span class="dl-perm-label">🔍 Visitor Downloads</span>
              <span class="dl-perm-desc">Allow visitors &amp; collab members to download (1300px)</span>
            </div>
            <button id="mgr-toggle-visitor" class="dl-toggle ${visitorOn?'on':''}" 
              onclick="toggleDownloadPermission('visitor')">
              <span class="dl-toggle-knob"></span>
            </button>
            <span class="dl-perm-status ${visitorOn?'status-on':'status-off'}">${visitorOn?'Enabled':'Disabled'}</span>
          </div>
          <div class="dl-perm-divider"></div>
          <div class="dl-perm-row">
            <div class="dl-perm-info">
              <span class="dl-perm-label">💳 Paid Photo Downloads</span>
              <span class="dl-perm-desc">Clients pay per photo to download (disables free mode)</span>
            </div>
            <button id="mgr-toggle-paid" class="dl-toggle ${paidOn?'on':''}" ${clientOn?'disabled title="Disable free client downloads first"':''}
              onclick="toggleDownloadPermission('paid')">
              <span class="dl-toggle-knob"></span>
            </button>
            <span class="dl-perm-status ${paidOn?'status-on':'status-off'}">${paidOn?'Active':'Off'}</span>
          </div>
          ${paidOn ? `
          <div class="dl-price-row" id="mgr-price-row">
            <span class="dl-price-label">₹ Price per photo</span>
            <div class="dl-price-input-wrap">
              <span class="dl-price-rupee">₹</span>
              <input id="mgr-price-input" type="number" min="1" step="1" value="${price}" placeholder="e.g. 250" class="dl-price-input">
            </div>
            <button class="dl-price-save" onclick="savePricePerPhoto()">Save Price</button>
          </div>` : ''}
        </div>
      </div>
    </div>
  `;
}

/**
 * Toggles a download permission (client, visitor, or paid) for the current event.
 */
async function toggleDownloadPermission(type) {
  if (!currentEvent) return;
  const btn = document.getElementById(`mgr-toggle-${type}`);
  if (btn) { btn.disabled = true; btn.style.opacity = '0.6'; }

  const fieldMap = {
    client:  'allow_client_download',
    visitor: 'allow_visitor_download',
    paid:    'allow_paid_download',
  };
  const field    = fieldMap[type];
  const newValue = !(currentEvent[field] === true);

  // If turning paid ON, require price to be set first
  if (type === 'paid' && newValue === true) {
    const existingPrice = parseFloat(currentEvent.price_per_photo);
    if (!existingPrice || existingPrice < 1) {
      // Prompt for price inline — show price row first by re-rendering with paid=true temporarily
      currentEvent.allow_paid_download = true;
      renderDownloadPermissionsPanel();
      showBanner('Set a price per photo and click Save Price to enable paid downloads', 'info');
      if (btn) { btn.disabled = false; btn.style.opacity = ''; }
      return;
    }
  }

  const payloadMap = {
    client:  { allowClientDownload:  newValue },
    visitor: { allowVisitorDownload: newValue },
    paid:    { allowPaidDownload: newValue, ...(newValue && currentEvent.price_per_photo ? { pricePerPhoto: parseFloat(currentEvent.price_per_photo) } : {}) },
  };

  try {
    const r = await apiFetch(`/events/${currentEvent.id}/download-permissions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payloadMap[type]),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      showBanner(d.error || 'Failed to update permission', 'err');
      // Revert optimistic render
      currentEvent.allow_paid_download = !newValue;
      renderDownloadPermissionsPanel();
      return;
    }
    const data = await r.json();
    currentEvent.allow_client_download  = data.allow_client_download;
    currentEvent.allow_visitor_download = data.allow_visitor_download;
    currentEvent.allow_paid_download    = data.allow_paid_download;
    currentEvent.price_per_photo        = data.price_per_photo;
    renderDownloadPermissionsPanel();
    const labels = { client: 'Client', visitor: 'Visitor', paid: 'Paid photo' };
    if (type === 'paid' && !newValue) showBanner('Paid downloads disabled', 'ok');
    else if (type === 'client' && newValue) showBanner('Free client downloads enabled ✓ — paid mode disabled automatically', 'ok');
    else showBanner(`${labels[type]} download ${newValue ? 'enabled' : 'disabled'} ✓`, 'ok');
  } catch(e) {
    showBanner('Network error updating permission', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.style.opacity = ''; }
  }
}

/**
 * Saves price per photo for the current event (called from price input Save button).
 */
async function savePricePerPhoto() {
  if (!currentEvent) return;
  const input = document.getElementById('mgr-price-input');
  const price  = parseFloat(input?.value);
  if (!price || price < 1) {
    showBanner('Price must be ₹1 or more', 'err');
    return;
  }
  const saveBtn = document.querySelector('.dl-price-save');
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Saving…'; }
  try {
    const r = await apiFetch(`/events/${currentEvent.id}/download-permissions`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowPaidDownload: true, pricePerPhoto: price }),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      showBanner(d.error || 'Failed to save price', 'err');
      return;
    }
    const data = await r.json();
    currentEvent.allow_client_download  = data.allow_client_download;
    currentEvent.allow_visitor_download = data.allow_visitor_download;
    currentEvent.allow_paid_download    = data.allow_paid_download;
    currentEvent.price_per_photo        = data.price_per_photo;
    renderDownloadPermissionsPanel();
    showBanner(`Price set to ₹${price.toFixed(2)} per photo — paid downloads active ✓`, 'ok');
  } catch(e) {
    showBanner('Network error saving price', 'err');
  } finally {
    if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = 'Save Price'; }
  }
}


function showAccessRevoked() {
  document.getElementById('revoked-modal').style.display='flex';
}

function showMaintenanceMode() {
  let overlay = document.getElementById('maintenance-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'maintenance-overlay';
    // Style directly to blur everything behind it
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);background:rgba(0,0,0,0.6);z-index:999999;display:flex;align-items:center;justify-content:center;text-align:center;padding:2rem;box-sizing:border-box;flex-direction:column;gap:1rem;color:#fff;pointer-events:all;transition:opacity 0.3s';
    overlay.innerHTML = `
      <div style="font-size:3rem">🚧</div>
      <h2 style="margin:0;font-size:1.5rem">Maintenance Mode</h2>
      <p style="margin:0;font-size:1rem;color:#ccc;max-width:400px;line-height:1.5">Currently the application is in maintenance mode, sorry for the inconvenience.</p>
    `;
    document.body.appendChild(overlay);
  }
}

function closeDetail(){
  document.getElementById('event-detail').style.display='none';
  document.getElementById('events-list').style.display='grid';
  document.querySelector('.section-header').style.display='flex';
  currentEvent=null; clearQueue();
  clearInterval(syncInterval);
}

/**
 * Called when manager returns to the Upload tab.
 * Fetches the latest premium flags from /auth/me, then updates the
 * compression panel appearance without rebuilding the whole upload tab.
 * This ensures admin toggle changes take effect immediately on next tab switch.
 */
async function refreshCompressionPanel(){
  if(!currentEvent) return;
  await refreshUserFlags();
  const panel = document.getElementById('compression-panel');
  if(!panel) return;
  const qualityValue = currentEvent.jpeg_quality ?? 82;
  const isPremium = featureManualCompression;
  // Update border colour to reflect gate state
  panel.style.border = `.5px solid ${isPremium ? 'var(--border)' : 'rgba(217,119,6,0.3)'}`;
  // Rebuild the panel's inner HTML cleanly
  panel.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:.5rem">
      <div style="font-size:13px;font-weight:600">🎛️ JPEG Compression Quality ${isPremium ? '' : '<span style="font-size:11px;font-weight:600;padding:1px 7px;border-radius:20px;background:rgba(217,119,6,0.12);color:#d97706;border:1px solid rgba(217,119,6,0.3)">\uD83D\uDD12 Premium</span>'}</div>
      <div style="font-size:12px;color:var(--muted)">Next upload takes effect · existing photos unchanged</div>
    </div>
    <div style="${isPremium ? '' : 'opacity:0.4;pointer-events:none;user-select:none'}">
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:.5rem">
        <span style="font-size:12px;color:var(--muted);width:32px">Low</span>
        <input type="range" id="quality-slider" min="0" max="100" value="${qualityValue}" step="1"
          style="flex:1;accent-color:var(--accent)" oninput="updateQualityDisplay(this.value)">
        <span style="font-size:12px;color:var(--muted);width:40px;text-align:right">High</span>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
        <div>
          <span style="font-size:20px;font-weight:700;color:var(--accent)" id="quality-value">${qualityValue}</span>
          <span style="font-size:12px;color:var(--muted)"> / 100 · Max: </span>
          <span style="font-size:13px;font-weight:600" id="quality-res">${qualityToResLabel(qualityValue)}</span>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn btn-sm" id="quality-reset-btn" onclick="resetQuality()">Reset to Default</button>
          <button class="btn btn-sm btn-primary" id="quality-save-btn" onclick="saveQuality()">Apply ✔</button>
        </div>
      </div>
      <div id="quality-save-msg" style="font-size:12px;margin-top:.5rem;display:none"></div>
    </div>
    ${isPremium
      ? `<div style="margin-top:.6rem;font-size:12px;color:#d97706;background:rgba(217,119,6,0.08);border-radius:6px;padding:6px 10px">
           ⚠️ <strong>Note:</strong> Quality above 82 increases file size — uploads may be slower and face-search indexing may take longer for visitors.
         </div>`
      : `<div style="margin-top:.6rem;font-size:12px;color:#d97706">
           🔒 Manual compression control is a <strong>premium feature</strong>. Contact your administrator to enable it.
         </div>`
    }`;
}

function switchTab(tab){
  document.querySelectorAll('.tab').forEach(t=>t.classList.toggle('active',t.dataset.tab===tab));
  ['upload','library','general','favorites','album','clients','qr','revenue'].forEach(t=>{
    const el=document.getElementById('tab-'+t);
    if(el) el.style.display=t===tab?'block':'none';
  });
  if(tab==='upload'&&currentEvent) refreshCompressionPanel();
  if(tab==='library'&&currentEvent) {
    // Only auto-refresh if library is already loaded; otherwise show placeholder
    if(mgrPhotosLoaded) { refreshLibrary(); syncFavorites(); syncAlbum(); }
    else { _renderLibraryPlaceholder(); }
  }
  if(tab==='general'&&currentEvent) loadGeneralPhotos();
  if(tab==='album'&&currentEvent) refreshUserFlags().then(loadMgrAlbum);
  if(tab==='clients'&&currentEvent) checkClient();
  if(tab==='favorites'&&currentEvent) { renderMgrFavorites(); syncFavorites(); }
  if(tab==='library'&&currentEvent) {
    if(mgrPhotosLoaded) syncAlbum();
    // Re-fetch paid IDs so ₹ Sold badges reflect latest purchases
    if (currentEvent.allow_paid_download) {
      apiFetch(`/payments/event-paid-photos/${currentEvent.id}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          if (!d) return;
          mgrPaidPhotoSet = new Set(d.paidPhotoIds);
          const paidEl = document.getElementById('stat-paid');
          if (paidEl) paidEl.textContent = d.photosSoldCount ?? mgrPaidPhotoSet.size;
          // Re-render if library is still open
          if (mgrPhotosLoaded && document.querySelector('.tab.active')?.dataset.tab === 'library') {
            renderLibrary();
          }
        })
        .catch(() => {});
    }
  }
  if(tab==='qr') renderBrandedQR();
  if(tab==='revenue'&&currentEvent) renderRevenueTab();

}



// ── Revenue Tab ────────────────────────────────────────────────────────────────

async function renderRevenueTab(forceRefresh) {
  if (!currentEvent) return;
  const el = document.getElementById('revenue-content');
  if (!el) return;

  // If paid downloads not enabled, show helpful empty state
  if (!currentEvent.allow_paid_download) {
    el.innerHTML = `
      <div class="rev-empty">
        <div class="rev-empty-icon">💳</div>
        <div class="rev-empty-title">Paid Downloads Not Enabled</div>
        <div class="rev-empty-sub">Enable paid photo downloads in the permissions panel above to start collecting revenue from clients.</div>
      </div>`;
    return;
  }

  el.innerHTML = `<div class="skel-grid" style="height:200px"><div class="skel-card skeleton" style="height:100px"></div><div class="skel-card skeleton" style="height:100px"></div><div class="skel-card skeleton" style="height:100px"></div></div>`;

  // Keep a ref so the inline refresh button can call back
  window._mgrRevenueEvent = currentEvent.id;

  try {
    const r = await apiFetch(`/payments/event-revenue/${currentEvent.id}`);
    if (!r.ok) { el.innerHTML = '<div class="alert alert-err">Failed to load revenue data</div>'; return; }
    const { summary, orders, purchasedPhotoIds } = await r.json();

    // Sync paid photo set + stat card so library badges stay current without a hard refresh
    if (Array.isArray(purchasedPhotoIds)) {
      mgrPaidPhotoSet = new Set(purchasedPhotoIds);
      const paidEl = document.getElementById('stat-paid');
      if (paidEl) paidEl.textContent = summary.photosPurchased;
    }

    // Build a thumbUrl lookup from already-loaded photos
    const photoThumbMap = {};
    (mgrAllPhotos || []).forEach(p => { photoThumbMap[p.id] = p.thumbUrl; });

    el.innerHTML = `
      <div class="rev-dashboard">
        <div style="display:flex;align-items:center;justify-content:flex-end;margin-bottom:.75rem">
          <button class="btn btn-sm" onclick="renderRevenueTab()" style="gap:6px;font-size:13px">
            &#x21BB; Refresh
          </button>
        </div>
        <div class="rev-summary-grid">
          <div class="rev-stat-card rev-stat-green">
            <div class="rev-stat-icon">\u20b9</div>
            <div class="rev-stat-value">\u20b9${summary.totalRevenue.toFixed(2)}</div>
            <div class="rev-stat-label">Total Revenue</div>
          </div>
          <div class="rev-stat-card rev-stat-blue">
            <div class="rev-stat-icon">\ud83e\uddfe</div>
            <div class="rev-stat-value">${summary.orderCount}</div>
            <div class="rev-stat-label">Paid Orders</div>
          </div>
          <div class="rev-stat-card rev-stat-purple">
            <div class="rev-stat-icon">\ud83d\udcf8</div>
            <div class="rev-stat-value">${summary.photosPurchased}</div>
            <div class="rev-stat-label">Photos Sold</div>
          </div>
          <div class="rev-stat-card rev-stat-amber">
            <div class="rev-stat-icon">\ud83d\udcb0</div>
            <div class="rev-stat-value">\u20b9${currentEvent.price_per_photo ? parseFloat(currentEvent.price_per_photo).toFixed(2) : '\u2014'}</div>
            <div class="rev-stat-label">Price / Photo</div>
          </div>
        </div>

        ${orders.length === 0 ? `
          <div class="rev-empty-orders">No orders yet for this event.</div>
        ` : `
          <div class="rev-orders-header">
            <span>Order History</span>
            <span style="font-size:12px;color:var(--muted)">${orders.length} order${orders.length!==1?'s':''}</span>

          </div>
          <div class="rev-orders-list" style="max-height:calc(5 * 130px);overflow-y:auto;padding-right:2px">
            ${orders.map(o => {
              const isPaid    = o.status === 'paid';
              const isFailed  = o.status === 'failed';
              const statusBadge = isPaid
                ? `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:20px;font-size:11px;font-weight:700;background:rgba(22,163,74,.12);color:#16a34a;border:1px solid rgba(22,163,74,.3)">🟢 Paid</span>`
                : isFailed
                  ? `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:20px;font-size:11px;font-weight:700;background:rgba(239,68,68,.12);color:#dc2626;border:1px solid rgba(239,68,68,.3)">🔴 Failed</span>`
                  : `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:20px;font-size:11px;font-weight:700;background:rgba(245,158,11,.12);color:#d97706;border:1px solid rgba(245,158,11,.3)">⏳ Pending</span>`;

              // Photo thumbnail strip from photo_ids
              const thumbIds = Array.isArray(o.photo_ids) ? o.photo_ids : [];
              const thumbsHtml = thumbIds.length ? `
                <div style="display:flex;gap:4px;margin-top:.6rem;flex-wrap:wrap">
                  ${thumbIds.slice(0, 8).map(pid => {
                    const tUrl = photoThumbMap[pid];
                    return tUrl
                      ? `<img src="${tUrl}" style="width:40px;height:40px;object-fit:cover;border-radius:6px;border:.5px solid var(--border)" loading="lazy" onerror="this.style.display='none'">`
                      : `<span style="width:40px;height:40px;border-radius:6px;background:var(--bg);border:.5px solid var(--border);display:inline-flex;align-items:center;justify-content:center;font-size:10px;color:var(--hint)">📷</span>`;
                  }).join('')}
                  ${thumbIds.length > 8 ? `<span style="width:40px;height:40px;border-radius:6px;background:var(--bg);border:.5px solid var(--border);display:inline-flex;align-items:center;justify-content:center;font-size:11px;font-weight:600;color:var(--muted)">+${thumbIds.length-8}</span>` : ''}
                </div>` : '';

              return `
              <div class="rev-order-card ${o.settled_with_manager ? 'rev-settled' : ''}">
                <div class="rev-order-top">
                  <div class="rev-order-client">
                    <span class="rev-order-avatar">${(o.client_name||'?')[0].toUpperCase()}</span>
                    <div>
                      <div class="rev-order-name">${o.client_name || 'Unknown client'}</div>
                      <div class="rev-order-meta">${new Date(o.created_at).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})} · ${o.photo_count} photo${o.photo_count!==1?'s':''}</div>
                    </div>
                  </div>
                  <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px">
                    ${statusBadge}
                    ${isPaid ? `<div class="rev-order-amount">₹${parseFloat(o.total_amount).toFixed(2)}</div>` : ''}
                  </div>
                </div>
                ${thumbsHtml}
                <div class="rev-order-ids">
                  <span class="rev-id-pill">Order: ${o.razorpay_order_id}</span>
                  ${o.razorpay_payment_id ? `<span class="rev-id-pill">Pay: ${o.razorpay_payment_id}</span>` : ''}
                </div>
                ${isPaid ? `
                <div class="rev-order-footer">
                  ${o.settled_with_manager
                    ? `<span class="rev-settled-badge">✓ Settled · Ref: ${o.settlement_txn_id}</span>`
                    : `<span class="rev-unsettled-badge">⏳ Awaiting settlement from admin</span>`
                  }
                </div>` : ''}
              </div>`;
            }).join('')}
          </div>
        `}
      </div>
    `;
  } catch(e) {
    el.innerHTML = '<div class="alert alert-err">Network error loading revenue</div>';
  }
}

// ── General Photos (visitor General tab curation) ──

let generalHiddenExpanded = false;

async function loadGeneralPhotos() {
  if (!currentEvent) return;
  document.getElementById('general-library').innerHTML = `<div class="skel-grid">${Array(8).fill('<div class="skel-thumb skeleton"></div>').join('')}</div>`;
  document.getElementById('general-hidden-library').innerHTML = '';
  try {
    const r = await apiFetch(`/events/${currentEvent.id}/photos/general`);
    if (!r.ok) return;
    const data = await r.json();
    const all = data.photos || [];
    const visible = all.filter(p => p.visible_in_general);
    const hidden  = all.filter(p => !p.visible_in_general);
    // Update header count
    const countEl = document.getElementById('general-count');
    countEl.textContent = `${visible.length} photo${visible.length !== 1 ? 's' : ''} shown to visitors · ${all.length} total faceless photos`;
    // Render visible
    renderGeneralLibrary('general-library', visible, true);
    // Render hidden section
    const hiddenSec = document.getElementById('general-hidden-section');
    const hiddenCountEl = document.getElementById('general-hidden-count');
    if (hidden.length > 0) {
      hiddenSec.style.display = 'block';
      hiddenCountEl.textContent = hidden.length;
      renderGeneralLibrary('general-hidden-library', hidden, false);
    } else {
      hiddenSec.style.display = 'none';
    }
  } catch(e) {
    if (!['ACCESS_REVOKED', 'SESSION_EXPIRED', 'MAINTENANCE_MODE'].includes(e.message))
      showBanner('Failed to load general photos', 'err');
  }
}

function renderGeneralLibrary(containerId, photos, isVisible) {
  const c = document.getElementById(containerId);
  if (!photos.length) {
    c.innerHTML = isVisible
      ? '<div class="empty"><div class="empty-icon">👁</div><div class="empty-title">No general photos visible to visitors</div></div>'
      : '';
    return;
  }
  c.innerHTML = `<div class="photo-grid">${photos.map(p => `
    <div class="photo-thumb" style="position:relative;${isVisible ? '' : 'opacity:0.55'}">
      <img src="${p.thumbUrl}" loading="lazy"
           onerror="this.onerror=null;this.parentElement.innerHTML='<span>${p.rustfs_object_id.slice(0,8)}</span>'">
      ${isVisible
        ? `<button onclick="event.stopPropagation();toggleGeneralVisibility('${p.id}',false)"
            title="Hide from visitor General tab"
            style="position:absolute;top:6px;right:6px;width:24px;height:24px;border-radius:50%;
                   background:rgba(239,68,68,0.85);border:none;color:#fff;cursor:pointer;font-size:13px;
                   display:flex;align-items:center;justify-content:center;line-height:1;z-index:2">✕</button>`
        : `<button onclick="event.stopPropagation();toggleGeneralVisibility('${p.id}',true)"
            title="Restore to visitor General tab"
            style="position:absolute;top:6px;right:6px;padding:2px 8px;border-radius:20px;
                   background:rgba(99,102,241,0.9);border:none;color:#fff;cursor:pointer;font-size:11px;
                   font-weight:600;z-index:2">+ Restore</button>`
      }
    </div>`).join('')}</div>`;
}

async function toggleGeneralVisibility(photoId, visible) {
  try {
    const r = await apiFetch(`/events/${currentEvent.id}/photos/${photoId}/general-visibility`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visible })
    });
    if (!r.ok) { showBanner('Failed to update photo visibility', 'err'); return; }
    showBanner(visible ? 'Photo restored to visitor General tab' : 'Photo hidden from visitor General tab');
    loadGeneralPhotos(); // reload to reflect change
  } catch(e) {
    if (!['ACCESS_REVOKED', 'SESSION_EXPIRED', 'MAINTENANCE_MODE'].includes(e.message))
      showBanner('Failed to update visibility', 'err');
  }
}

function toggleHiddenSection() {
  generalHiddenExpanded = !generalHiddenExpanded;
  document.getElementById('general-hidden-library').style.display = generalHiddenExpanded ? 'block' : 'none';
  document.getElementById('general-hidden-toggle').textContent =
    (generalHiddenExpanded ? '▼' : '▶') + ' Hidden from visitors';
}

// ── Clients ──
async function checkClient() {
  document.getElementById('client-form-container').style.display = 'none';
  document.getElementById('client-existing').style.display = 'none';
  try {
    const res = await apiFetch(`/events/${currentEvent.id}/clients`);
    if (!res.ok) return;
    const clients = await res.json();
    if (clients.length > 0) {
      currentClientId = clients[0].id;
      currentClientUsername = clients[0].username;
      document.getElementById('exist-user').textContent = clients[0].username;
      document.getElementById('client-existing').style.display = 'block';
    } else {
      document.getElementById('client-form-container').style.display = 'block';
      document.getElementById('client-success').style.display = 'none';
    }
  } catch (err) { if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(err.message)) console.error('Failed to check clients', err); }
}
async function createClient() {
  const cName = document.getElementById('client-name').value.trim();
  const cUser = document.getElementById('client-user').value.toLowerCase().trim();
  const cPass = document.getElementById('client-pass').value;
  const cMobile = document.getElementById('client-mobile').value.trim();
  const cPhone = '';
  const cEmail = document.getElementById('client-email').value.trim();
  const errEl = document.getElementById('client-err');
  const succEl = document.getElementById('client-success');
  if (!cName || !cUser || !cPass) { errEl.textContent='All fields are required'; errEl.style.display='block'; return; }
  if (!cMobile) { errEl.textContent='Mobile is mandatory'; errEl.style.display='block'; return; }
  if (cPass.length < 6) { errEl.textContent='Password minimum 6 characters'; errEl.style.display='block'; return; }
  errEl.style.display='none'; succEl.style.display='none';
  document.getElementById('btn-create-client').disabled = true;
  try {
    const res = await apiFetch('/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cUser, password: cPass, displayName: cName, role: 'user', eventId: currentEvent.id, mobile: cMobile, phone: cPhone, email: cEmail })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create login');
    document.getElementById('succ-user').textContent = cUser;
    succEl.style.display = 'block';
    document.getElementById('client-name').value = '';
    document.getElementById('client-user').value = '';
    document.getElementById('client-pass').value = '';
    document.getElementById('client-mobile').value = '';
    document.getElementById('client-email').value = '';
  } catch (err) {
    if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(err.message)){ errEl.textContent=err.message; errEl.style.display='block'; }
  } finally { document.getElementById('btn-create-client').disabled = false; }
}
let currentClientId = null, currentClientUsername = null;
async function resetClientPw() {
  const newPw = prompt(`Enter new password for client "${currentClientUsername}" (min 6 chars):`);
  if (!newPw || newPw.length < 6) { if (newPw !== null) showBanner('Password must be at least 6 characters', 'err'); return; }
  try {
    const res = await apiFetch(`/users/${currentClientId}/password`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: newPw })
    });
    if (!res.ok) { const d = await res.json(); showBanner(d.error || 'Failed to reset password', 'err'); return; }
    showBanner('Client password reset successfully');
  } catch(e) { if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to reset password', 'err'); }
}

// ── Library ──
function renderLibrary(photos){
  const lib=document.getElementById('photo-library');
  if(!photos.length){ lib.innerHTML='<div class="empty"><div class="empty-icon">📷</div><div class="empty-title">No photos uploaded yet</div></div>'; return; }
  const isPaid = currentEvent?.allow_paid_download;
  lib.innerHTML=`<div class="photo-grid">${photos.map(p=>`
    <div class="photo-thumb" style="position:relative">
      <img src="${p.thumbUrl}" loading="lazy" onerror="this.onerror=null;this.parentElement.innerHTML='<span>${p.rustfs_object_id.slice(0,8)}</span>'">
      <button class="fav-btn ${mgrFavSet.has(p.id)?'active':''}" data-fav-id="${p.id}" onclick="event.stopPropagation();toggleMgrFav('${p.id}')">${mgrFavSet.has(p.id)?'♥':'♡'}</button>
      ${featureAlbum?`<button class="fav-btn ${mgrAlbumSet.has(p.id)?'active':''}" data-album-id="${p.id}" onclick="event.stopPropagation();toggleMgrAlbum('${p.id}')" style="bottom:8px;top:auto;right:auto;left:8px;background:${mgrAlbumSet.has(p.id)?'rgba(217,119,6,0.9)':'rgba(30,30,46,0.75)'}" title="${mgrAlbumSet.has(p.id)?'Remove from album':'Add to album'}">${mgrAlbumSet.has(p.id)?'📚':'📖'}</button>`:''}
      <button class="del-btn" onclick="event.stopPropagation();deletePhoto('${p.id}','${esc(p.rustfs_object_id)}')" title="Delete photo">✕</button>
      ${isPaid && mgrPaidPhotoSet.has(p.id) ? '<span class="paid-badge" style="top:auto;bottom:5px;left:5px">₹ Sold</span>' : ''}
    </div>
  `).join('')}</div>`;
}


async function refreshLibrary(){
  if(!currentEvent)return;
  // Show skeleton while loading
  document.getElementById('photo-library').innerHTML=`<div class="skel-grid">${Array(12).fill('<div class="skel-thumb skeleton"></div>').join('')}</div>`;
  try{
    const r=await apiFetch(`/events/${currentEvent.id}/photos`);
    if(!r.ok)return;
    const data=await r.json();
    const photos=data.photos||[];
    mgrAllPhotos=photos;
    const withFaces=photos.filter(p=>p.has_faces).length;
    document.getElementById('stat-total').textContent=photos.length;
    document.getElementById('stat-indexed').textContent=withFaces;
    document.getElementById('stat-general').textContent=photos.length-withFaces;
    renderLibrary(photos);
  }catch(e){if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message))console.error(e);}
}

async function deletePhoto(photoId, objectId){
  if(!confirm(`Delete photo ${objectId.slice(0,8)}? This removes it from storage and face recognition. Cannot be undone.`))return;
  try{
    const r=await apiFetch(`/events/${currentEvent.id}/photos/${photoId}`,{method:'DELETE'});
    if(!r.ok){ const d=await r.json(); showBanner(d.error||'Delete failed','err'); return; }
    showBanner('Photo deleted');
    refreshLibrary();
  }catch(e){ if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to delete photo','err'); }
}

// ── Upload ──
function handleFiles(files){
  for(const f of files){
    if(!f.type.startsWith('image/')||f.size>40*1024*1024)continue;
    if(uploadQueue.some(q=>q.file.name===f.name&&q.file.size===f.size))continue;
    uploadQueue.push({file:f,status:'pending'});
  }
  renderQueue();
  document.getElementById('upload-actions').style.display=uploadQueue.length?'flex':'none';
  document.getElementById('file-input').value='';
}

function renderQueue(){
  const c=document.getElementById('upload-queue');
  c.innerHTML=uploadQueue.map((q,i)=>`
    <div class="queue-item">
      <div class="queue-item-name">${esc(q.file.name)}</div>
      <div class="queue-status s-${q.status}" style="display:flex;align-items:center;gap:6px">
        <span>${q.status==='uploading'?'Uploading…':
          q.status==='ok'?(q.faces!==undefined&&q.faces!==null?q.faces+' face'+(q.faces!==1?'s':''):'✓ Done'):
          q.status==='skipped'?'Duplicate':
          q.status==='error'?'✕ Error':
          q.status}</span>
        ${q.status==='error'?`<button onclick="retrySingle(${i})" style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(99,102,241,0.15);border:1px solid rgba(99,102,241,0.4);color:#818cf8;cursor:pointer;white-space:nowrap">↻ Retry</button>`:''}
      </div>
    </div>
  `).join('');
  // Show/hide Retry-all button
  const retryAllBtn=document.getElementById('retry-all-btn');
  if(retryAllBtn){
    const errCount=uploadQueue.filter(q=>q.status==='error').length;
    retryAllBtn.style.display=errCount>0?'inline-flex':'none';
    retryAllBtn.textContent=`↻ Retry failed (${errCount})`;
  }
}

// Per-batch fetch with up to 3 retries and a 120-second hard timeout.
async function _mgrUploadBatch(formData, eventId){
  const MAX_ATTEMPTS=3;
  for(let attempt=1;attempt<=MAX_ATTEMPTS;attempt++){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),120000);
    try{
      const r=await apiFetch(`/upload/${eventId}`,{method:'POST',body:formData,signal:controller.signal});
      clearTimeout(timer);
      return r;
    }catch(err){
      clearTimeout(timer);
      if(['ACCESS_REVOKED','SESSION_EXPIRED'].includes(err?.message)) throw err;
      if(attempt===MAX_ATTEMPTS) throw err;
      await new Promise(r=>setTimeout(r,2000*attempt));
    }
  }
}

async function startUpload(){
  if(!currentEvent||!uploadQueue.length)return;
  if(!uploadQueue.some(q=>q.status==='pending')) return;
  uploadCancelled=false;
  document.getElementById('start-btn').disabled=true;
  const progBar = document.getElementById('progress-bar');
  progBar.classList.add('visible');
  let done=0;
  const total=uploadQueue.filter(q=>q.status==='pending').length;
  uploadErrors=0;
  const batchSize=5;
  for(let i=0;i<uploadQueue.length;i+=batchSize){
    if(uploadCancelled)break;
    const batch=uploadQueue.slice(i,i+batchSize);
    const pendingBatch=batch.filter(q=>q.status==='pending');
    if(!pendingBatch.length) continue;
    const fd=new FormData();
    pendingBatch.forEach(q=>{ fd.append('files',q.file); q.status='uploading'; });
    renderQueue();
    try{
      const res=await _mgrUploadBatch(fd,currentEvent.id);
      if(!res.ok){
        pendingBatch.forEach(q=>{ if(q.status==='uploading'){ q.status='error'; uploadErrors++; } });
      } else {
        const data=await res.json();
        let resultIdx = 0;
        pendingBatch.forEach(q=>{
          if(q.status==='uploading'){
            const result=data.results?.[resultIdx++];
            if(result?.status==='ok'){ q.status='ok'; q.faces=result.facesIndexed; }
            else if(result?.status==='skipped'){ q.status='skipped'; }
            else{ q.status='error'; uploadErrors++; }
          }
        });
      }
    }catch(e){
      if(['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) break;
      pendingBatch.forEach(q=>{ if(q.status==='uploading'){ q.status='error'; uploadErrors++; } });
    }
    done += pendingBatch.length;
    if(done>total) done=total;
    const pct=Math.round((done/total)*100);
    document.getElementById('progress-fill').style.width=pct+'%';
    document.getElementById('progress-text').textContent=`${done} / ${total} (${pct}%)`;
    renderQueue();
  }
  document.getElementById('start-btn').disabled=false;
  setTimeout(()=>progBar.classList.remove('visible'), 3000);

  if(!uploadCancelled){
    const ok=uploadQueue.filter(q=>q.status==='ok').length;
    const skip=uploadQueue.filter(q=>q.status==='skipped').length;
    const errs=uploadQueue.filter(q=>q.status==='error').length;
    // Show completion modal
    document.getElementById('upload-done-summary').textContent =
      `${ok} photo${ok!==1?'s':''} uploaded successfully` +
      (skip ? `, ${skip} duplicate${skip!==1?'s':''}` : '') +
      (errs ? `, ${errs} error${errs!==1?'s':''}` : '');
    document.getElementById('upload-done-modal').classList.add('open');
  }
}

function cancelUpload(){ uploadCancelled=true; showBanner('Upload cancelled','warn'); }
function clearQueue(){ uploadQueue=[]; uploadErrors=0; renderQueue(); document.getElementById('upload-actions').style.display='none'; document.getElementById('progress-bar').classList.remove('visible'); }
function closeUploadDone(){ document.getElementById('upload-done-modal').classList.remove('open'); }

// Retry a single errored file
function retrySingle(idx){
  if(uploadQueue[idx]){ uploadQueue[idx].status='pending'; uploadQueue[idx].error=null; }
  renderQueue();
  startUpload();
}

// Reset all errored items to pending and restart
function retryAllFailed(){
  uploadQueue.forEach(q=>{ if(q.status==='error'){ q.status='pending'; q.error=null; } });
  renderQueue();
  startUpload();
}

// Auto-resume when tab becomes visible after phone call / app switch
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState!=='visible') return;
  const stalled=uploadQueue.filter(q=>q.status==='uploading');
  if(stalled.length){
    stalled.forEach(q=>{ q.status='pending'; q.error=null; });
    renderQueue();
    showBanner('📶 Connection restored — resuming upload…','ok');
    startUpload();
  }
});

function attachUploadZone(){
  const uz=document.getElementById('upload-zone');
  if(!uz) return;
  uz.addEventListener('dragover',e=>{e.preventDefault();uz.classList.add('drag-over');});
  uz.addEventListener('dragleave',()=>uz.classList.remove('drag-over'));
  uz.addEventListener('drop',e=>{e.preventDefault();uz.classList.remove('drag-over');handleFiles(e.dataTransfer.files);});
  const fi=document.getElementById('file-input');
  if(fi) fi.addEventListener('change',function(){handleFiles(this.files);});
}
attachUploadZone();

// ── QR (img-based, no CDN library) ──
let currentQRUrl = '';
function renderBrandedQR(){
  if(!currentEvent) return;
  const url = `${window.location.origin}/e/${currentEvent.id}`;
  currentQRUrl = url;
  const encoded = encodeURIComponent(url);
  // White background QR — no JS library, no CDN, always works
  const src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encoded}&bgcolor=ffffff&color=1a1a18&margin=10&ecc=M`;
  const img = document.getElementById('qr-img');
  if(img) img.src = src;
  const nameEl = document.getElementById('qr-event-name');
  if(nameEl) nameEl.textContent = currentEvent.name;
}

function copyQR(){
  navigator.clipboard.writeText(currentQRUrl).then(()=>showBanner('Link copied!'));
}
async function shareQR(){
  if(!currentEvent) return;
  const shareText = `🎉 Visit the album and find key photos and your own photos!\n${currentEvent.name} — RaidCloud EventSnapAI`;
  if (navigator.share) {
    try {
      await navigator.share({ title: `${currentEvent.name} — EventSnapAI`, text: shareText, url: currentQRUrl });
    } catch(e) { if(e.name !== 'AbortError') copyQR(); }
  } else {
    copyQR();
    showBanner('Link copied! (Share not supported on this browser)');
  }
}

async function downloadQR(){
  if(!currentQRUrl) return;
  const qrImgUrl = `https://api.qrserver.com/v1/create-qr-code/?size=500x500&data=${encodeURIComponent(currentQRUrl)}&color=000000&bgcolor=ffffff&margin=0`;
  try {
    const res = await fetch(qrImgUrl);
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `QR_${currentEvent.name}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
  } catch(e) {
    window.open(qrImgUrl, '_blank');
  }
}

// ── Manager Favorites ──
let mgrFavSet = new Set();

async function loadMgrFavorites(){
  mgrFavSet.clear();
  if(!currentEvent) return;
  try{
    const r=await apiFetch(`/favorites/${currentEvent.id}`);
    if(!r.ok) return;
    const favs=await r.json();
    favs.forEach(f=>mgrFavSet.add(f.photo_id));
  }catch(e){if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(e.message))console.error('Load mgr favs error',e);}
}

// Guards syncFavorites from overwriting optimistic UI for 15s after a toggle
let _mgrFavSyncPaused = false;
let _mgrFavSyncPauseTimer = null;

async function toggleMgrFav(photoId){
  if(!currentEvent) return;
  const isFav = mgrFavSet.has(photoId);
  const willBeFav = !isFav;

  // Optimistic UI
  const btns = document.querySelectorAll(`[data-fav-id="${photoId}"]`);
  btns.forEach(btn => {
    btn.classList.add('pop-anim');
    setTimeout(() => btn.classList.remove('pop-anim'), 300);
    btn.classList.toggle('active', willBeFav);
    btn.textContent = willBeFav ? '♥' : '♡';
  });
  if (willBeFav) mgrFavSet.add(photoId); else mgrFavSet.delete(photoId);

  // Pause sync for 15s
  _mgrFavSyncPaused = true;
  clearTimeout(_mgrFavSyncPauseTimer);
  _mgrFavSyncPauseTimer = setTimeout(() => { _mgrFavSyncPaused = false; }, 15000);

  try{
    if(isFav){
      await apiFetch(`/favorites/${currentEvent.id}/${photoId}`, {method:'DELETE'});
    } else {
      const r = await apiFetch(`/favorites/${currentEvent.id}/${photoId}`, {method:'POST'});
      if(!r.ok){ const d=await r.json().catch(()=>({})); showBanner(d.error||'Failed','err'); throw new Error(); }
    }
    if (!willBeFav && document.querySelector('.tab.active')?.dataset.tab === 'favorites') {
      renderMgrFavorites();
    }
  } catch(e){
    // Rollback
    if(willBeFav) mgrFavSet.delete(photoId); else mgrFavSet.add(photoId);
    btns.forEach(btn => {
      btn.classList.toggle('active', isFav);
      btn.textContent = isFav ? '♥' : '♡';
    });
    if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to update favorite', 'err');
  }
}

async function syncFavorites() {
  if(!currentEvent) return;
  if (_mgrFavSyncPaused) return;
  try {
    const r = await apiFetch(`/favorites/${currentEvent.id}`);
    if(!r.ok) return;
    const favs = await r.json();
    const newFavSet = new Set(favs.map(f => f.photo_id));
    let changed = false;
    if (newFavSet.size !== mgrFavSet.size) changed = true;
    else { for (let id of newFavSet) if (!mgrFavSet.has(id)) { changed = true; break; } }
    if (changed) {
      mgrFavSet = newFavSet;
      document.querySelectorAll('.fav-btn').forEach(btn => {
        const id = btn.dataset.favId;
        if(id) {
          const act = mgrFavSet.has(id);
          btn.classList.toggle('active', act);
          btn.textContent = act ? '♥' : '♡';
        }
      });
      if (document.querySelector('.tab.active')?.dataset.tab === 'favorites') renderMgrFavorites();
    }
  } catch(e) {}
}

function renderMgrFavorites(){
  const lib=document.getElementById('mgr-fav-library');
  const countEl=document.getElementById('mgr-fav-count');
  const dlBtn=document.getElementById('dl-mgr-favs');
  if(mgrFavSet.size===0){
    lib.innerHTML='<div class="empty"><div class="empty-icon">♡</div><div class="empty-title">No favorites yet</div><div style="font-size:13px;color:var(--muted);margin-top:.5rem">Tap the heart on any photo in Library to add it to favorites.</div></div>';
    countEl.textContent=''; dlBtn.style.display='none'; return;
  }
  countEl.textContent=`${mgrFavSet.size} favorite${mgrFavSet.size!==1?'s':''}`;
  dlBtn.style.display='inline-flex';
  const isPaid = currentEvent?.allow_paid_download;
  const favPhotos=mgrAllPhotos.filter(p=>mgrFavSet.has(p.id));
  lib.innerHTML=`<div class="photo-grid">${favPhotos.map(p=>`
    <div class="photo-thumb">
      <img src="${p.thumbUrl}" loading="lazy">
      <button class="fav-btn active" data-fav-id="${p.id}" onclick="event.stopPropagation();toggleMgrFav('${p.id}')">♥</button>
      ${isPaid && mgrPaidPhotoSet.has(p.id) ? '<span class="paid-badge" style="top:auto;bottom:5px;left:5px">₹ Sold</span>' : ''}
    </div>
  `).join('')}</div>`;
}


async function downloadMgrFavs(){
  const favPhotos=mgrAllPhotos.filter(p=>mgrFavSet.has(p.id));
  for(let i=0;i<favPhotos.length;i++){
    try{
      const res=await fetch(favPhotos[i].thumbUrl);
      const blob=await res.blob();
      const blobUrl=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=blobUrl; a.download=`favorite-${i+1}.jpg`;
      document.body.appendChild(a); a.click();
      document.body.removeChild(a);
      setTimeout(()=>URL.revokeObjectURL(blobUrl),10000);
    }catch{}
    await new Promise(r=>setTimeout(r,400));
  }
}
function startMgrNotifPolling() {
  mgrLastNotifCheck = new Date().toISOString();
  pollMgrNotifications();
  mgrNotifPollInterval = setInterval(pollMgrNotifications, 30_000);
}

async function pollMgrNotifications() {
  try {
    const [countR, listR] = await Promise.all([
      apiFetch('/notifications/my/unread-count'),
      apiFetch('/notifications/my'),
    ]);
    if (!countR.ok || !listR.ok) return;

    const { count } = await countR.json();
    mgrNotifData = await listR.json();

    const badge = document.getElementById('mgr-notif-badge');
    if (badge) badge.style.display = count > 0 ? 'block' : 'none';

    const newOnes = mgrNotifData.filter(n =>
      !n.is_read && new Date(n.created_at) > new Date(mgrLastNotifCheck)
    );
    if (newOnes.length > 0) showMgrToast(newOnes[0]);

    mgrLastNotifCheck = new Date().toISOString();
    renderMgrNotifList();
  } catch(_) {}
}

function showMgrToast(notif) {
  document.getElementById('mgr-toast-title').textContent = notif.title;
  document.getElementById('mgr-toast-body').textContent = notif.body;
  const toast = document.getElementById('mgr-notif-toast');
  toast.style.display = 'block';
  clearTimeout(mgrToastTimer);
  mgrToastTimer = setTimeout(closeMgrToast, 4000);
}

function closeMgrToast() {
  document.getElementById('mgr-notif-toast').style.display = 'none';
}

function toggleMgrNotifPanel() {
  const panel = document.getElementById('mgr-notif-panel');
  panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
  if (panel.style.display === 'block') renderMgrNotifList();
}

function filterMgrNotif(f) {
  mgrNotifFilter = f;
  ['all','unread','pinned'].forEach(x => {
    document.getElementById(`mn-filter-${x}`)?.classList.toggle('btn-primary', x === f);
  });
  renderMgrNotifList();
}

function renderMgrNotifList() {
  const el = document.getElementById('mgr-notif-list');
  if (!el) return;
  let items = mgrNotifData;
  if (mgrNotifFilter === 'unread') items = items.filter(n => !n.is_read);
  if (mgrNotifFilter === 'pinned') items = items.filter(n => n.is_pinned);

  if (!items.length) { el.innerHTML = '<p style="color:var(--hint);text-align:center;margin-top:32px">No notifications</p>'; return; }

  el.innerHTML = items.map(n => `
    <div style="
      background:${n.is_read?'transparent':'rgba(99,102,241,0.08)'};
      border:1px solid ${n.is_pinned?'#f59e0b':n.is_read?'var(--border)':'rgba(99,102,241,0.3)'};
      border-radius:10px; padding:14px; margin-bottom:10px;
    ">
      <div style="font-weight:600;font-size:14px;margin-bottom:4px">${esc(n.title)}</div>
      <div style="font-size:13px;color:var(--hint);white-space:pre-wrap;margin-bottom:8px">${esc(n.body)}</div>
      <div style="font-size:11px;color:var(--hint);display:flex;align-items:center;justify-content:space-between">
        <span>${n.sender_name ? `From: ${esc(n.sender_name)}` : 'From: Admin'} · ${new Date(n.created_at).toLocaleString('en-IN')}</span>
        <div style="display:flex;gap:6px">
          ${n.is_read ? '' : `<button class="btn btn-sm btn-primary" onclick="markMgrNotifRead('${n.id}')" style="font-size:11px;padding:3px 8px">Read</button>`}
          <button class="btn btn-sm" onclick="pinMgrNotif('${n.id}')" title="${n.is_pinned?'Unpin':'Pin'}" style="font-size:11px;padding:3px 8px">${n.is_pinned?'📌':'📍'}</button>
          <button class="btn btn-sm" onclick="discardMgrNotif('${n.id}')" title="Discard" style="font-size:11px;padding:3px 8px;color:var(--err)">✕</button>
        </div>
      </div>
    </div>
  `).join('');
}

async function markMgrNotifRead(id) {
  await apiFetch(`/notifications/${id}/read`, { method: 'PATCH' });
  pollMgrNotifications();
}
async function pinMgrNotif(id) {
  await apiFetch(`/notifications/${id}/pin`, { method: 'PATCH' });
  pollMgrNotifications();
}
async function discardMgrNotif(id) {
  await apiFetch(`/notifications/${id}/discard`, { method: 'PATCH' });
  pollMgrNotifications();
}

// ── Premium Feature Flags ──
/**
 * Fetches the latest feature flags from /auth/me.
 * Called once per event-open (60s max refresh window by design).
 * Does NOT force re-login on failure \u2014 silently leaves flags at their last known value.
 */
async function refreshUserFlags(){
  try{
    const r = await apiFetch('/auth/me');
    if(!r.ok) return;
    const me = await r.json();
    featureManualCompression = !!me.featureManualCompression;
    featureAlbum = !!me.featureAlbum;
    featureCollabEvents = !!me.featureCollabEvents;
  }catch(_){ /* non-critical \u2014 flags keep their last value */ }
}

// ── Compression Panel (Premium) ──
/**
 * Maps JPEG quality (0\u2013100) to a human-readable max resolution label.
 * Mirrors the server-side qualityToMaxResolution in src/services/imageUtils.js.
 * Keep in sync if calibration changes.
 */
function qualityToResLabel(q){
  q = Math.max(0, Math.min(100, parseInt(q,10)));
  let px;
  if(q >= 92) px = Math.round(2500 + ((q-92)/8)*1500);
  else if(q >= 82) px = Math.round(1920 + ((q-82)/10)*580);
  else px = 1920;
  return `\u2248 ${px.toLocaleString()}px`;
}

function updateQualityDisplay(value){
  const qEl = document.getElementById('quality-value');
  const rEl = document.getElementById('quality-res');
  if(qEl) qEl.textContent = value;
  if(rEl) rEl.textContent = qualityToResLabel(value);
}

async function saveQuality(){
  if(!currentEvent) return;
  const slider = document.getElementById('quality-slider');
  const msgEl  = document.getElementById('quality-save-msg');
  const btn    = document.getElementById('quality-save-btn');
  if(!slider) return;
  const q = parseInt(slider.value, 10);
  btn.disabled = true;
  try{
    const r = await apiFetch(`/events/${currentEvent.id}/quality`,{
      method:'PATCH',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({quality:q})
    });
    if(!r.ok){
      const d = await r.json().catch(()=>({}));
      if(d.upgradeRequired){
        if(msgEl){ msgEl.textContent='\ud83d\udd12 Premium feature not enabled.'; msgEl.style.color='#d97706'; msgEl.style.display='block'; }
        return;
      }
      showBanner(d.error||'Failed to save quality','err');
      return;
    }
    currentEvent.jpeg_quality = q;
    if(msgEl){ msgEl.textContent=`\u2714 Quality set to ${q}. Takes effect on next upload.`; msgEl.style.color='var(--ok)'; msgEl.style.display='block'; }
    setTimeout(()=>{ if(msgEl) msgEl.style.display='none'; }, 4000);
  }catch(e){ if(!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to save quality','err'); }
  finally{ btn.disabled=false; }
}

async function resetQuality(){
  if(!currentEvent) return;
  try{
    const r = await apiFetch(`/events/${currentEvent.id}/quality`,{
      method:'PATCH',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({quality:null})
    });
    if(!r.ok){ const d=await r.json().catch(()=>({})); showBanner(d.error||'Failed to reset','err'); return; }
    currentEvent.jpeg_quality = null;
    const slider = document.getElementById('quality-slider');
    if(slider){ slider.value=82; updateQualityDisplay(82); }
    const msgEl = document.getElementById('quality-save-msg');
    if(msgEl){ msgEl.textContent='\u2714 Reset to system default (82).'; msgEl.style.color='var(--ok)'; msgEl.style.display='block'; }
    setTimeout(()=>{ if(msgEl) msgEl.style.display='none'; }, 4000);
  }catch(e){ if(!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to reset quality','err'); }
}

// ── Album (Premium) ──
async function loadMgrAlbum(){
  if(!currentEvent) return;
  const gateEl    = document.getElementById('mgr-album-gate');
  const contentEl = document.getElementById('mgr-album-content');
  const libEl     = document.getElementById('mgr-album-library');
  const countEl   = document.getElementById('mgr-album-count');
  const dlBtn     = document.getElementById('dl-mgr-album');

  if(!featureAlbum){
    if(gateEl) gateEl.style.display='block';
    if(contentEl) contentEl.style.display='none';
    return;
  }
  if(gateEl) gateEl.style.display='none';
  if(contentEl) contentEl.style.display='block';
  if(libEl) libEl.innerHTML=`<div class="skel-grid">${Array(8).fill('<div class="skel-thumb skeleton"></div>').join('')}</div>`;

  try{
    // Load album photo IDs (for bookmark states)
    const idR = await apiFetch(`/album/${currentEvent.id}`);
    if(idR.ok) mgrAlbumSet = new Set((await idR.json()).map(r=>r.photo_id));

    // Load full album photos with presigned URLs
    const r = await apiFetch(`/album/${currentEvent.id}/photos`);
    if(!r.ok){ if(libEl) libEl.innerHTML='<div class="empty"><div class="empty-icon">\ud83d\udcda</div><div class="empty-title">Could not load album</div></div>'; return; }
    mgrAlbumPhotos = await r.json();

    if(countEl) countEl.textContent = `${mgrAlbumPhotos.length} photo${mgrAlbumPhotos.length!==1?'s':''} in album`;
    if(dlBtn) dlBtn.style.display=mgrAlbumPhotos.length?'inline-flex':'none';

    if(!mgrAlbumPhotos.length){
      if(libEl) libEl.innerHTML='<div class="empty"><div class="empty-icon">\ud83d\udcda</div><div class="empty-title">No photos in album yet</div><div style="font-size:13px;color:var(--muted);margin-top:.5rem">Bookmark photos from the Library tab to add them here.</div></div>';
      return;
    }

    const isPaid = currentEvent?.allow_paid_download;
    if(libEl) libEl.innerHTML=`<div class="photo-grid">${mgrAlbumPhotos.map(p=>`
      <div class="photo-thumb" style="position:relative">
        <img src="${p.thumbUrl}" loading="lazy" onerror="this.onerror=null;this.parentElement.innerHTML='<span>Error</span>'">
        <button class="fav-btn active" onclick="event.stopPropagation();toggleMgrAlbum('${p.id}')" title="Remove from album">📚</button>
        ${isPaid && mgrPaidPhotoSet.has(p.id) ? '<span class="paid-badge" style="top:auto;bottom:5px;left:5px">₹ Sold</span>' : ''}
      </div>`).join('')}</div>`;

  }catch(e){ if(!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to load album','err'); }
}

async function syncAlbum(){
  if(!currentEvent || !featureAlbum) return;
  try{
    const r = await apiFetch(`/album/${currentEvent.id}`);
    if(r.ok){
      mgrAlbumSet = new Set((await r.json()).map(r=>r.photo_id));
      document.querySelectorAll(`[data-album-id]`).forEach(btn=>{
        const pid = btn.dataset.albumId;
        const inSet = mgrAlbumSet.has(pid);
        btn.classList.toggle('active', inSet);
        btn.textContent = inSet ? '📚' : '📖';
        btn.style.background = inSet ? 'rgba(217,119,6,0.9)' : 'rgba(30,30,46,0.75)';
      });
    }
  }catch(_){}
}

async function toggleMgrAlbum(photoId){
  if(!currentEvent||!featureAlbum) return;
  try{
    if(mgrAlbumSet.has(photoId)){
      await apiFetch(`/album/${currentEvent.id}/${photoId}`,{method:'DELETE'});
      mgrAlbumSet.delete(photoId);
    } else {
      const r = await apiFetch(`/album/${currentEvent.id}/${photoId}`,{method:'POST'});
      if(!r.ok){ const d=await r.json().catch(()=>({})); showBanner(d.error||'Failed to add to album','err'); return; }
      mgrAlbumSet.add(photoId);
    }
    // Update bookmark buttons immediately in all visible tabs
    document.querySelectorAll(`[data-album-id="${photoId}"]`).forEach(btn=>{
      const inSet = mgrAlbumSet.has(photoId);
      btn.classList.toggle('active', inSet);
      btn.textContent = inSet ? '📚' : '📖';
      btn.style.background = inSet ? 'rgba(217,119,6,0.9)' : 'rgba(30,30,46,0.75)';
    });
    // If album tab is active, re-render it to reflect removal
    if(document.querySelector('.tab.active')?.dataset.tab === 'album'){
      setTimeout(()=>loadMgrAlbum(), 300);
    }
  }catch(e){ if(!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to update album','err'); }
}

async function downloadMgrAlbum(){
  if(!mgrAlbumPhotos.length) return;
  showBanner('Downloading album photos\u2026');
  for(const p of mgrAlbumPhotos){
    try{
      const a=document.createElement('a');
      a.href=p.fullUrl; a.download=p.rustfs_object_id||'photo.jpg';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      await new Promise(res=>setTimeout(res,400)); // brief delay to avoid browser throttling
    }catch(_){}
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// COLLABORATIVE EVENT SUPPORT
// ══════════════════════════════════════════════════════════════════════════════

// ── Create-Event: Collaborative Toggle ───────────────────────────────────────
let isCollabMode = false;
function toggleCollabMode() {
  // Hard gate: admin must have enabled the feature for this manager
  if (!featureCollabEvents) {
    alert('⛔ Collaborative events are disabled by admin. Please contact admin to enable this feature.');
    return;
  }
  isCollabMode = !isCollabMode;
  const btn = document.getElementById('collab-toggle');
  btn.setAttribute('aria-pressed', String(isCollabMode));
  btn.classList.toggle('active', isCollabMode);
}

// Patch submitCreateEvent to include isCollaborative
const _origSubmitCreateEvent = submitCreateEvent;
submitCreateEvent = async function() {
  const name       = document.getElementById('new-evt-name').value.trim();
  const bucketName = document.getElementById('new-evt-bucket').value.trim();
  const errEl      = document.getElementById('event-err');
  if (!name || !bucketName) { errEl.textContent='Name and Bucket ID are required.'; errEl.style.display='block'; return; }
  if (!/^[a-z0-9-]+$/.test(bucketName)) { errEl.textContent='Bucket ID must be lowercase alphanumeric with hyphens only.'; errEl.style.display='block'; return; }
  try {
    const res = await apiFetch('/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, bucketName, isCollaborative: isCollabMode })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create event');
    isCollabMode = false;
    const toggle = document.getElementById('collab-toggle');
    if (toggle) toggle.setAttribute('aria-pressed', 'false');
    closeCreateEvent();
    showBanner('Event created successfully');
    loadEvents();
  } catch (err) {
    if(!['ACCESS_REVOKED', 'SESSION_EXPIRED'].includes(err.message)){ errEl.textContent=err.message; errEl.style.display='block'; }
  }
};

// Reset collab toggle when modal closed
const _origCloseCreateEvent = closeCreateEvent;
closeCreateEvent = function() {
  isCollabMode = false;
  const toggle = document.getElementById('collab-toggle');
  if (toggle) toggle.setAttribute('aria-pressed', 'false');
  _origCloseCreateEvent();
};

// ── Event Cards: Collaborative Badge ─────────────────────────────────────────
const _origRenderEvents = renderEvents;
renderEvents = function(events) {
  const c = document.getElementById('events-list');
  if (!events.length) {
    c.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-icon">📸</div><div class="empty-title">No events yet</div><div style="font-size:13px;color:var(--muted);margin-top:.5rem">Create your first event to get started.</div></div>`;
    return;
  }
  c.innerHTML = events.map(e => `
    <div class="event-card" onclick="openEvent('${e.id}')">
      <div class="event-name">${esc(e.name)}</div>
      ${e.is_collaborative ? '<div class="collab-badge">👥 Collaborative</div>' : ''}
      <div class="event-meta">${e.bucket_name} · ${new Date(e.created_at).toLocaleDateString()}</div>
    </div>
  `).join('');
};

// ── Tab Visibility: Collaborative vs Normal ───────────────────────────────────
function applyCollabTabMode(isCollab) {
  document.querySelectorAll('.tab-normal-only').forEach(t => t.style.display = isCollab ? 'none' : '');
  document.querySelectorAll('.tab-collab-only').forEach(t => t.style.display = isCollab ? '' : 'none');
}

// ── Override switchTab for collaborative Members tab ──────────────────────────
const _origSwitchTab = switchTab;
switchTab = function(tab) {
  _origSwitchTab(tab);
  const el = document.getElementById('tab-members');
  if (el) el.style.display = tab === 'members' ? 'block' : 'none';
  if (tab === 'members' && currentEvent?.is_collaborative) loadMembers();
};

// ── Override openEvent to set collab mode ─────────────────────────────────────
const _origOpenEvent = openEvent;
openEvent = async function(eventId) {
  await _origOpenEvent(eventId);
  if (currentEvent) {
    applyCollabTabMode(!!currentEvent.is_collaborative);
    if (currentEvent.is_collaborative) await loadGroupFavIds();
  }
};

// ── Color & avatar helpers ────────────────────────────────────────────────────
const AVATAR_COLORS = ['#E24B4A','#4CAFE3','#10B981','#F59E0B','#8B5CF6','#EC4899','#14B8A6','#F97316','#6366F1','#84CC16'];
function avatarColor(name) {
  let hash = 0;
  for (let i = 0; i < (name||'').length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}
function initials(name) {
  if (!name) return '?';
  return name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
}
function uploaderBadgeHtml(uploaderName) {
  if (!uploaderName) return '';
  return `<div class="uploader-avatar" style="background:${avatarColor(uploaderName)}" title="${esc(uploaderName)}">${initials(uploaderName)}</div>`;
}

// ── Group Favorites ───────────────────────────────────────────────────────────
let mgrGroupFavSet = new Set();

async function loadGroupFavIds() {
  if (!currentEvent?.is_collaborative) return;
  try {
    const r = await apiFetch(`/collab/${currentEvent.id}/group-favorites/ids`);
    if (r.ok) mgrGroupFavSet = new Set(await r.json());
  } catch(_) {}
}

async function syncGroupFavs() {
  await loadGroupFavIds();
  document.querySelectorAll('[data-gfav-id]').forEach(btn => {
    const pid = btn.dataset.gfavId;
    const active = mgrGroupFavSet.has(pid);
    btn.classList.toggle('active', active);
    btn.title = active ? 'Remove from Group Favourites' : 'Mark as Group Favourite';
    btn.textContent = active ? '⭐' : '☆';
  });
}

async function toggleGroupFav(photoId) {
  if (!currentEvent?.is_collaborative) return;
  const isGroupFav = mgrGroupFavSet.has(photoId);
  const btns = document.querySelectorAll(`[data-gfav-id="${photoId}"]`);
  btns.forEach(btn => { btn.classList.toggle('active', !isGroupFav); btn.textContent = !isGroupFav ? '⭐' : '☆'; });
  try {
    if (isGroupFav) {
      await apiFetch(`/collab/${currentEvent.id}/group-favorites/${photoId}`, { method: 'DELETE' });
      mgrGroupFavSet.delete(photoId);
    } else {
      await apiFetch(`/collab/${currentEvent.id}/group-favorites/${photoId}`, { method: 'POST' });
      mgrGroupFavSet.add(photoId);
    }
  } catch(e) {
    btns.forEach(btn => { btn.classList.toggle('active', isGroupFav); btn.textContent = isGroupFav ? '⭐' : '☆'; });
  }
}

// ── Override renderLibrary for collaborative events ───────────────────────────
const _origRenderLibrary = renderLibrary;
renderLibrary = function(photos) {
  if (!currentEvent?.is_collaborative) { _origRenderLibrary(photos); return; }
  const lib = document.getElementById('photo-library');
  if (!photos.length) {
    lib.innerHTML = '<div class="empty"><div class="empty-icon">📷</div><div class="empty-title">No photos uploaded yet</div></div>';
    return;
  }
  // Uploader filter chips
  const uploaderMap = {};
  photos.forEach(p => { if (p.uploaded_by && p.uploader_name) uploaderMap[p.uploaded_by] = p.uploader_name; });
  let filterHtml = '';
  const uploaderEntries = Object.entries(uploaderMap);
  if (uploaderEntries.length > 1) {
    filterHtml = `<div class="filter-chips" id="lib-filter-chips">
      <button class="filter-chip active" data-uploader="" onclick="filterLibByUploader(this,'')">All</button>
      ${uploaderEntries.map(([uid, uname]) =>
        `<button class="filter-chip" data-uploader="${uid}" onclick="filterLibByUploader(this,'${uid}')">
          <span class="chip-avatar" style="background:${avatarColor(uname)}">${initials(uname)}</span>${esc(uname)}
        </button>`
      ).join('')}
    </div>`;
  }

  lib.innerHTML = filterHtml + `<div class="photo-grid" id="lib-photo-grid">${photos.map(p => `
    <div class="photo-thumb" style="position:relative" data-photo-id="${p.id}" data-uploader-id="${p.uploaded_by||''}">
      <img src="${p.thumbUrl}" loading="lazy"
           onerror="this.onerror=null;this.parentElement.style.display='none'">
      <button class="fav-btn ${mgrFavSet.has(p.id)?'active':''}" data-fav-id="${p.id}"
              onclick="event.stopPropagation();toggleMgrFav('${p.id}')" title="Personal favourite">
        ${mgrFavSet.has(p.id)?'♥':'♡'}
      </button>
      <button class="group-fav-btn ${mgrGroupFavSet.has(p.id)?'active':''}" data-gfav-id="${p.id}"
              onclick="event.stopPropagation();toggleGroupFav('${p.id}')"
              title="${mgrGroupFavSet.has(p.id)?'Remove from Group Favourites':'Mark as Group Favourite'}">
        ${mgrGroupFavSet.has(p.id)?'⭐':'☆'}
      </button>
      ${uploaderBadgeHtml(p.uploader_name)}
      <button class="del-btn" onclick="event.stopPropagation();deletePhoto('${p.id}','${esc(p.rustfs_object_id)}')" title="Delete">✕</button>
    </div>
  `).join('')}</div>`;
};

function filterLibByUploader(chipEl, uploaderId) {
  document.querySelectorAll('#lib-filter-chips .filter-chip').forEach(c => c.classList.remove('active'));
  chipEl.classList.add('active');
  document.querySelectorAll('#lib-photo-grid [data-photo-id]').forEach(card => {
    card.style.display = (!uploaderId || card.dataset.uploaderId === uploaderId) ? '' : 'none';
  });
}

// ── Member Management ─────────────────────────────────────────────────────────
let membersList = [];

function openAddMemberForm() {
  document.getElementById('add-member-form').style.display = 'block';
  document.getElementById('add-member-err').style.display  = 'none';
  document.getElementById('m-name').value = '';
  document.getElementById('m-user').value = '';
  document.getElementById('m-pass').value = '';
}
function closeAddMemberForm() { document.getElementById('add-member-form').style.display = 'none'; }

async function saveMember() {
  const displayName = document.getElementById('m-name').value.trim();
  const username    = document.getElementById('m-user').value.trim();
  const password    = document.getElementById('m-pass').value;
  const errEl       = document.getElementById('add-member-err');
  errEl.style.display = 'none';
  if (!displayName || !username || !password) { errEl.textContent = 'All fields are required'; errEl.style.display = 'block'; return; }
  if (password.length < 6) { errEl.textContent = 'Password must be at least 6 characters'; errEl.style.display = 'block'; return; }
  try {
    const res = await apiFetch(`/collab/${currentEvent.id}/members`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName, username, password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to add member');
    closeAddMemberForm();
    showBanner(`Member "${displayName}" added successfully`);
    loadMembers();
  } catch(err) {
    if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(err.message)) { errEl.textContent = err.message; errEl.style.display = 'block'; }
  }
}

async function loadMembers() {
  if (!currentEvent?.is_collaborative) return;
  const container = document.getElementById('members-list');
  container.innerHTML = `<div class="skel-grid">${Array(4).fill('<div class="skel-card skeleton" style="height:64px"></div>').join('')}</div>`;
  try {
    const r = await apiFetch(`/collab/${currentEvent.id}/members`);
    if (!r.ok) return;
    membersList = await r.json();
    renderMembersList();
    const hintEl = document.getElementById('members-count-hint');
    if (hintEl) hintEl.textContent = `${membersList.length} / 25 members`;
  } catch(e) {
    if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed to load members', 'err');
  }
}

function renderMembersList() {
  const container = document.getElementById('members-list');
  if (!membersList.length) {
    container.innerHTML = '<div class="empty"><div class="empty-icon">👥</div><div class="empty-title">No members yet</div><div style="font-size:13px;color:var(--muted);margin-top:.5rem">Add members so they can upload and view group photos.</div></div>';
    return;
  }
  container.innerHTML = membersList.map(m => {
    const color = avatarColor(m.display_name);
    const init  = initials(m.display_name);
    return `<div class="member-row" id="mrow-${m.id}">
      <div class="member-row-avatar" style="background:${color}">${init}</div>
      <div class="member-row-info">
        <div class="member-row-name">${esc(m.display_name)}</div>
        <div class="member-row-meta">
          @${esc(m.username)} · <strong>${m.photo_count}</strong> photo${m.photo_count !== 1 ? 's' : ''} uploaded ·
          ${m.can_upload ? '<span style="color:var(--ok)">✓ Can upload</span>' : '<span style="color:var(--err)">Upload locked</span>'}
        </div>
      </div>
      <div class="member-row-actions">
        <button class="btn btn-sm" onclick="resetMemberPw('${m.id}','${esc(m.display_name)}')" title="Reset password">🔑</button>
        <button class="btn btn-sm" onclick="toggleMemberUpload('${m.id}',${m.can_upload})" title="${m.can_upload ? 'Lock upload' : 'Allow upload'}">${m.can_upload ? '🔒' : '🔓'}</button>
        <button class="btn btn-sm" style="color:var(--err)" onclick="removeMember('${m.id}','${esc(m.display_name)}')" title="Remove member">✕</button>
      </div>
    </div>`;
  }).join('');
}

async function resetMemberPw(memberId, displayName) {
  const newPw = prompt(`Reset password for "${displayName}" (min 6 chars):`);
  if (!newPw || newPw.length < 6) { if (newPw !== null) showBanner('Password must be at least 6 characters', 'err'); return; }
  try {
    const res = await apiFetch(`/collab/${currentEvent.id}/members/${memberId}/password`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: newPw })
    });
    if (!res.ok) { const d = await res.json(); showBanner(d.error || 'Failed', 'err'); return; }
    showBanner(`Password reset for ${displayName}`);
  } catch(e) { if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed', 'err'); }
}

async function toggleMemberUpload(memberId, currentlyCanUpload) {
  try {
    const res = await apiFetch(`/collab/${currentEvent.id}/members/${memberId}/upload`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canUpload: !currentlyCanUpload })
    });
    if (!res.ok) { showBanner('Failed to update permissions', 'err'); return; }
    showBanner(!currentlyCanUpload ? 'Upload enabled for member' : 'Upload locked for member');
    loadMembers();
  } catch(e) { if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed', 'err'); }
}

async function removeMember(memberId, displayName) {
  if (!confirm(`Remove "${displayName}" from this event? They will lose access immediately.`)) return;
  try {
    const res = await apiFetch(`/collab/${currentEvent.id}/members/${memberId}`, { method: 'DELETE' });
    if (!res.ok) { showBanner('Failed to remove member', 'err'); return; }
    showBanner(`${displayName} removed`);
    loadMembers();
  } catch(e) { if (!['ACCESS_REVOKED','SESSION_EXPIRED'].includes(e.message)) showBanner('Failed', 'err'); }
}

// ── Collaborative QR notice ───────────────────────────────────────────────────
const _origRenderBrandedQR = renderBrandedQR;
renderBrandedQR = function() {
  _origRenderBrandedQR();
  const noticeId = 'collab-qr-notice';
  let notice = document.getElementById(noticeId);
  if (currentEvent?.is_collaborative) {
    if (!notice) {
      notice = document.createElement('p');
      notice.id = noticeId;
      notice.style.cssText = 'font-size:13px;color:var(--muted);margin-top:.75rem;text-align:center;background:var(--accent-l);border-radius:var(--r);padding:.5rem .75rem;border:.5px solid rgba(76,175,227,.3)';
      const qrTab = document.getElementById('tab-qr');
      if (qrTab) qrTab.appendChild(notice);
    }
    notice.textContent = '👥 Collaborative event — members scan this code and log in with their username & password to access the group album.';
    notice.style.display = '';
  } else {
    if (notice) notice.style.display = 'none';
  }
};

// ── Also sync group favs during regular 10s sync ─────────────────────────────
const _origSyncFavorites = syncFavorites;
syncFavorites = async function() {
  await _origSyncFavorites();
  if (currentEvent?.is_collaborative) await syncGroupFavs();
};
