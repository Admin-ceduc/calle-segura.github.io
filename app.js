(() => {
const API = (window.CALLE_SEGURA_API_URL || (location.protocol === 'file:' ? 'http://localhost:5000' : '')).replace(/\/+$/, '');
const API_UNCONFIGURED = location.hostname.endsWith('.github.io') && !API;
const BASE_PATH = window.CALLE_SEGURA_BASE_PATH || '/';
const loadUser = () => {
  try { return JSON.parse(localStorage.getItem('cs_user') || 'null'); }
  catch { localStorage.removeItem('cs_user'); return null; }
};
const CATS = {
  em: {
    Carabineros: ['Robo o asalto', 'Accidente', 'Persona en riesgo', 'Violencia intrafamiliar', 'Otro'],
    Bomberos: ['Incendio', 'Rescate', 'Fuga de gas', 'Accidente', 'Otro'],
    Ambulancia: ['Accidente', 'Emergencia médica', 'Persona en riesgo', 'Otro'],
    'Seguridad municipal': ['Robo o asalto', 'Persona en riesgo', 'Ruido molesto', 'Vandalismo', 'Otro'],
    Otro: ['Emergencia general', 'Otro']
  },
  pr: ['Luminaria apagada', 'Basura acumulada', 'Bache o vereda dañada', 'Grafiti', 'Otro']
};
const SERVICES = ['Carabineros', 'Bomberos', 'Ambulancia', 'Seguridad municipal', 'Otro'];
const STATUSES = ['Nuevo', 'Visto', 'En curso', 'Resuelto'];
// "Descartado" es moderación: reportes falsos u ofensivos. No cuenta en estadísticas ni sale en el mapa.
const DISCARDED = 'Descartado';
const STATUS_OPTIONS = [...STATUSES, DISCARDED];
const isActive = r => r.status !== DISCARDED;
const EMERGENCY_MIN_DESCRIPTION = 10;
const ROLE_LABELS = { citizen: 'Vecino/a', staff: 'Funcionario/a municipal', admin: 'Administrador/a' };
const LEBU_CENTER = [-37.6163, -73.6511];
const B = { minLat: -37.66, maxLat: -37.57, minLon: -73.70, maxLon: -73.60 };
const LEBU_BOUNDS = [[B.minLat, B.minLon], [B.maxLat, B.maxLon]];
const S = {
  user: loadUser(), reports: [], users: [], notifications: [],
  filter: 'all', muniSearch: '', muniStatus: 'all', muniType: 'all',
  muniPriority: 'all', muniAssignee: 'all',
  muniSort: localStorage.getItem('cs_muni_sort') === 'priority' ? 'priority' : 'recent',
  sel: null, type: 'em', pick: null, photo: null, form: {}, tracking: null
};
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
let idleTimer = null;
const $ = s => document.querySelector(s);
let pendingVerificationEmail = '';
let loginCodeEmail = '', loginCodeSent = false;
let pendingMfaToken = '';
const capitalize = s => String(s ?? '').trim().split(/\s+/).map(w => w.charAt(0).toLocaleUpperCase('es') + w.slice(1)).join(' ');
const personName = u => (u?.full_name ? capitalize(u.full_name) : u?.email || '');
const esc = v =>String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isStaff = () => S.user && ['staff', 'admin'].includes(S.user.role);
function resetIdleTimer() {
  if (idleTimer) window.clearTimeout(idleTimer);
  if (!S.user) return;
  idleTimer = window.setTimeout(async () => {
    if (!S.user) return;
    try { await api('/api/logout', { method: 'POST' }); } catch {}
    S.user = null; S.reports = []; S.users = []; S.notifications = [];
    localStorage.removeItem('cs_user');
    toast('Sesión cerrada por inactividad');
    go('/ingresar', true);
  }, IDLE_TIMEOUT_MS);
}
['click', 'keydown', 'pointerdown', 'touchstart', 'scroll'].forEach(eventName => {
  window.addEventListener(eventName, resetIdleTimer, { passive: true });
});

async function api(path, opts) {
  if (API_UNCONFIGURED) throw new Error('Calle Segura no está disponible por ahora. Intenta más tarde.');
  const headers = {};
  if (S.user?.token) headers.Authorization = `Bearer ${S.user.token}`;
  const fetchOptions = opts ? { ...opts, headers } : { headers };
  if (opts?.body instanceof FormData) {
    fetchOptions.body = opts.body;
  } else if (opts?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    fetchOptions.body = JSON.stringify(opts.body);
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 15000);
  let r, d;
  try {
    fetchOptions.signal = controller.signal;
    r = await fetch(API + path, fetchOptions);
    d = await r.json().catch(error => {
      if (error.name === 'AbortError') throw error;
      return {};
    });
  } catch (error) {
    // error.offline: no hubo respuesta (sin señal o se agotó el tiempo); se puede reintentar.
    if (error.name === 'AbortError') throw Object.assign(new Error('El servidor tardó demasiado en responder. Intenta nuevamente.'), { offline: true });
    // fetch lanza TypeError ("Failed to fetch") cuando no hay conexión: no mostrarlo en inglés.
    if (error instanceof TypeError) throw Object.assign(new Error('No hay conexión con Calle Segura. Revisa tu internet e intenta nuevamente.'), { offline: true });
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
  if (!r.ok) {
    const error = new Error(d.error || 'Algo falló en el servidor. Intenta nuevamente en unos minutos.');
    error.status = r.status;
    error.payload = d;
    throw error;
  }
  return d;
}

/* ---------- reportes sin señal ----------
   Si no hay conexión, el reporte (con su foto) queda guardado en el teléfono
   (IndexedDB) y se envía solo cuando vuelve la señal. El client_id hace que un
   reintento nunca cree el reporte dos veces en el servidor. */
const OUTBOX_DB = 'calle-segura-outbox';
let outboxItems = [], outboxFlushing = false;
function outboxStore(mode) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(OUTBOX_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('reports', { keyPath: 'client_id' });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('reports', mode);
      tx.oncomplete = () => open.result.close();
      resolve(tx.objectStore('reports'));
    };
  });
}
const idbRequest = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function loadOutbox() {
  try { outboxItems = await idbRequest((await outboxStore('readonly')).getAll()); } catch { outboxItems = []; }
  updateOutboxBanner();
  return outboxItems;
}
async function saveToOutbox(item) { await idbRequest((await outboxStore('readwrite')).put(item)); await loadOutbox(); }
async function removeFromOutbox(clientId) { await idbRequest((await outboxStore('readwrite')).delete(clientId)); await loadOutbox(); }
// Cada reporte se envía solo con la cuenta que lo creó.
const myOutbox = () => S.user ? outboxItems.filter(item => item.email === S.user.email) : [];
function newClientId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
function outboxBannerHtml() {
  const pending = myOutbox().length;
  if (pending) {
    return `<div class="outbox-banner" role="status"><span>📤 <b>${pending === 1 ? '1 reporte guardado' : `${pending} reportes guardados`}</b> en este teléfono. ${pending === 1 ? 'Se enviará' : 'Se enviarán'} solo cuando vuelva la señal.</span><button class="btn sm" type="button" data-outbox-retry>Reintentar ahora</button></div>`;
  }
  if (S.offline && S.user) return '<div class="outbox-banner" role="status"><span>📴 <b>Sin conexión.</b> Igual puedes crear un reporte: quedará guardado y se enviará cuando vuelva la señal.</span></div>';
  return '';
}
function updateOutboxBanner() {
  const banner = document.getElementById('outbox-banner');
  if (banner) banner.innerHTML = outboxBannerHtml();
}
function outboxBody(item) {
  const fields = { ...item.report, client_id: item.client_id };
  if (!item.photo) return fields;
  const body = new FormData();
  Object.entries(fields).forEach(([key, value]) => body.append(key, String(value)));
  body.append('photo', item.photo, item.photoName || 'foto.jpg');
  return body;
}
async function flushOutbox({ manual = false } = {}) {
  if (outboxFlushing || !S.user || !myOutbox().length) return;
  outboxFlushing = true;
  let sent = 0;
  try {
    for (const item of myOutbox()) {
      try {
        await api('/api/reports', { method: 'POST', body: outboxBody(item) });
        await removeFromOutbox(item.client_id);
        sent++;
      } catch (error) {
        // Sin señal, sesión vencida o servidor caído: se guarda y se reintenta más tarde.
        if (error.offline || error.status === 401 || error.status === 429 || error.status >= 500) {
          if (manual) toast(error.offline ? 'Todavía no hay señal. Lo seguiremos intentando solo.' : error.message);
          break;
        }
        // El servidor lo rechazó (p. ej. punto fuera de Lebu): reintentar no serviría.
        await removeFromOutbox(item.client_id);
        toast(`No se pudo enviar tu reporte guardado de «${item.report.category}»: ${error.message}`);
      }
    }
  } finally { outboxFlushing = false; }
  if (sent) {
    S.offline = false;
    toast(sent === 1 ? '📤 Se envió tu reporte guardado. ¡Gracias!' : `📤 Se enviaron ${sent} reportes guardados. ¡Gracias!`);
    if (['', 'mapa', 'perfil'].includes(routeFromLocation())) render();
  }
}
window.addEventListener('online', () => { S.offline = false; updateOutboxBanner(); flushOutbox(); });
window.addEventListener('offline', () => { S.offline = true; updateOutboxBanner(); });
window.setInterval(() => { if (myOutbox().length && navigator.onLine !== false) flushOutbox(); }, 30000);

async function showReportPhoto(button) {
  const reportId = button.dataset.viewPhoto;
  button.disabled = true;
  try {
    const headers = S.user?.token ? { Authorization: `Bearer ${S.user.token}` } : {};
    const response = await fetch(`${API}/api/reports/${reportId}/photo`, { headers });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || 'No se pudo cargar la foto');
    }
    const url = URL.createObjectURL(await response.blob());
    const dialog = document.createElement('dialog');
    dialog.className = 'photo-dialog';
    dialog.innerHTML = '<button type="button" class="btn ghost sm photo-dialog-close">Cerrar</button><img alt="Foto adjunta al reporte">';
    dialog.querySelector('img').src = url;
    dialog.querySelector('.photo-dialog-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => { URL.revokeObjectURL(url); dialog.remove(); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}
function toast(msg) {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; t.setAttribute('role', 'status');
  document.body.append(t); setTimeout(() => t.remove(), 2800);
}
function ago(s) {
  const m = Math.max(0, Math.round((Date.now() - new Date(s.replace(' ', 'T') + 'Z')) / 60000));
  if (m < 1) return 'ahora'; if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60); return h < 24 ? `hace ${h} h` : `hace ${Math.round(h / 24)} d`;
}
const tag = r => `<span class="tag t-${r.type}">${r.type === 'em' ? 'Emergencia' : 'Problema'}</span> <span class="tag s-${r.status.replace(' ', '-')}">${esc(r.status)}</span>`;

/* ---------- mapa de Lebu ---------- */
function mapHTML(kind = 'all') {
  const pick = kind === 'picker';
  return `<div class="leaflet-map ${pick ? 'pick' : ''}" id="${pick ? 'pickmap' : `map-${kind}`}" data-leaflet-map="${kind}" role="application" aria-label="Mapa de reportes de Lebu"></div>`;
}
function markerIcon(type) {
  return L.divIcon({
    className: 'report-marker-icon',
    html: `<span class="report-marker ${type}" aria-hidden="true"><span>✓</span></span>`,
    iconSize: [34, 44],
    iconAnchor: [17, 44],
    popupAnchor: [0, -40]
  });
}
let pickMap = null, pickLayer = null, pickPanelPlaceholder = null;
function drawPick(recenter) {
  if (!pickMap || !pickLayer || !S.pick || !document.body.contains(pickMap.getContainer())) return;
  const p = [S.pick.lat, S.pick.lon];
  pickLayer.clearLayers();
  L.circleMarker(p, { radius: 10, color: '#fff', weight: 4, fillColor: '#2D7DE0', fillOpacity: 1 }).addTo(pickLayer);
  L.circle(p, { radius: 35, color: '#2D7DE0', weight: 2, fill: false, opacity: .55 }).addTo(pickLayer);
  if (recenter) pickMap.setView(p, Math.max(pickMap.getZoom(), 16));
}
function setPick(lat, lon, recenter) {
  S.pick = { lat, lon };
  saveReportForm();
  drawPick(recenter);
  const hint = $('#pickhint');
  if (hint) hint.textContent = 'Lugar marcado. Para cambiarlo, toca otro punto del mapa.';
  updateDuplicateHint();
}
// Reportes repetidos: si ya hay uno abierto de la misma categoría muy cerca, lo
// mostramos antes de enviar. Los vecinos ven ubicaciones redondeadas (~100 m),
// por eso el radio es amplio. Es solo un aviso: igual se puede enviar.
const DUPLICATE_RADIUS_M = 200, DUPLICATE_MAX_AGE_DAYS = 14;
function metersBetween(a, b) {
  const rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(h));
}
function findDuplicateReport() {
  const category = $('#cat')?.value === 'Otro' ? $('#customcat')?.value.trim() : $('#cat')?.value;
  if (!S.pick || !category) return null;
  const since = Date.now() - DUPLICATE_MAX_AGE_DAYS * 864e5;
  return S.reports
    .filter(r => isActive(r) && r.status !== 'Resuelto' && r.category === category && reportDate(r.created_at) >= since)
    .map(r => ({ report: r, meters: metersBetween(S.pick, { lat: +r.latitude, lon: +r.longitude }) }))
    .filter(item => item.meters <= DUPLICATE_RADIUS_M)
    .sort((a, b) => a.meters - b.meters)[0] || null;
}
function updateDuplicateHint() {
  const box = $('#dup-hint');
  if (!box) return;
  const found = findDuplicateReport();
  if (!found) { box.hidden = true; box.innerHTML = ''; return; }
  const { report, meters } = found;
  const where = meters < 50 ? 'en este mismo lugar' : `a unos ${Math.round(meters / 10) * 10} m`;
  box.innerHTML = `<b>¿Es el mismo?</b> Ya hay un reporte de «${esc(report.category)}» ${where} (${ago(report.created_at)}, estado: ${esc(report.status)}). Si es el mismo ${report.type === 'em' ? 'caso' : 'problema'}, no hace falta reportarlo de nuevo${report.is_mine ? '' : ': la municipalidad ya está avisada'}. Si es otro o hay algo nuevo, envíalo igual.<div class="row-actions"><button class="btn ghost sm" type="button" data-dup-view="${report.id}">Ver ese reporte</button>${!report.is_mine && VOTABLE.includes(report.status) && report.my_vote !== 'confirm' ? `<button class="btn sm" type="button" data-vote="confirm" data-report="${report.id}">👍 Confirmar ese en vez de crear otro</button>` : ''}</div>`;
  box.hidden = false;
}
function setPickerExpanded(expanded) {
  const panel = $('#picker-panel');
  if (!panel) return;
  if (expanded && !pickPanelPlaceholder) {
    pickPanelPlaceholder = document.createComment('picker-panel');
    panel.parentNode.insertBefore(pickPanelPlaceholder, panel);
    document.body.append(panel);
  } else if (!expanded && pickPanelPlaceholder?.parentNode) {
    pickPanelPlaceholder.parentNode.insertBefore(panel, pickPanelPlaceholder);
    pickPanelPlaceholder.remove();
    pickPanelPlaceholder = null;
  }
  panel.classList.toggle('expanded', expanded);
  document.body.classList.toggle('map-expanded', expanded);
  const openButton = $('#open-picker');
  if (openButton) openButton.hidden = expanded;
  const closeButton = $('#close-picker');
  if (closeButton) closeButton.hidden = !expanded;
  if (expanded) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    closeButton?.focus();
  } else {
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
    $('#pickmap')?.focus();
  }
  window.setTimeout(() => pickMap?.invalidateSize(), 0);
}
function initMaps() {
  if (!window.L) return;
  document.querySelectorAll('[data-leaflet-map]').forEach(el => {
    if (el._leaflet_id) return;
    const kind = el.dataset.leafletMap;
    const pick = kind === 'picker';
    const active = S.reports.filter(isActive);
    const list = kind === 'filtered' ? active.filter(r => S.filter === 'all' || r.type === S.filter)
      : kind === 'single' ? (S.single ? [S.single] : []) : active;
    const point = pick ? S.pick : null;
    const selectedReport = kind === 'single' ? list[0] : null;
    const center = point ? [point.lat, point.lon] : selectedReport ? [selectedReport.latitude, selectedReport.longitude] : LEBU_CENTER;
    const map = L.map(el, { zoomControl: true, maxBounds: LEBU_BOUNDS, maxBoundsViscosity: 1 }).setView(center, point ? 16 : selectedReport ? 17 : 14);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    const markerBounds = [];
    list.forEach(r => {
      const position = [r.latitude, r.longitude];
      markerBounds.push(position);
      const marker = L.marker(position, { icon: markerIcon(r.type), title: r.category }).addTo(map);
      const service = r.type === 'em' && r.emergency_service ? `<br><small>Servicio: ${esc(r.emergency_service)}</small>` : '';
      if (kind === 'single') marker.bindPopup(`<strong>${esc(r.category)}</strong>${service}<br><small>${esc(r.address || 'Sin dirección')}</small>`);
      if (!pick && kind !== 'single') marker.on('click', () => {
        go(isStaff() ? `/muni/reporte/${r.id}` : `/reporte/${r.id}`);
      });
      if (!pick && S.sel === r.id) marker.openPopup();
    });
    if (pick) {
      pickMap = map;
      pickLayer = L.layerGroup().addTo(map);
      drawPick(false);
      map.on('click', e => {
        setPick(e.latlng.lat, e.latlng.lng, false);
        setPickerExpanded(true);
      });
    } else if (!selectedReport && markerBounds.length > 1) {
      map.fitBounds(markerBounds, { padding: [28, 28], maxZoom: 14 });
    }
    window.setTimeout(() => map.invalidateSize(), 0);
  });
}

/* ---------- cascarón ---------- */
const icons = {
  grid: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  person: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  finger: '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4M14 13.12c0 2.38 0 6.38-1 8.88M17.29 21.02c.12-.6.43-2.3.5-3.02M2 12a10 10 0 0 1 18-6M2 16h.01M21.8 16c.2-2 .131-5.354 0-6M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2M8.65 22c.21-.66.45-1.32.57-2M9 6.8a6 6 0 0 1 9 5.2v2"/>',
  face: '<path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2M2 2l20 20"/>'
};
const ico = k => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[k]}</svg>`;

/* ---------- tema: automático (según el teléfono), claro u oscuro ---------- */
const THEME_KEY = 'cs_theme';
const darkQuery = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : { matches: false };
function themePref() {
  try { const t = localStorage.getItem(THEME_KEY); return t === 'light' || t === 'dark' ? t : 'auto'; } catch { return 'auto'; }
}
function effectiveTheme() {
  const pref = themePref();
  return pref === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : pref;
}
function themeButton() {
  const dark = effectiveTheme() === 'dark';
  const label = dark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro';
  return `<button class="theme-btn" type="button" data-theme-toggle title="${label}" aria-label="${label}">${ico(dark ? 'sun' : 'moon')}</button>`;
}
function applyTheme(pref) {
  try { pref === 'auto' ? localStorage.removeItem(THEME_KEY) : localStorage.setItem(THEME_KEY, pref); } catch {}
  if (pref === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = pref;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', effectiveTheme() === 'dark' ? '#0B1735' : '#122B68');
  // Actualiza los controles en su lugar, sin volver a dibujar la vista (no se pierde lo escrito).
  document.querySelectorAll('[data-theme-toggle]').forEach(button => { button.outerHTML = themeButton(); });
  document.querySelectorAll('[data-theme-set]').forEach(button => {
    const on = button.dataset.themeSet === pref;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  });
}
darkQuery.addEventListener?.('change', () => { if (themePref() === 'auto') applyTheme('auto'); });
applyTheme(themePref());

function shell(route, body) {
  const on = r => route === r ? 'on' : '';
  // En las pantallas de ingreso el botón "Ingresar" de arriba sobra.
  const authRoute = ['ingresar', 'ingresar-codigo', 'registrar', 'verificar-correo', 'mfa'].includes(route);
  const who = S.user ? `<a class="ava" href="#/perfil" title="Ver perfil de ${esc(S.user.email)}" aria-label="Ver mi perfil">${esc(S.user.email[0].toUpperCase())}</a>` : authRoute ? '' : '<a class="btn pr sm" href="#/ingresar">Ingresar</a>';
  return `<header><div class="bar"><a class="logo" href="#/"><img src="logo-mark.svg?v=2" alt=""><span>Calle Segura</span></a>
    <nav aria-label="Principal"><a class="${on('')}" href="#/">Inicio</a><a class="${on('mapa')}" href="#/mapa">Mapa</a><a class="${on('reportar')}" href="#/reportar">Reportar</a>${isStaff() ? '<a href="#/muni">Panel municipal</a>' : ''}</nav>${themeButton()}${who}</div></header>
    <main class="view"><div id="outbox-banner">${outboxBannerHtml()}</div>${body}${route === 'privacidad' ? '' : '<p class="legal"><a href="#/privacidad">Política de privacidad</a></p>'}</main>`;
}
function muniShell(route, body) {
  const on = r => route === r ? 'on' : '';
  const nuevos = S.reports.filter(r => r.status === 'Nuevo').length;
  return `<div class="muni"><nav class="rail" aria-label="Navegación municipal">
    <a class="lg" href="#/muni"><img src="logo-calle-segura.png" alt=""><span>Calle Segura</span></a>
    <a class="${on('muni')}" href="#/muni" title="Resumen">${ico('grid')}<span>Resumen</span>${liveBadgeHtml()}</a>
    <a class="${on('muni/reportes')}" href="#/muni/reportes" title="Reportes">${ico('list')}<span>Reportes</span>${nuevos ? `<span class="badge">${nuevos}</span>` : ''}</a>
    <a class="${on('muni/usuarios')}" href="#/muni/usuarios" title="Usuarios">${ico('users')}<span>Usuarios</span></a>
    <a class="me ${on('perfil')}" href="#/perfil" title="Mi perfil" aria-label="Mi perfil">${ico('person')}<span>Mi perfil</span></a>
    ${themeButton()}<a class="out" href="#/salir" title="Salir" aria-label="Cerrar sesión">${ico('out')}<span>Cerrar sesión</span></a></nav>
    <div class="mmain view">${body}</div></div>`;
}

/* ---------- vistas ciudadano ---------- */
function stats(list) {
  const n = f => list.filter(f).length;
  return `<div class="stats"><div class="dk"><b>${list.length}</b><span>Reportes</span></div><div><b>${n(r => r.type === 'em')}</b><span>Emergencias</span></div><div><b>${n(r => r.type === 'pr')}</b><span>Problemas</span></div><div><b>${n(r => r.status === 'Resuelto')}</b><span>Resueltos</span></div></div>`;
}
// Reportes de ejemplo (no están en la base de datos): muestran cómo se ve un
// reporte con foto mientras todavía hay pocos reportes reales destacados.
const EXAMPLE_REPORTS = [
  { id: 'ejemplo-1', example: true, type: 'pr', category: 'Bache o vereda dañada', status: 'En curso', priority: 'Normal',
    description: 'Hoyo grande en la calzada, de casi un metro. De noche no se ve y ya cayó un ciclista. Pusimos un cono mientras tanto.',
    address: 'Calle Prat con Av. Matta', latitude: -37.6089, longitude: -73.6512, photo: 'ejemplo-bache.svg', confirm_count: 7, gone_count: 0, when: 'Hace 2 días' },
  { id: 'ejemplo-2', example: true, type: 'pr', category: 'Luminaria apagada', status: 'Visto', priority: 'Normal',
    description: 'Tres postes seguidos sin luz en la cuadra. De noche queda muy oscuro y la gente evita pasar.',
    address: 'Av. Santa Rosa con Calle Lira', latitude: -37.6118, longitude: -73.6468, photo: 'ejemplo-luminaria.svg', confirm_count: 4, gone_count: 0, when: 'Hace 5 días' },
  { id: 'ejemplo-3', example: true, type: 'pr', category: 'Basura acumulada', status: 'Nuevo', priority: 'Normal',
    description: 'Bolsas de basura acumuladas en la esquina hace una semana. Los perros las rompen y la basura llega a la calle.',
    address: 'Esquina Saavedra con Pérez', latitude: -37.6066, longitude: -73.6551, photo: 'ejemplo-basura.svg', confirm_count: 3, gone_count: 1, when: 'Hace 1 día' }
];
const findReport = id => S.reports.find(r => String(r.id) === String(id)) || EXAMPLE_REPORTS.find(r => r.id === String(id));
// Destacados: abiertos, con más confirmaciones de vecinos, con foto visible y recientes.
function featuredReports() {
  // Solo reportes abiertos con foto visible; si faltan, se completan con los ejemplos.
  const real = S.reports.filter(r => isActive(r) && r.status !== 'Resuelto' && r.has_photo && r.can_view_photo)
    .map(r => ({ r, score: (r.confirm_count || 0) * 3 - (r.gone_count || 0) * 2 + (r.type === 'em' ? 2 : 0) - (Date.now() - reportDate(r.created_at)) / 864e5 }))
    .sort((a, b) => b.score - a.score).slice(0, 3).map(item => item.r);
  return [...real, ...EXAMPLE_REPORTS].slice(0, 3);
}
function photoHtml(r, cls) {
  if (r.example) return `<img class="${cls}" src="${r.photo}" alt="Imagen de ejemplo: ${esc(r.category)}" loading="lazy">`;
  if (r.has_photo && r.can_view_photo) return `<img class="${cls}" data-photo-src="${r.id}" alt="Foto del reporte: ${esc(r.category)}">`;
  return `<div class="${cls} no-photo ${r.type === 'em' ? 'em' : 'pr'}" aria-hidden="true">${r.type === 'em' ? '🚨' : '🛠'}</div>`;
}
function featuredHtml() {
  const list = featuredReports();
  return `<section class="featured"><div class="featured-head"><h2>Reportes <em>destacados</em></h2><a class="btn ghost sm" href="#/mapa">Ver todos en el mapa</a></div>
    <div class="featured-grid">${list.map(r => `<a class="featured-card" href="#/reporte/${esc(r.id)}" aria-label="Ver ficha: ${esc(r.category)}">
      ${photoHtml(r, 'featured-photo')}
      <div class="featured-body"><div class="featured-tags">${tag(r)}${r.example ? '<span class="tag example-tag">Ejemplo</span>' : ''}</div>
      <h3>${esc(r.category)}</h3><p>${esc((r.description || 'Sin descripción').slice(0, 110))}${(r.description || '').length > 110 ? '…' : ''}</p>
      <small>📍 ${esc(r.address || 'Sin dirección')} · ${r.example ? r.when : ago(r.created_at)}</small>${votesSummary(r)}</div></a>`).join('')}</div></section>`;
}
// Ficha completa de un reporte: foto, ubicación en mapa e información.
function vFicha(id) {
  const r = findReport(id);
  const back = `<a class="btn ghost sm" href="#/mapa" data-back>← Volver</a>`;
  if (!r) return `${back}<div class="box" style="margin-top:16px"><p class="hint">${!S.user ? 'Ingresa para ver los reportes de tu barrio.' : S.reports.length ? 'Este reporte no existe o ya no está disponible.' : 'Cargando reporte…'}</p>${!S.user ? '<a class="btn" href="#/ingresar">Ingresar</a>' : ''}</div>`;
  S.single = r; S.sel = r.id;
  const service = r.type === 'em' && r.emergency_service ? `<div><dt>Servicio</dt><dd>${esc(r.emergency_service)}</dd></div>` : '';
  const hasPicture = r.example || (r.has_photo && r.can_view_photo);
  const photo = hasPicture
    ? `<figure class="ficha-photo">${photoHtml(r, 'ficha-img')}${r.example ? '' : `<figcaption><button type="button" class="btn ghost sm" data-view-photo="${r.id}">🔍 Ver foto en pantalla completa</button></figcaption>`}</figure>`
    : `<div class="ficha-photo ficha-nophoto">${r.has_photo ? '📷 La foto de este reporte solo la ve la municipalidad.' : '📷 Este reporte no tiene foto.'}</div>`;
  return `<div class="ficha-top">${back}${r.example ? '<p class="example-banner">ℹ️ Este es un <b>reporte de ejemplo</b> para mostrar cómo funciona Calle Segura.</p>' : ''}</div>
    <article class="ficha" aria-labelledby="ficha-title">
      ${photo}
      <div class="ficha-info box">
        <div class="featured-tags">${tag(r)}${r.example ? '<span class="tag example-tag">Ejemplo</span>' : ''}</div>
        <h2 id="ficha-title">${esc(r.category)}${r.example ? '' : ` <small>#${r.id}</small>`}</h2>
        <p class="detail-desc">${esc(r.description || 'Sin descripción')}</p>
        <dl class="ficha-data">
          <div><dt>Reportado</dt><dd>${r.example ? r.when : ago(r.created_at)}</dd></div>
          <div><dt>Estado</dt><dd>${esc(r.status)}</dd></div>${service}
          <div><dt>Dirección</dt><dd>${esc(r.address || 'Sin dirección')}</dd></div>
        </dl>
        ${r.example ? votesSummary(r) : votesHtml(r)}
        ${r.is_mine ? `<div class="row-actions">${messagesButton(r, 'Conversación con la municipalidad')}</div>` : ''}
      </div>
      <section class="ficha-map box"><h3>Ubicación</h3>${mapHTML('single')}<p class="hint">${r.example || !r.is_mine ? 'La ubicación que ven los vecinos es aproximada, para cuidar la privacidad de quien reporta.' : 'Solo tú y la municipalidad ven la ubicación exacta.'}</p></section>
    </article>`;
}
function vInicio() {
  const passkeyAction = S.user ? `<button class="btn ghost" type="button" id="register-passkey">${ico('finger')} Activar ingreso con huella</button>` : '';
  const welcomePanel = S.user
    ? `<div class="herocard">${mapHTML('all')}</div>`
    : `<div class="hero-access box"><div class="access-icon">⌖</div><h3>Ingresa para continuar</h3><p>Para ver el mapa y reportar una situación necesitas iniciar sesión.</p><a class="btn pr full" href="#/ingresar">Ingresar</a><small>¿Primera vez? <a href="#/registrar">Crea una cuenta</a></small></div>`;
  return `<section class="hero"><div><h1>Tu calle, <em>más segura</em> entre todos.</h1>
    <p class="lead">Reporta emergencias y problemas de tu barrio en segundos y sigue cómo la municipalidad responde.</p>
    <div class="row"><a class="btn em" href="#/reportar">Reportar ahora</a><a class="btn ghost" href="#/mapa">Ver el mapa</a>${passkeyAction}</div>
    </div>
    ${welcomePanel}</section>
    ${featuredHtml()}
    ${stats(S.reports.filter(isActive))}
    <h2>Así funciona</h2><div class="steps">
    <div class="box"><div class="n">1</div><h3>Cuéntanos qué pasa</h3><p>Elige si es una emergencia o un problema del barrio y agrega detalles si los tienes.</p></div>
    <div class="box"><div class="n">2</div><h3>Marca el lugar</h3><p>Usa tu ubicación o toca el mapa donde ocurre.</p></div>
    <div class="box"><div class="n">3</div><h3>Sigue el estado</h3><p>En el mapa verás si tu reporte está nuevo, visto, en curso o resuelto.</p></div></div>`;
}
function reportCard(r) {
  const service = r.type === 'em' && r.emergency_service ? `<small>Servicio: ${esc(r.emergency_service)}</small>` : '';
  const photo = r.has_photo && r.can_view_photo ? `<button type="button" class="btn ghost sm photo-view" data-view-photo="${r.id}">📷 Ver foto</button>` : '';
  const detail = isStaff() ? `<a class="btn ghost sm" href="#/muni/reporte/${r.id}">Ver detalle</a>` : `<button type="button" class="btn ghost sm" data-pin="${r.id}">Ver detalle</button>`;
  return `<div class="card" data-card="${r.id}"><div class="top"><div>${tag(r)}</div><small>${ago(r.created_at)}</small></div><h3>${esc(r.category)}</h3>${service}<p>${esc(r.description || 'Sin descripción')}</p><small>${esc(r.address || 'Sin dirección')}</small>${votesSummary(r)}<div class="row-actions">${detail}${photo}${r.is_mine ? messagesButton(r, 'Conversación') : ''}</div></div>`;
}
// Validación de la comunidad: cuántos vecinos confirman o dicen que ya no está.
const VOTABLE = ['Nuevo', 'Visto', 'En curso'];
function votesSummary(r) {
  const yes = r.confirm_count || 0, gone = r.gone_count || 0;
  if (!yes && !gone) return '';
  return `<p class="votes-summary">${yes ? `👍 <b>${yes}</b> ${yes === 1 ? 'vecino confirma' : 'vecinos confirman'}` : ''}${yes && gone ? ' · ' : ''}${gone ? `👋 <b>${gone}</b> ${gone === 1 ? 'dice' : 'dicen'} que ya no está` : ''}</p>`;
}
function votesHtml(r) {
  if (r.is_mine) return `<div class="votes">${votesSummary(r) || '<p class="hint">Cuando otros vecinos confirmen tu reporte, lo verás aquí.</p>'}</div>`;
  if (isStaff() || !VOTABLE.includes(r.status)) return votesSummary(r);
  const btn = (vote, label) => `<button type="button" class="btn sm ${r.my_vote === vote ? 'on' : 'ghost'}" data-vote="${vote}" data-report="${r.id}" aria-pressed="${r.my_vote === vote}">${label}</button>`;
  return `<div class="votes"><p><b>¿Lo has visto?</b> Ayuda a confirmar si este reporte es real.</p><div class="row-actions">${btn('confirm', `👍 Sí, está ahí (${r.confirm_count || 0})`)}${btn('gone', `👋 Ya no está (${r.gone_count || 0})`)}</div>${r.my_vote ? '<small class="hint">Toca de nuevo tu respuesta para quitarla.</small>' : ''}</div>`;
}
async function sendVote(reportId, vote) {
  const report = S.reports.find(r => String(r.id) === String(reportId));
  if (!report) return;
  const next = report.my_vote === vote ? null : vote;
  try {
    const result = await api(`/api/reports/${reportId}/vote`, { method: 'POST', body: { vote: next } });
    Object.assign(report, result);
    toast(next === 'confirm' ? '¡Gracias! Confirmaste el reporte.' : next === 'gone' ? 'Gracias: avisaremos si varios vecinos dicen que ya no está.' : 'Quitaste tu respuesta.');
    render(true);
  } catch (error) { toast(error.message); }
}
// Detalle grande del reporte elegido, fuera del mapa (el mapa es chico).
function reportDetail(r) {
  const service = r.type === 'em' && r.emergency_service ? `<p><b>Servicio:</b> ${esc(r.emergency_service)}</p>` : '';
  const photo = r.has_photo && r.can_view_photo
    ? `<figure class="detail-photo"><img data-photo-src="${r.id}" alt="Foto del reporte: ${esc(r.category)}"><figcaption><button type="button" class="btn ghost sm" data-view-photo="${r.id}">🔍 Ver foto en grande</button></figcaption></figure>`
    : r.has_photo ? '<p class="hint">📷 Este reporte tiene una foto que solo ve la municipalidad.</p>' : '';
  return `<article class="box report-detail" id="report-detail" tabindex="-1" aria-labelledby="detail-title">
    <div class="top"><div>${tag(r)}</div><button type="button" class="btn ghost sm" data-clear-detail>✕ Cerrar</button></div>
    <h3 id="detail-title">${esc(r.category)} <small>#${r.id}</small></h3>
    <p class="hint">Reportado ${ago(r.created_at)}${r.updated_at && r.updated_at !== r.created_at ? ` · actualizado ${ago(r.updated_at)}` : ''}</p>
    ${service}<p class="detail-desc">${esc(r.description || 'Sin descripción')}</p>
    <p>📍 ${esc(r.address || 'Sin dirección')}</p>
    ${photo}${votesHtml(r)}
    ${r.is_mine ? `<div class="row-actions">${messagesButton(r, 'Conversación con la municipalidad')}</div>` : ''}
  </article>`;
}
// Carga las fotos que se muestran dentro de la página (necesitan la sesión).
const photoUrls = new Map();
async function loadInlinePhotos() {
  for (const img of document.querySelectorAll('img[data-photo-src]')) {
    const id = img.dataset.photoSrc;
    try {
      if (!photoUrls.has(id)) {
        const response = await fetch(`${API}/api/reports/${id}/photo`, { headers: S.user?.token ? { Authorization: `Bearer ${S.user.token}` } : {} });
        if (!response.ok) throw new Error();
        photoUrls.set(id, URL.createObjectURL(await response.blob()));
      }
      img.src = photoUrls.get(id);
    } catch { img.closest('figure')?.remove(); }
  }
}
function vMapa() {
  if (!S.user) return `<div class="auth box"><h2>Ingresa para ver el mapa</h2><p class="hint">Inicia sesión para ver los reportes de tu barrio y seguir los tuyos.</p><a class="btn full" style="margin-top:14px" href="#/ingresar">Ingresar</a></div>`;
  let confirmation = null;
  try { confirmation = JSON.parse(localStorage.getItem('cs_last_report') || 'null'); } catch { localStorage.removeItem('cs_last_report'); }
  const confirmationBanner = confirmation?.id
    ? `<aside class="report-confirmation" role="status"><div><b>Reporte recibido</b><span>Tu folio es <strong>#${esc(confirmation.id)}</strong>. Puedes revisar su ubicación y estado en el mapa.</span></div><button class="btn ghost sm" type="button" data-dismiss-report-confirmation aria-label="Cerrar confirmación">Cerrar</button></aside>`
    : '';
  const list = S.reports.filter(r => S.filter === 'all' || r.type === S.filter);
  const seg = [['all', 'Todos'], ['em', 'Emergencias'], ['pr', 'Problemas']].map(([k, l]) => `<button class="${S.filter === k ? 'on' : ''}" data-filter="${k}">${l}</button>`).join('');
  const shown = list;
  const reportAction = S.user
    ? '<a class="btn pr" href="#/reportar">Crear reporte</a>'
    : '<div class="map-login"><p class="hint">Para reportar necesitas ingresar.</p><a class="btn pr" href="#/ingresar">Ingresa para reportar</a></div>';
  const emptyList = { all: 'Todavía no hay reportes.', em: 'No hay emergencias reportadas.', pr: 'No hay problemas reportados.' }[S.filter] || 'No hay reportes.';
  return `${confirmationBanner}<h2>Mapa de <em>reportes</em></h2><div class="seg" role="group" aria-label="Filtrar reportes por tipo">${seg}</div>
    <div class="two"><div class="box">${mapHTML('filtered')}<p class="hint">Toca un pin o un reporte de la lista para ver su ficha completa, con foto y ubicación.</p>${reportAction}</div>
    <div>${shown.map(reportCard).join('') || `<p class="hint">${emptyList}</p>`}${S.tracking ? `<div class="box" style="margin-top:16px"><b>Seguimiento de emergencia activo</b><p class="hint">Tu ubicación se comparte mientras esta página permanezca abierta.</p><button class="btn ghost" type="button" data-stop-tracking>Detener seguimiento</button></div>` : ''}</div></div>`;
}
function vReportar() {
  if (!S.user) return `<div class="auth box"><h2>Ingresa para reportar</h2><p class="hint">Necesitas una cuenta para que podamos hacer seguimiento.</p><a class="btn full" style="margin-top:14px" href="#/ingresar">Ingresar</a></div>`;
  const f = S.form;
  const categories = S.type === 'em' ? (CATS.em[f.service || 'Carabineros'] || CATS.em.Carabineros) : CATS.pr;
  return `<h2 id="report-title">Nuevo <em>reporte</em></h2>
    <div class="report-progress" id="report-progress" aria-live="polite"><div class="report-progress-copy"><span id="report-step-current">1 de 3</span><b id="report-step-label">Tipo y categoría</b></div><div class="report-progress-track"><span id="report-progress-fill"></span></div></div>
    <div class="two report-layout" id="report-layout" data-report-step="1"><form class="box report-form" id="rform" novalidate>
    <section class="report-step" data-step="1" aria-label="Tipo y categoría">
    <label>Tipo</label><div class="types"><button type="button" class="em ${S.type === 'em' ? 'on' : ''}" data-type="em">🚨 Emergencia</button><button type="button" class="pr ${S.type === 'pr' ? 'on' : ''}" data-type="pr">🛠 Problema</button></div>
    <label id="service-label" for="service">Servicio de emergencia</label><select id="service">${SERVICES.map(service => `<option ${service === (f.service || 'Carabineros') ? 'selected' : ''}>${service}</option>`).join('')}</select>
    <label for="cat">¿Qué está pasando?</label><select id="cat">${categories.map(c => `<option ${c === f.category ? 'selected' : ''}>${c}</option>`).join('')}</select>
    <input id="customcat" value="${esc(f.customCat || '')}" placeholder="Ej: árbol caído" aria-label="Describe qué está pasando" maxlength="80" hidden>
    <div class="report-step-nav"><button class="btn ghost" type="button" data-report-back="1" hidden>Volver</button><button class="btn" type="button" data-report-next="2">Continuar</button></div>
    </section>
    <section class="report-step" data-step="2" aria-label="Detalles del reporte">
    <label for="desc" id="desc-label">Descripción (opcional)</label><textarea id="desc" maxlength="1000" aria-describedby="desc-hint" placeholder="Qué ves, desde cuándo, si hay personas en riesgo">${esc(f.desc || '')}</textarea><small class="hint" id="desc-hint" hidden>Obligatoria en emergencias: con una frase basta, por ejemplo «Choque de dos autos, hay un herido».</small>
    <label for="addr">Dirección o referencia (opcional)</label><input id="addr" value="${esc(f.addr || '')}" placeholder="Ej: Calle Prat con Calle Lira">
    <label class="hint report-track-label"><input id="track-location" type="checkbox" ${f.track ? 'checked' : ''}> <span>Compartir mi ubicación en vivo mientras esta página siga abierta, para que puedan ubicarte.</span></label>
    <div class="photo-upload" id="photo-field" hidden><label for="report-photo">Foto del lugar (opcional)</label><p class="hint">Tómala ahora o elígela de tu galería. JPG, PNG o WebP. La achicamos antes de enviarla para que suba rápido.</p><input id="report-photo" type="file" accept="image/jpeg,image/png,image/webp" capture="environment"><div class="photo-preview" id="photo-preview-wrap" hidden><img id="photo-preview" alt="Vista previa de la foto del reporte"><button class="btn ghost sm" type="button" data-remove-photo>Quitar foto</button></div><label class="hint report-track-label" id="photo-public-label"><input id="photo-public" type="checkbox"> <span>Mostrar la foto a los demás vecinos (así pueden confirmar lo que reportas). Evita que salgan caras o patentes.</span></label></div>
    <div class="report-step-nav"><button class="btn ghost" type="button" data-report-back="1">Volver</button><button class="btn" type="button" data-report-next="3">Elegir ubicación</button></div>
    </section>
    <button class="btn full report-submit report-submit-desktop ${S.type}" style="margin-top:18px" type="submit">Enviar reporte</button></form>
    <div class="box picker-panel" id="picker-panel"><div class="picker-head"><h3>Marca la ubicación</h3><div class="picker-head-actions"><button type="button" class="btn ghost sm" id="open-picker">Ampliar mapa</button><button type="button" class="btn ghost sm" id="close-picker" hidden>Cerrar mapa</button></div></div><button type="button" class="btn gps" id="usegps">⌖ Usar mi ubicación</button>${mapHTML('picker')}<p class="hint" id="pickhint">${S.pick ? 'Lugar marcado. Para cambiarlo, toca otro punto del mapa.' : 'Toca el mapa donde ocurre o usa tu ubicación.'}</p><div class="dup-hint" id="dup-hint" role="status" hidden></div>
    <div class="report-mobile-actions"><button class="btn ghost" type="button" data-report-back="2">Volver a detalles</button><button class="btn full report-submit ${S.type}" type="submit" form="rform">Enviar reporte</button></div></div></div>`;
}
function setCustomCategory() {
  const select = $('#cat'), input = $('#customcat');
  if (!select || !input) return;
  const custom = select.value === 'Otro';
  input.hidden = !custom;
  input.required = custom;
  if (!custom) input.value = '';
  // La ubicación en vivo solo existe para robos o asaltos: en lo demás no se muestra.
  const track = $('#track-location');
  if (track) {
    const show = S.type === 'em' && select.value === 'Robo o asalto';
    track.closest('label').hidden = !show;
    if (!show) track.checked = false;
  }
}
function clearReportPhoto() {
  S.photo = null;
  if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
  photoPreviewUrl = null;
  const input = $('#report-photo');
  if (input) input.value = '';
  const preview = $('#photo-preview');
  if (preview) { preview.removeAttribute('src'); preview.hidden = true; }
  const previewWrap = $('#photo-preview-wrap');
  if (previewWrap) previewWrap.hidden = true;
}
// Achica la foto (máx. 1600 px) y la vuelve a codificar como JPEG: pesa mucho menos
// con poca señal y pierde los metadatos EXIF (incluida la ubicación GPS de la cámara).
async function shrinkPhoto(file) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob) return file;
    return new File([blob], (file.name || 'foto').replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}
function setReportPhotoVisibility() {
  const field = $('#photo-field');
  if (!field) return;
  const allowed = S.type === 'pr' || $('#service')?.value === 'Bomberos';
  field.hidden = !allowed;
  // En emergencias la foto queda solo para la municipalidad (puede mostrar personas).
  const publicLabel = $('#photo-public-label');
  if (publicLabel) publicLabel.hidden = S.type !== 'pr';
  if (!allowed) clearReportPhoto();
}
let photoPreviewUrl = null;
function setEmergencyService() {
  const label = $('#service-label'), select = $('#service');
  if (!label || !select) return;
  const visible = S.type === 'em';
  label.hidden = !visible;
  select.hidden = !visible;
  select.required = visible;
  const descLabel = $('#desc-label'), desc = $('#desc'), descHint = $('#desc-hint');
  if (descLabel) descLabel.textContent = visible ? 'Describe la situación' : 'Descripción (opcional)';
  if (desc) desc.required = visible;
  if (descHint) descHint.hidden = !visible;
}
// Devuelve true si falta la descripción obligatoria de una emergencia (y avisa).
function emergencyDescriptionMissing() {
  if (S.type !== 'em') return false;
  const desc = $('#desc');
  if ((desc?.value.trim().length || 0) >= EMERGENCY_MIN_DESCRIPTION) return false;
  toast('Describe brevemente qué está pasando para que puedan ayudarte');
  setReportStep(2);
  desc?.focus();
  return true;
}
function setCategoryOptions(selected = '') {
  const select = $('#cat');
  if (!select) return;
  const service = $('#service')?.value || 'Carabineros';
  const categories = S.type === 'em' ? (CATS.em[service] || CATS.em.Carabineros) : CATS.pr;
  const chosen = categories.includes(selected) ? selected : categories[0];
  select.innerHTML = categories.map(category => `<option ${category === chosen ? 'selected' : ''}>${category}</option>`).join('');
}
function saveReportForm() {
  S.form = { desc: $('#desc')?.value || '', addr: $('#addr')?.value || '', customCat: $('#customcat')?.value || '', service: $('#service')?.value || '', category: $('#cat')?.value || '', track: $('#track-location')?.checked || false };
}
function setReportStep(step) {
  const layout = $('#report-layout');
  if (!layout) return;
  saveReportForm();
  layout.dataset.reportStep = String(step);
  const labels = { 1: 'Tipo y categoría', 2: 'Detalles', 3: 'Ubicación' };
  const current = $('#report-step-current');
  const label = $('#report-step-label');
  const progress = $('#report-progress-fill');
  if (current) current.textContent = `${step} de 3`;
  if (label) label.textContent = labels[step];
  if (progress) progress.style.width = `${step / 3 * 100}%`;
  if (window.matchMedia('(max-width: 860px)').matches) {
    window.scrollTo({ top: $('#report-title').offsetTop, behavior: 'smooth' });
  }
  window.setTimeout(() => pickMap?.invalidateSize(), 0);
}
function useGps() {
  if (!navigator.geolocation) { toast('Este navegador no puede usar tu ubicación. Toca el lugar en el mapa.'); return; }
  if (!window.isSecureContext && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    if (location.hostname === 'calle-segura') {
      toast('Abriendo una dirección compatible con ubicación…');
      window.setTimeout(() => { window.location.href = `http://localhost${location.pathname}${location.search}${location.hash}`; }, 500);
      return;
    }
    toast('Tu ubicación no está disponible en esta dirección del sitio. Toca el lugar en el mapa.');
    return;
  }
  const button = $('#usegps');
  if (button) { button.disabled = true; button.textContent = 'Buscando ubicación…'; }
  navigator.geolocation.getCurrentPosition(position => {
    setPick(position.coords.latitude, position.coords.longitude, true);
    if (button) { button.disabled = false; button.textContent = '⌖ Usar mi ubicación'; }
    toast('Ubicación encontrada');
  }, error => {
    if (button) { button.disabled = false; button.textContent = '⌖ Usar mi ubicación'; }
    const message = error.code === 1
      ? 'El permiso de ubicación está bloqueado. Actívalo en tu navegador o toca el lugar en el mapa.'
      : error.code === 2
        ? 'No pudimos encontrar tu ubicación. Toca el lugar en el mapa.'
        : 'El GPS tardó demasiado. Intenta de nuevo o toca el lugar en el mapa.';
    toast(message);
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
}
function stopLiveTracking(showMessage = true) {
  if (S.tracking?.watchId != null) navigator.geolocation.clearWatch(S.tracking.watchId);
  S.tracking = null;
  if (showMessage) toast('Seguimiento de ubicación detenido');
}
function startLiveTracking(reportId) {
  if (!navigator.geolocation) { toast('Tu reporte se envió, pero este navegador no puede compartir tu ubicación en vivo.'); return; }
  if (!window.isSecureContext && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    toast('Tu reporte se envió, pero la ubicación en vivo no está disponible en esta dirección del sitio.');
    return;
  }
  stopLiveTracking(false);
  S.tracking = { reportId, watchId: null, lastSentAt: 0, announced: false };
  const sendPosition = async position => {
    const tracking = S.tracking;
    if (!tracking || tracking.reportId !== reportId) return;
    const now = Date.now();
    if (now - tracking.lastSentAt < 15000) return;
    tracking.lastSentAt = now;
    try {
      await api(`/api/reports/${reportId}/location`, { method: 'POST', body: { latitude: position.coords.latitude, longitude: position.coords.longitude } });
      if (!tracking.announced) { tracking.announced = true; toast('Seguimiento activo: compartiendo ubicación cada 15 segundos'); }
    } catch (error) {
      stopLiveTracking(false);
      toast(error.message);
    }
  };
  S.tracking.watchId = navigator.geolocation.watchPosition(sendPosition, () => {
    stopLiveTracking(false);
    toast('Se detuvo el envío de tu ubicación en vivo. Revisa el permiso de ubicación.');
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
}
function vMfa() {
  return `<form class="auth box" id="mfa-form"><div class="auth-brand"><img src="logo-mark.svg?v=2" alt="Calle Segura"><span>Verificación en dos pasos</span></div><h2>Confirma tu <em>identidad</em></h2><p class="hint">Abre Google Authenticator o Microsoft Authenticator y escribe el código que muestra para Calle Segura.</p><label for="mfa-code" id="mfa-label">Código de 6 dígitos</label><input id="mfa-code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="9" placeholder="000000" required><button class="btn full" style="margin-top:18px" type="submit">Ingresar</button><p class="hint" style="margin-top:12px"><a href="#" data-mfa-recovery>¿No tienes tu celular? Usa un código de recuperación</a></p><p class="hint"><a href="#/ingresar">Volver a ingresar con tu contraseña</a></p></form>`;
}
function vLogin() {
  return `<form class="auth box" id="lform"><div class="auth-brand"><img src="logo-mark.svg?v=2" alt="Calle Segura"><span>Acceso seguro a tu comunidad</span></div><h2>Ingresar a <em>Calle Segura</em></h2>
    <label for="em">Correo</label><input id="em" type="email" autocomplete="email" placeholder="vecina@correo.cl" required>
    <label for="pw">Contraseña</label><input id="pw" type="password" autocomplete="current-password" minlength="8" required>
    <button class="btn full" style="margin-top:18px" type="submit">Ingresar</button>
    <button class="btn full ghost biometric" type="button" id="passkey-login">${ico('finger')} Ingresar con huella</button>
    <a class="btn full ghost" href="#/ingresar-codigo" data-code-login-start>${ico('mail')} Ingresar con código por correo</a>
    <p class="hint" style="margin-top:12px">¿No tienes cuenta? <a href="#/registrar">Crear una cuenta</a></p>
    <p class="hint">Personal municipal: ingresa con las credenciales asignadas. La huella entra a la cuenta en que la activaste.</p></form>`;
}
function vPerfil() {
  if (!S.user) return `<div class="auth box"><h2>Ingresa para ver tu perfil</h2><a class="btn full" style="margin-top:14px" href="#/ingresar">Ingresar</a></div>`;
  const role = ROLE_LABELS[S.user.role] || ROLE_LABELS.citizen;
  const name = S.user.full_name ? personName(S.user) : S.user.email.split('@')[0];
  const notices = S.notifications.map(notification => `<article class="notice ${notification.is_read ? '' : 'unread'}">
    <p>${esc(notification.message)}</p><small>${ago(notification.created_at)} · Reporte #${notification.report_id}</small>
    <div class="row-actions">${notification.is_read ? '' : `<button class="btn ghost sm" type="button" data-read-notification="${notification.id}">Marcar como leída</button>`}<button class="btn ghost sm" type="button" data-messages="${notification.report_id}">💬 Ver conversación</button></div>
  </article>`).join('');
  const phone = S.user.phone_number || '';
  const phoneStatus = S.user.phone_verified ? '<span class="verified-badge">Teléfono verificado</span>' : '<span class="hint">Teléfono sin verificar</span>';
  const totpRequired = isStaff() && !S.user.totp_enabled
    ? '<section class="box danger-box totp-required" role="alert"><h3>🔒 Activa la verificación en dos pasos</h3><p class="hint">Por seguridad, el panel municipal solo funciona con la verificación en dos pasos activada: así nadie puede entrar a tu cuenta aunque sepa tu contraseña. Actívala más abajo con Google Authenticator o Microsoft Authenticator y luego vuelve al <b>Resumen</b>.</p></section>'
    : '';
  return `${totpRequired}<section class="profile box"><div class="profile-avatar" aria-hidden="true">${esc(name[0].toUpperCase())}</div><div><p class="hint">Mi perfil</p><h2>${esc(name)}</h2><dl><div><dt>Correo</dt><dd>${esc(S.user.email)}</dd></div><div><dt>Tipo de cuenta</dt><dd>${role}</dd></div></dl><a class="btn full logout" href="#/salir">Cerrar sesión</a></div></section>
    <section class="box phone-verification"><h3>Teléfono de contacto</h3><p class="hint">Guarda un número para que puedan contactarte por tus reportes. No enviamos SMS.</p><form id="phone-form"><label for="phone-number">Número de teléfono</label><input id="phone-number" type="tel" inputmode="tel" autocomplete="tel" placeholder="+56912345678" value="${esc(phone)}" required><div class="phone-status">${phoneStatus}</div><button class="btn pr" type="submit" name="action" value="send">Guardar teléfono</button></form></section>
    <section class="box theme-box" id="passkey-box"><h3>Ingreso con huella</h3><p class="hint">Entra a Calle Segura con tu huella dactilar, sin escribir la contraseña. Tu huella no sale de este teléfono.</p><p class="hint" id="passkey-status"></p><button class="btn ghost" type="button" id="register-passkey">${ico('finger')} Activar ingreso con huella</button></section>
    <section class="box push-box theme-box" id="push-box">${pushPanelHtml()}</section>
    <section class="box theme-box"><h3>Apariencia</h3><p class="hint">Elige cómo se ve Calle Segura en este dispositivo.</p><div class="seg" role="group" aria-label="Tema">${[['auto', 'Automático'], ['light', 'Claro'], ['dark', 'Oscuro']].map(([value, text]) => `<button type="button" data-theme-set="${value}" class="${themePref() === value ? 'on' : ''}" aria-pressed="${themePref() === value}">${text}</button>`).join('')}</div></section>
    ${isStaff() ? '' : `<section class="box danger-box" id="warnings-box" hidden></section><section class="box notification-list"><h3>Mis reportes</h3>${myReportsHtml()}</section>`}
    <section class="box notification-list"><h3>Avisos de tus reportes</h3>${notices || '<p class="hint">Todavía no tienes avisos. Aquí verás cuando cambie el estado de uno de tus reportes.</p>'}</section>
    ${isStaff() ? '' : `<section class="box danger-box"><h3>Eliminar mi cuenta</h3><p class="hint">Se borran para siempre tu cuenta, todos tus reportes con sus fotos y tus avisos. No se puede deshacer.</p><form id="delete-account-form"><label for="delete-confirm">Escribe <b>ELIMINAR</b> para confirmar</label><input id="delete-confirm" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" required><button class="btn danger" type="submit">Eliminar mi cuenta</button></form></section>`}`;
}
// Política de privacidad (Ley 19.628 y Ley 21.719). Si cambia lo que se guarda o
// con quién se comparte, actualiza este texto y PRIVACY_VERSION en app.py.
function vPrivacidad() {
  const contact = '<span data-privacy-contact>el correo desde el que te llegan los códigos de Calle Segura</span>';
  return `<article class="box privacy">
    <h2>Política de <em>privacidad</em></h2>
    <p class="hint">Versión del 9 de diciembre de 2026</p>
    <h3>Quiénes somos</h3>
    <p>Calle Segura es un proyecto académico desarrollado por estudiantes de CEDUC en Lebu. Somos responsables de los datos que guardas en la aplicación. No somos un servicio de emergencias: los reportes no reemplazan una llamada a Carabineros, Bomberos o Ambulancia.</p>
    <h3>Qué datos guardamos</h3>
    <ul>
      <li><b>Tu cuenta:</b> nombre, correo, teléfono (si lo das) y contraseña. La contraseña se guarda cifrada y nadie puede leerla.</li>
      <li><b>Tus reportes:</b> tipo y categoría, descripción, foto (si la adjuntas), ubicación y dirección, fecha y hora, y los cambios de estado. Antes de enviar la foto, la aplicación la achica y le quita los datos ocultos que trae, como la ubicación GPS de la cámara.</li>
      <li><b>Seguridad:</b> sesiones abiertas, códigos temporales enviados por correo, y si los activas, la verificación en dos pasos y el ingreso con huella. Tu huella <b>nunca sale de tu teléfono</b>: solo recibimos una llave que confirma que fuiste tú.</li>
      <li><b>Avisos:</b> si activas las notificaciones, guardamos la dirección técnica de tu navegador para enviártelas. Puedes desactivarlas cuando quieras en tu perfil.</li>
      <li><b>En tu propio teléfono:</b> si envías un reporte sin señal, queda guardado solo en tu teléfono hasta que vuelva la conexión, y entonces se envía y se borra de ahí.</li>
    </ul>
    <h3>Para qué los usamos</h3>
    <ul>
      <li>Para que el personal municipal reciba, priorice y atienda tus reportes, y pueda contactarte si hace falta.</li>
      <li>Para avisarte cuando cambie el estado de tus reportes.</li>
      <li>Para proteger tu cuenta y evitar abusos.</li>
    </ul>
    <p>No vendemos tus datos, no los usamos para publicidad y no hacemos perfiles de las personas.</p>
    <h3>Quién puede verlos</h3>
    <ul>
      <li><b>Otros vecinos</b> ven en el mapa la categoría, la descripción y una <b>ubicación aproximada</b> (unos 100 metros) de los reportes. <b>No</b> ven tu nombre, tu correo, tu teléfono, la foto ni la dirección exacta.</li>
      <li><b>El personal municipal</b> ve el reporte completo con la ubicación exacta, la foto y tus datos de contacto.</li>
      <li>Los reportes descartados por moderación solo los ven su autor y el personal.</li>
    </ul>
    <h3>Servicios que usamos</h3>
    <p>Para funcionar, la aplicación usa estos proveedores, algunos fuera de Chile:</p>
    <ul>
      <li><b>PythonAnywhere</b> (Reino Unido / EE.&nbsp;UU.): servidor y base de datos.</li>
      <li><b>GitHub Pages</b> (EE.&nbsp;UU.): publica la página.</li>
      <li><b>OpenStreetMap</b>: dibuja el mapa; tu navegador le pide las imágenes del mapa.</li>
      <li><b>Google Fonts, unpkg y cdnjs</b>: tipografías y componentes de la página.</li>
      <li><b>El proveedor de correo</b> que envía los códigos, y el servicio de notificaciones de tu navegador (por ejemplo Google en Chrome) para los avisos.</li>
    </ul>
    <p>Estos servicios pueden ver datos técnicos de la conexión, como tu dirección IP. Los datos de tu cuenta y tus reportes solo quedan en nuestro servidor.</p>
    <h3>Cuánto tiempo los guardamos</h3>
    <ul>
      <li>Las sesiones vencen a los 30 días y los códigos por correo, a los pocos minutos.</li>
      <li>Tu cuenta y tus reportes se guardan mientras tengas la cuenta o hasta que pidas borrarlos.</li>
      <li>Hacemos una copia de respaldo diaria, que se borra sola a los 30 días.</li>
    </ul>
    <h3>Tus derechos</h3>
    <p>Puedes pedir <b>ver, corregir o borrar</b> tus datos, u <b>oponerte</b> a que los usemos, escribiendo a ${contact} desde el correo de tu cuenta. Te responderemos dentro de 15 días hábiles. Tu nombre y tu teléfono también los puedes cambiar tú en Perfil, y en Perfil → <b>Eliminar mi cuenta</b> puedes borrar al instante tu cuenta con todos tus reportes y fotos.</p>
    <h3>Seguridad</h3>
    <p>Usamos conexión cifrada (HTTPS), guardamos las contraseñas cifradas, limitamos los intentos de ingreso y ofrecemos verificación en dos pasos. Si detectamos un problema de seguridad que afecte tus datos, te avisaremos por correo.</p>
    <h3>Cambios</h3>
    <p>Si cambiamos esta política, actualizaremos la fecha de arriba y, si el cambio es importante, te avisaremos en la aplicación.</p>
    <p style="margin-top:20px"><button class="btn ghost" type="button" data-history-back>Volver</button></p>
  </article>`;
}
async function fillPrivacyContact() {
  const slot = document.querySelector('[data-privacy-contact]');
  if (!slot) return;
  try {
    const { contact } = await api('/api/privacy');
    if (contact && document.contains(slot)) slot.innerHTML = `<a href="mailto:${esc(contact)}">${esc(contact)}</a>`;
  } catch {}
}
function vRegister() {
  return `<form class="auth box" id="regform"><div class="auth-brand"><img src="logo-mark.svg?v=2" alt="Calle Segura"><span>Únete a tu comunidad</span></div><h2>Crear <em>cuenta</em></h2><p class="hint">Regístrate para reportar y seguir situaciones de tu barrio.</p>
    <label for="reg-name">Nombre</label><input id="reg-name" type="text" autocomplete="name" maxlength="120" placeholder="Tu nombre" required>
    <label for="reg-em">Correo</label><input id="reg-em" type="email" autocomplete="email" placeholder="vecina@correo.cl" required>
    <label for="reg-phone">Teléfono (opcional)</label><input id="reg-phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+56912345678">
    <label for="reg-pw">Contraseña</label><input id="reg-pw" type="password" autocomplete="new-password" minlength="8" aria-describedby="reg-pw-hint" required><small class="hint" id="reg-pw-hint">Al menos 8 caracteres.</small>
    <label class="consent"><input id="reg-privacy" type="checkbox" required> <span>Leí y acepto la <a href="#/privacidad">política de privacidad</a>.</span></label>
    <button class="btn full" style="margin-top:18px" type="submit">Crear cuenta</button>
    <p class="hint" style="margin-top:12px">¿Ya tienes cuenta? <a href="#/ingresar">Ingresar</a></p></form>`;
}
// Ingreso sin contraseña: primero el correo, luego el código de 6 dígitos.
function vLoginCode() {
  const brand = '<div class="auth-brand"><img src="logo-mark.svg?v=2" alt="Calle Segura"><span>Ingreso sin contraseña</span></div>';
  if (!loginCodeSent) {
    return `<form class="auth box" id="code-login-form">${brand}<h2>Ingresar con <em>código</em></h2><p class="hint">Escribe tu correo y te enviaremos un código de 6 dígitos para entrar, sin contraseña.</p>
      <label for="code-em">Correo</label><input id="code-em" type="email" autocomplete="email" placeholder="vecina@correo.cl" value="${esc(loginCodeEmail)}" required>
      <button class="btn full" style="margin-top:18px" type="submit" name="action" value="send">Enviarme el código</button>
      <p class="hint" style="margin-top:12px"><a href="#/ingresar">Volver a ingresar con contraseña</a></p></form>`;
  }
  return `<form class="auth box" id="code-login-form">${brand}<h2>Revisa tu <em>correo</em></h2><p class="hint">Si hay una cuenta con <b>${esc(loginCodeEmail)}</b>, te llegó un código. Puede tardar un minuto; revisa también la carpeta de spam.</p>
    <label for="code-value">Código de 6 dígitos</label><input id="code-value" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000" required>
    <button class="btn full" style="margin-top:18px" type="submit" name="action" value="verify">Ingresar</button>
    <button class="btn full ghost" type="submit" name="action" value="send" formnovalidate>Reenviar código</button>
    <p class="hint" style="margin-top:12px"><a href="#/ingresar-codigo" data-code-login-reset>Usar otro correo</a> · <a href="#/ingresar">Ingresar con contraseña</a></p></form>`;
}
function vVerifyEmail() {
  return `<form class="auth box" id="verify-email-form"><div class="auth-brand"><img src="logo-mark.svg?v=2" alt="Calle Segura"><span>Verificación de cuenta</span></div><h2>Confirma tu <em>correo</em></h2><p class="hint">Ingresa el código de seis dígitos enviado a tu correo para activar la cuenta.</p>
    <label for="verify-em">Correo</label><input id="verify-em" type="email" autocomplete="email" value="${esc(pendingVerificationEmail)}" required>
    <label for="verify-code">Código de verificación</label><input id="verify-code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000" required>
    <button class="btn full" style="margin-top:18px" type="submit" name="action" value="verify">Confirmar correo</button>
    <button class="btn full ghost" type="submit" name="action" value="resend" formnovalidate>Reenviar código</button>
    <p class="hint" style="margin-top:12px"><a href="#/ingresar">Volver a ingresar</a></p></form>`;
}

/* ---------- portal municipal ---------- */
function mResumen() {
  const activos = S.reports.filter(isActive);
  const c = s => activos.filter(r => r.status === s).length, max = Math.max(1, ...STATUSES.map(c));
  const abiertos = activos.filter(r => r.status !== 'Resuelto');
  const urgentes = abiertos.filter(r => r.priority === 'Urgente').length;
  const sinAsignar = abiertos.filter(r => !r.assigned_to).length;
  const nuevos = prioritySort(abiertos).slice(0, 4);
  const recientes = [...activos].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 4);
  const sinRevisar = S.reports.filter(r => r.status === 'Nuevo').length;
  const pendingLine = sinRevisar === 0 ? 'No hay reportes nuevos por revisar.'
    : sinRevisar === 1 ? '1 reporte nuevo espera revisión.'
      : `${sinRevisar} reportes nuevos esperan revisión.`;
  return `<div class="banner"><div><h1>Panel <em>municipal</em></h1><p>${pendingLine}</p><p class="banner-alert">${urgentes} ${urgentes === 1 ? 'urgente' : 'urgentes'} · ${sinAsignar} sin responsable</p></div><a class="btn pr" href="#/muni/reportes">Gestionar reportes</a></div>
    <div class="box push-box" id="push-box">${pushPanelHtml()}</div>
    ${stats(activos)}
    <div class="grid2"><div class="box"><h3>Reportes por estado</h3><div class="bars">${STATUSES.map(s => `<div><b>${c(s)}</b><i style="height:${c(s) / max * 100}%"></i>${s}</div>`).join('')}</div></div>
    <div class="box"><h3>Requieren atención</h3>${nuevos.map(reportCard).join('') || '<p class="hint">Todo al día: no hay reportes abiertos.</p>'}</div></div>
    <div class="box" style="margin-top:16px"><h3>Últimos reportes</h3>${recientes.map(reportCard).join('') || '<p class="hint">Todavía no hay reportes.</p>'}</div>
    <div class="box" style="margin-top:16px"><h3>Mapa</h3>${mapHTML('all')}</div>
    ${muniStatsHtml(S.reports)}
    <div class="box" style="margin-top:16px"><h3>Respaldo de datos</h3><p class="hint">El servidor guarda una copia automática cada día (últimos 30 días). Descarga una copia de vez en cuando y guárdala en otro lugar (computador, Drive) por si el servidor falla.</p><p id="backup-status" class="hint" aria-live="polite"></p><button class="btn ghost sm" type="button" data-backup-download>⬇️ Descargar respaldo</button></div>`;
}
// Botón para ver la contraseña escrita (en el celular es fácil equivocarse).
function addPasswordToggles() {
  document.querySelectorAll('input[type="password"]:not([data-pw-ready])').forEach(input => {
    input.dataset.pwReady = '1';
    const wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.before(wrap);
    wrap.append(input);
    wrap.insertAdjacentHTML('beforeend', `<button type="button" class="pw-toggle" data-pw-toggle aria-label="Mostrar contraseña" title="Mostrar contraseña">${ico('eye')}</button>`);
  });
}
// Estadísticas para la municipalidad, calculadas con los reportes ya cargados.
const reportDate = value => new Date(String(value || '').replace(' ', 'T') + (/[zZ+]/.test(String(value).slice(10)) ? '' : 'Z'));
function muniStatsHtml(reports) {
  if (!reports.length) return '';
  const now = new Date();
  const months = Array.from({ length: 6 }, (_, i) => new Date(now.getFullYear(), now.getMonth() - 5 + i, 1));
  const monthKey = d => `${d.getFullYear()}-${d.getMonth()}`;
  const perMonth = months.map(m => ({
    label: m.toLocaleDateString('es-CL', { month: 'short' }).replace('.', ''),
    em: reports.filter(r => r.type === 'em' && monthKey(reportDate(r.created_at)) === monthKey(m)).length,
    total: reports.filter(r => monthKey(reportDate(r.created_at)) === monthKey(m)).length
  }));
  const maxMonth = Math.max(1, ...perMonth.map(m => m.total));
  const counts = {};
  reports.forEach(r => { counts[r.category] = (counts[r.category] || 0) + 1; });
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const resolved = reports.filter(r => r.status === 'Resuelto' && r.updated_at);
  const hours = resolved.map(r => (reportDate(r.updated_at) - reportDate(r.created_at)) / 36e5).filter(h => h >= 0);
  const avg = hours.length ? hours.reduce((a, b) => a + b, 0) / hours.length : null;
  const avgText = avg === null ? 'Sin reportes resueltos todavía'
    : avg < 1 ? 'Menos de 1 hora' : avg < 48 ? `${Math.round(avg)} horas` : `${Math.round(avg / 24)} días`;
  const resolvedPct = Math.round(reports.filter(r => r.status === 'Resuelto').length / reports.length * 100);
  const rated = reports.filter(r => r.feedback);
  const confirmed = rated.filter(r => r.feedback === 'solved').length;
  const ratedKpi = rated.length
    ? `<div><b>${Math.round(confirmed / rated.length * 100)}%</b><span>Confirmados por el vecino como solucionados (${confirmed} de ${rated.length} calificados)</span></div>`
    : '<div><b>—</b><span>Aún ningún vecino ha calificado un reporte resuelto</span></div>';
  return `<div class="box muni-stats" style="margin-top:16px"><h3>Estadísticas</h3>
    <div class="stat-kpis"><div><b>${avgText}</b><span>Tiempo promedio hasta resolver (aprox.)</span></div><div><b>${resolvedPct}%</b><span>De los reportes ya están resueltos</span></div>${ratedKpi}</div>
    <div class="grid2"><div><h4>Reportes por mes</h4><div class="bars">${perMonth.map(m => `<div title="${m.em} emergencias"><b>${m.total}</b><i style="height:${m.total / maxMonth * 100}%"></i>${m.label}</div>`).join('')}</div></div>
    <div><h4>Lo más reportado</h4><ol class="hbars">${top.map(([name, n]) => `<li><span>${esc(name)}</span><b>${n}</b><i style="width:${n / top[0][1] * 100}%"></i></li>`).join('')}</ol></div></div></div>`;
}
async function downloadBackup(button) {
  button.disabled = true;
  try {
    const response = await fetch(`${API}/api/backup/download`, { headers: { Authorization: `Bearer ${S.user?.token || ''}` } });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'No se pudo descargar el respaldo.');
    const url = URL.createObjectURL(await response.blob());
    const link = Object.assign(document.createElement('a'), { href: url, download: `calle_segura-${new Date().toISOString().slice(0, 10)}.db.gz` });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Respaldo descargado. Guárdalo en un lugar seguro: contiene datos personales.');
    loadBackupStatus();
  } catch (error) { toast(error.message); }
  button.disabled = false;
}
// Recordatorio: la copia del servidor se pierde si el servidor falla o vence la cuenta.
const BACKUP_REMIND_DAYS = 7;
async function loadBackupStatus() {
  const box = $('#backup-status');
  if (!box) return;
  try {
    const { last_download: last } = await api('/api/backup/status');
    const days = last ? Math.floor((Date.now() - reportDate(last)) / 864e5) : null;
    const late = days === null || days >= BACKUP_REMIND_DAYS;
    box.classList.toggle('backup-late', late);
    box.innerHTML = days === null
      ? '⚠️ <b>Nadie ha descargado todavía una copia fuera del servidor.</b> Descarga una ahora.'
      : `${late ? '⚠️ ' : '✅ '}Última copia descargada ${ago(last)}.${late ? ` <b>Ya pasaron más de ${BACKUP_REMIND_DAYS} días: descarga una nueva.</b>` : ''}`;
  } catch { box.textContent = ''; }
}
function prioritySort(reports) {
  const priorityOrder = { Urgente: 0, Alta: 1, Normal: 2 };
  return [...reports].sort((a, b) =>
    (priorityOrder[a.priority] ?? 2) - (priorityOrder[b.priority] ?? 2)
    || (a.type === 'em' ? 0 : 1) - (b.type === 'em' ? 0 : 1)
    || String(b.created_at).localeCompare(String(a.created_at))
  );
}
function muniFilteredReports() {
  const query = S.muniSearch.trim().toLocaleLowerCase();
  const sort = S.muniSort === 'priority' ? prioritySort : list => [...list].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return sort(S.reports.filter(report => {
    const searchable = [report.category, report.description, report.address, report.assigned_name, report.assigned_email]
      .filter(Boolean).join(' ').toLocaleLowerCase();
    return (!query || searchable.includes(query))
      && (S.muniStatus === 'all' ? isActive(report) : report.status === S.muniStatus)
      && (S.muniType === 'all' || report.type === S.muniType)
      && (S.muniPriority === 'all' || (report.priority || 'Normal') === S.muniPriority)
      && (S.muniAssignee === 'all' || (S.muniAssignee === 'none' ? !report.assigned_to : String(report.assigned_to) === S.muniAssignee));
  }));
}
function muniReportRows() {
  const staff = S.users.filter(user => ['staff', 'admin'].includes(user.role) && !user.is_blocked);
  return muniFilteredReports().map(report => {
    const needsDetails = !report.description?.trim() || !report.address?.trim();
    const assignee = report.assigned_to ? String(report.assigned_to) : '';
    return `<tr class="${report.priority === 'Urgente' || report.type === 'em' ? 'priority-row' : ''}" data-report-map="${esc(report.id)}" tabindex="0" aria-label="Abrir el detalle del reporte ${esc(report.id)}">
      <td><span class="tag ${report.type === 'em' ? 't-em' : 't-pr'}">${report.type === 'em' ? 'Emergencia' : 'Problema'}</span><br><span class="tag priority-tag p-${esc((report.priority || 'Normal').toLowerCase())}">${esc(report.priority || 'Normal')}</span></td>
      <td>${esc(report.category)}${report.type === 'em' && report.emergency_service ? `<br><small class="hint">${esc(report.emergency_service)}</small>` : ''}</td>
      <td>${esc(report.description || 'Sin descripción')}${needsDetails ? '<br><small class="missing-detail">Faltan datos</small>' : ''}${votesSummary(report)}</td>
      <td>${esc(report.address || 'Sin dirección')}<br><a class="hint" href="https://www.openstreetmap.org/?mlat=${encodeURIComponent(report.latitude)}&mlon=${encodeURIComponent(report.longitude)}#map=18/${encodeURIComponent(report.latitude)}/${encodeURIComponent(report.longitude)}" target="_blank" rel="noopener">Ver en mapa</a></td>
      <td>${ago(report.created_at)}</td>
      <td>${report.has_photo && report.can_view_photo ? `<button type="button" class="btn ghost sm photo-view" data-view-photo="${report.id}">Ver foto</button>` : '—'}</td>
      <td><select data-status="${report.id}" aria-label="Estado del reporte ${report.id}">${STATUS_OPTIONS.map(status => `<option ${status === report.status ? 'selected' : ''}>${status}</option>`).join('')}</select>${report.feedback === 'solved' ? '<br><small class="feedback-tag ok">✅ El vecino confirmó</small>' : report.feedback === 'not_solved' && report.status !== 'Resuelto' ? `<br><small class="feedback-tag bad" title="${esc(report.feedback_comment || '')}">↩️ Reabierto por el vecino${report.feedback_comment ? `: «${esc(report.feedback_comment)}»` : ''}</small>` : ''}</td>
      <td><select data-assignment="${report.id}" aria-label="Responsable del reporte ${report.id}"><option value="">Sin asignar</option>${staff.map(user => `<option value="${user.id}" ${String(user.id) === assignee ? 'selected' : ''}>${esc(personName(user))}</option>`).join('')}</select></td>
      <td><select data-priority="${report.id}" aria-label="Prioridad del reporte ${report.id}">${['Urgente', 'Alta', 'Normal'].map(priority => `<option ${priority === (report.priority || 'Normal') ? 'selected' : ''}>${priority}</option>`).join('')}</select></td>
      <td><div class="row-actions"><a class="btn sm" href="#/muni/reporte/${report.id}">Ver detalle</a><button class="btn ghost sm" type="button" data-history="${report.id}">Historial</button>${messagesButton(report)}${report.by_citizen ? `<button class="btn ghost sm false-btn" type="button" data-false-report="${report.id}">🚫 Falso</button>` : ''}</div></td>
    </tr>`;
  }).join('') || '<tr><td colspan="10" class="hint">No hay reportes que coincidan con estos filtros.</td></tr>';
}
function mReportes() {
  const staff = S.users.filter(user => ['staff', 'admin'].includes(user.role) && !user.is_blocked);
  return `<div class="report-toolbar"><div><h2>Reportes</h2><p class="hint">Las emergencias y los urgentes aparecen destacados en rojo.</p></div><button class="btn ghost" type="button" data-export-reports>Exportar CSV</button></div>
    <div class="muni-filters">
      <label>Buscar<input id="muni-search" type="search" value="${esc(S.muniSearch)}" placeholder="Categoría, dirección o descripción"></label>
      <label>Estado<select id="muni-status-filter"><option value="all">Todos menos descartados</option>${STATUS_OPTIONS.map(status => `<option value="${status}" ${S.muniStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select></label>
      <label>Tipo<select id="muni-type-filter"><option value="all">Todos</option><option value="em" ${S.muniType === 'em' ? 'selected' : ''}>Emergencia</option><option value="pr" ${S.muniType === 'pr' ? 'selected' : ''}>Problema</option></select></label>
      <label>Orden<select id="muni-sort"><option value="recent">Más recientes primero</option><option value="priority" ${S.muniSort === 'priority' ? 'selected' : ''}>Por prioridad</option></select></label>
      <label>Prioridad<select id="muni-priority-filter"><option value="all">Todas</option>${['Urgente', 'Alta', 'Normal'].map(priority => `<option value="${priority}" ${S.muniPriority === priority ? 'selected' : ''}>${priority}</option>`).join('')}</select></label>
      <label>Responsable<select id="muni-assignee-filter"><option value="all">Todos</option><option value="none" ${S.muniAssignee === 'none' ? 'selected' : ''}>Sin asignar</option>${staff.map(user => `<option value="${user.id}" ${S.muniAssignee === String(user.id) ? 'selected' : ''}>${esc(personName(user))}</option>`).join('')}</select></label>
    </div>
    <p id="muni-result-count" class="hint">${muniFilteredReports().length} de ${S.reports.length} reportes</p>
    <div class="scroll"><table class="muni-table"><thead><tr><th>Tipo / prioridad</th><th>Categoría</th><th>Descripción</th><th>Ubicación</th><th>Antigüedad</th><th>Foto</th><th>Estado</th><th>Responsable</th><th>Prioridad</th><th></th></tr></thead><tbody>${muniReportRows()}</tbody></table></div>`;
}
function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[\u0000-\u0020]*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
function exportMuniReports() {
  const reports = muniFilteredReports();
  if (!reports.length) {
    toast('No hay reportes para exportar');
    return;
  }
  const columns = [
    ['Folio', report => report.id],
    ['Tipo', report => report.type === 'em' ? 'Emergencia' : 'Problema'],
    ['Categoría', report => report.category],
    ['Servicio', report => report.emergency_service],
    ['Descripción', report => report.description],
    ['Dirección', report => report.address],
    ['Estado', report => report.status],
    ['Prioridad', report => report.priority || 'Normal'],
    ['Responsable', report => report.assigned_name],
    ['Creado', report => report.created_at],
    ['Actualizado', report => report.updated_at]
  ];
  const rows = [
    columns.map(([label]) => csvCell(label)).join(','),
    ...reports.map(report => columns.map(([, value]) => csvCell(value(report))).join(','))
  ];
  const blob = new Blob([`\ufeff${rows.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `calle-segura-reportes-${new Date().toISOString().slice(0, 10)}.csv`;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// Detalle de un reporte para el personal, dentro del panel municipal (no en el
// mapa de vecinos): mapa grande del punto, todo el detalle y las acciones.
function mReportDetail(id) {
  const report = S.reports.find(r => String(r.id) === String(id));
  const back = '<a class="btn ghost sm" href="#/muni/reportes">← Volver a reportes</a>';
  if (!report) return `${back}<div class="box" style="margin-top:16px"><p class="hint">${S.reports.length ? 'Este reporte no existe o fue eliminado.' : 'Cargando reporte…'}</p></div>`;
  S.sel = report.id; S.single = report;
  const staff = S.users.filter(user => ['staff', 'admin'].includes(user.role) && !user.is_blocked);
  const author = S.users.find(u => u.id === report.author_id);
  const assignee = report.assigned_to ? String(report.assigned_to) : '';
  const osm = `https://www.openstreetmap.org/?mlat=${encodeURIComponent(report.latitude)}&mlon=${encodeURIComponent(report.longitude)}#map=18/${encodeURIComponent(report.latitude)}/${encodeURIComponent(report.longitude)}`;
  const feedback = report.feedback === 'solved' ? '<p class="feedback-tag ok">✅ El vecino confirmó que quedó solucionado</p>'
    : report.feedback === 'not_solved' && report.status !== 'Resuelto' ? `<p class="feedback-tag bad">↩️ Reabierto por el vecino${report.feedback_comment ? `: «${esc(report.feedback_comment)}»` : ''}</p>` : '';
  return `<div class="report-toolbar">${back}<h2>Reporte <em>#${esc(report.id)}</em></h2></div>
    <div class="two muni-detail"><div class="box">${mapHTML('single')}<p class="hint">📍 ${esc(report.address || 'Sin dirección')} · <a href="${osm}" target="_blank" rel="noopener">Abrir en OpenStreetMap</a></p></div>
    <div>${reportDetail(report)}
      <section class="box muni-detail-actions"><h3>Gestión</h3>
        ${author ? `<p><b>Vecino:</b> ${esc(author.email)}${author.warnings ? ` · ⚠️ ${author.warnings} de ${FALSE_REPORT_LIMIT} advertencias` : ''}${author.is_blocked ? ' · Bloqueado/a' : ''}</p>` : ''}
        ${feedback}
        <div class="detail-controls">
          <label>Estado<select data-status="${report.id}">${STATUS_OPTIONS.map(s => `<option ${s === report.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
          <label>Prioridad<select data-priority="${report.id}">${['Urgente', 'Alta', 'Normal'].map(p => `<option ${p === (report.priority || 'Normal') ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
          <label>Responsable<select data-assignment="${report.id}"><option value="">Sin asignar</option>${staff.map(user => `<option value="${user.id}" ${String(user.id) === assignee ? 'selected' : ''}>${esc(personName(user))}</option>`).join('')}</select></label>
        </div>
        <div class="row-actions"><button class="btn ghost sm" type="button" data-history="${report.id}">Historial</button>${messagesButton(report)}${report.by_citizen ? `<button class="btn ghost sm false-btn" type="button" data-false-report="${report.id}">🚫 Reporte falso</button>` : ''}</div>
      </section></div></div>`;
}
function updateMuniReportRows() {
  const body = document.querySelector('.muni-table tbody');
  if (!body) return;
  body.innerHTML = muniReportRows();
  const count = $('#muni-result-count');
  if (count) count.textContent = `${muniFilteredReports().length} de ${S.reports.length} reportes`;
}
async function showReportHistory(reportId) {
  try {
    const history = await api(`/api/reports/${reportId}/history`);
    const labels = { status: 'Estado', assignment: 'Responsable', priority: 'Prioridad' };
    const entries = history.map(event => {
      const description = event.action === 'status'
        ? `Estado: ${esc(event.new_value)}`
        : `${esc(event.old_value || 'Sin asignar')} → ${esc(event.new_value || 'Sin asignar')}`;
      return `<article class="history-entry"><div><b>${labels[event.action] || 'Actividad'}</b><small>${ago(event.created_at)} · ${esc(event.actor)}</small></div><p>${description}</p>${event.note ? `<p class="hint">${esc(event.note)}</p>` : ''}</article>`;
    }).join('') || '<p class="hint">Este reporte aún no tiene actividad.</p>';
    const dialog = document.createElement('dialog');
    dialog.className = 'history-dialog';
    dialog.innerHTML = `<div class="history-head"><h2>Historial del reporte #${esc(reportId)}</h2><button class="btn ghost sm" type="button" data-close-history>Cerrar</button></div><div class="history-entries">${entries}</div>`;
    dialog.addEventListener('click', event => {
      if (event.target === dialog || event.target.closest('[data-close-history]')) dialog.close();
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  } catch (error) {
    toast(error.message);
  }
}
// Conversación privada del reporte entre su autor y el personal municipal.
function messagesButton(report, label = 'Mensajes') {
  const count = report.message_count || 0;
  const waiting = isStaff() && count > 0 && report.last_message_from_staff === 0;
  return `<button class="btn ghost sm msg-btn ${waiting ? 'waiting' : ''}" type="button" data-messages="${report.id}"${waiting ? ' title="El vecino espera respuesta"' : ''}>💬 ${label}${count ? ` <span class="msg-count">${count}</span>` : ''}</button>`;
}
function messageListHtml(messages) {
  return messages.map(m => `<article class="msg ${m.mine ? 'mine' : ''} ${m.from_staff ? 'staff' : ''}"><small>${esc(m.author)} · ${ago(m.created_at)}</small><p>${esc(m.body)}</p></article>`).join('')
    || `<p class="hint">${isStaff() ? 'Aún no hay mensajes. Escríbele al vecino si necesitas más datos o para contarle cómo va.' : 'Aún no hay mensajes. Puedes escribirle a la municipalidad para agregar datos o preguntar por tu reporte.'}</p>`;
}
async function showReportMessages(reportId) {
  let messages;
  try { messages = await api(`/api/reports/${reportId}/messages`); } catch (error) { toast(error.message); return; }
  const report = S.reports.find(r => String(r.id) === String(reportId));
  const dialog = document.createElement('dialog');
  dialog.className = 'history-dialog messages-dialog';
  dialog.innerHTML = `<div class="history-head"><h2>Conversación · reporte #${esc(reportId)}</h2><button class="btn ghost sm" type="button" data-close-history>Cerrar</button></div>
    ${report ? `<p class="hint">${esc(report.category)} · ${esc(report.status)}</p>` : ''}
    <div class="msg-list" aria-live="polite">${messageListHtml(messages)}</div>
    <form class="msg-form"><label for="msg-body">${isStaff() ? 'Mensaje para el vecino' : 'Mensaje para la municipalidad'}</label><textarea id="msg-body" rows="3" maxlength="1000" required placeholder="Escribe tu mensaje"></textarea><button class="btn pr" type="submit">Enviar</button></form>`;
  const list = dialog.querySelector('.msg-list');
  const scrollDown = () => { list.scrollTop = list.scrollHeight; };
  let changed = false;
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target.closest('[data-close-history]')) dialog.close();
  });
  dialog.querySelector('.msg-form').addEventListener('submit', async event => {
    event.preventDefault();
    event.stopPropagation();
    const textarea = dialog.querySelector('#msg-body');
    const button = event.target.querySelector('button');
    const body = textarea.value.trim();
    if (!body) return;
    button.disabled = true;
    try {
      await api(`/api/reports/${reportId}/messages`, { method: 'POST', body: { body } });
      textarea.value = '';
      changed = true;
      list.innerHTML = messageListHtml(await api(`/api/reports/${reportId}/messages`));
      scrollDown();
    } catch (error) { toast(error.message); }
    button.disabled = false;
  });
  dialog.addEventListener('close', () => { dialog.remove(); if (changed) render(); }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  scrollDown();
}
// Reporte falso: se elimina y su autor recibe una advertencia. Debe coincidir
// con FALSE_REPORT_LIMIT de app.py (al llegar al límite la cuenta se bloquea).
const FALSE_REPORT_LIMIT = 3;
function showFalseReport(reportId) {
  const report = S.reports.find(r => String(r.id) === String(reportId));
  if (!report) return;
  const author = S.users.find(u => u.id === report.author_id);
  const next = (author?.warnings || 0) + 1;
  const dialog = document.createElement('dialog');
  dialog.className = 'history-dialog false-dialog';
  dialog.innerHTML = `<div class="history-head"><h2>Reporte falso · #${esc(reportId)}</h2><button class="btn ghost sm" type="button" data-close-history>Cancelar</button></div>
    <p><b>${esc(report.category)}</b>${author ? ` · ${esc(author.email)}` : ''}</p>
    <p class="hint">El reporte se <b>elimina para siempre</b> (con su foto y conversación) y el vecino recibe una advertencia.
    ${next >= FALSE_REPORT_LIMIT ? `<b class="warn-text">Esta sería su advertencia ${next} de ${FALSE_REPORT_LIMIT}: su cuenta quedará bloqueada.</b>` : `Sería su advertencia ${next} de ${FALSE_REPORT_LIMIT}. Al llegar a ${FALSE_REPORT_LIMIT} la cuenta se bloquea.`}</p>
    <form class="msg-form"><label for="false-reason">Motivo para el vecino (opcional)</label><textarea id="false-reason" rows="3" maxlength="300" placeholder="Ej.: fuimos al lugar y no había ningún problema"></textarea><button class="btn danger" type="submit">Eliminar y advertir</button></form>`;
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target.closest('[data-close-history]')) dialog.close();
  });
  dialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    event.stopPropagation();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      const result = await api(`/api/reports/${reportId}/false`, { method: 'POST', body: { reason: dialog.querySelector('#false-reason').value.trim() } });
      S.reports = S.reports.filter(r => String(r.id) !== String(reportId));
      if (author) { author.warnings = result.warnings; if (result.blocked) author.is_blocked = 1; }
      toast(result.blocked ? `Reporte eliminado. La cuenta llegó a ${result.warnings} advertencias y quedó bloqueada.` : `Reporte eliminado. El vecino recibió su advertencia ${result.warnings} de ${FALSE_REPORT_LIMIT}.`);
      dialog.close();
      if (routeFromLocation().startsWith('muni/reporte/')) go('/muni/reportes'); else render(true);
    } catch (error) { toast(error.message); button.disabled = false; }
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
async function loadMyWarnings() {
  const box = $('#warnings-box');
  if (!box || !S.user || isStaff()) return;
  try {
    const { warnings, limit } = await api('/api/warnings');
    if (!warnings.length) return;
    const left = Math.max(limit - warnings.length, 0);
    box.innerHTML = `<h3>⚠️ Advertencias (${warnings.length} de ${limit})</h3><p class="hint">La municipalidad eliminó ${warnings.length === 1 ? 'un reporte tuyo' : 'reportes tuyos'} por ser falso${warnings.length === 1 ? '' : 's'}. ${left ? `Si llegas a ${limit} advertencias tu cuenta se bloqueará (${left === 1 ? 'te queda 1' : `te quedan ${left}`}).` : 'Tu cuenta está bloqueada.'} Los reportes falsos le quitan tiempo a quienes atienden emergencias reales.</p>
      <ul class="warning-list">${warnings.map(w => `<li><b>${esc(w.category || 'Reporte')}</b> · ${ago(w.created_at)}${w.reason ? `<br><span class="hint">Motivo: ${esc(w.reason)}</span>` : ''}</li>`).join('')}</ul>`;
    box.hidden = false;
  } catch {}
}
function myReportsHtml() {
  const mine = S.reports.filter(r => r.is_mine);
  if (!mine.length) return '<p class="hint">Todavía no has hecho reportes. Cuando hagas uno, aquí verás cómo avanza y podrás conversar con la municipalidad.</p>';
  return `<ul class="my-reports">${mine.map(r => `<li><div><b>${esc(r.category)}</b><small>#${r.id} · ${ago(r.created_at)}</small><div>${tag(r)}</div>${feedbackHtml(r)}</div>${messagesButton(r, r.message_count && r.last_message_from_staff ? 'Te respondieron' : 'Conversación')}</li>`).join('')}</ul>`;
}
// Cuando la municipalidad marca "Resuelto", el autor confirma si de verdad quedó bien.
function feedbackHtml(r) {
  if (r.status === 'Resuelto' && !r.feedback) {
    return `<div class="feedback-ask"><p>¿Quedó solucionado de verdad?</p><div class="row-actions"><button class="btn sm" type="button" data-feedback="${r.id}" data-solved="1">✅ Sí</button><button class="btn ghost sm" type="button" data-feedback="${r.id}" data-solved="0">❌ No, sigue igual</button></div></div>`;
  }
  if (r.feedback === 'solved') return '<small class="feedback-done">✅ Confirmaste que quedó solucionado. ¡Gracias!</small>';
  if (r.feedback === 'not_solved' && r.status !== 'Resuelto') return '<small class="feedback-done">↩️ Lo reabriste: la municipalidad lo volverá a revisar.</small>';
  return '';
}
async function sendFeedback(reportId, solved, comment = '') {
  try {
    await api(`/api/reports/${reportId}/feedback`, { method: 'POST', body: { solved, comment } });
    toast(solved ? '¡Gracias por confirmar!' : 'Reporte reabierto: avisamos a la municipalidad.');
    render();
  } catch (error) { toast(error.message); }
}
function askNotSolved(reportId) {
  const dialog = document.createElement('dialog');
  dialog.className = 'history-dialog';
  dialog.innerHTML = `<div class="history-head"><h2>¿Qué sigue mal?</h2><button class="btn ghost sm" type="button" data-close-history>Cancelar</button></div>
    <p class="hint">El reporte vuelve a quedar «En curso» y avisamos a la municipalidad.</p>
    <form class="msg-form"><label for="feedback-comment">Cuéntales qué falta (opcional)</label><textarea id="feedback-comment" rows="3" maxlength="300" placeholder="Ej.: arreglaron un poste pero los otros dos siguen apagados"></textarea><button class="btn pr" type="submit">Reabrir reporte</button></form>`;
  dialog.addEventListener('click', event => { if (event.target === dialog || event.target.closest('[data-close-history]')) dialog.close(); });
  dialog.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault();
    event.stopPropagation();
    event.target.querySelector('button').disabled = true;
    const comment = dialog.querySelector('#feedback-comment').value.trim();
    dialog.close();
    await sendFeedback(reportId, false, comment);
  });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
function mUsuarios() {
  return `<h2>Usuarios</h2><div class="scroll" style="margin-top:12px"><table><thead><tr><th>Correo</th><th>Rol</th><th>Reportes</th><th>Advertencias</th><th></th></tr></thead><tbody>
    ${S.users.map(u => `<tr><td>${esc(u.email)}</td><td>${esc(ROLE_LABELS[u.role] || u.role)}${u.is_blocked ? ' · Bloqueado/a' : ''}</td><td>${u.reports}</td><td>${u.role === 'citizen' ? `${u.warnings || 0} de ${FALSE_REPORT_LIMIT}` : '—'}</td><td>${u.role === 'citizen' ? `<button class="blk ${u.is_blocked ? 'un' : ''}" data-block="${u.id}" data-to="${u.is_blocked ? 0 : 1}" aria-label="${u.is_blocked ? 'Desbloquear' : 'Bloquear'} a ${esc(u.email)}">${u.is_blocked ? 'Desbloquear' : 'Bloquear'}</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
}

function mountTotpPanel() {
  if (document.querySelector('.totp-verification') || !S.user) return;
  const panel = document.createElement('section');
  panel.className = 'box totp-verification';
  panel.innerHTML = `<h3>Verificación en dos pasos</h3><p class="hint">Además de tu contraseña, al ingresar te pediremos un código de una app como Google Authenticator o Microsoft Authenticator.</p><div class="totp-status">${S.user.totp_enabled ? '<span class="verified-badge">Verificación en dos pasos activada</span><p class="hint">Si perdiste tus códigos de recuperación o ya usaste varios, genera otros (los anteriores dejan de servir).</p><label for="recovery-totp">Código actual de tu app</label><input id="recovery-totp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"><button class="btn ghost sm" type="button" data-recovery-regenerate>Generar nuevos códigos de recuperación</button><p class="hint" style="margin-top:14px">¿Cambiaste de celular? Desactívala con tu contraseña y vuelve a activarla en el teléfono nuevo.</p><label for="totp-disable-password">Contraseña</label><input id="totp-disable-password" type="password" autocomplete="current-password"><button class="btn ghost sm" type="button" data-totp-disable>Desactivar verificación en dos pasos</button>' : '<button class="btn pr" type="button" data-totp-setup>Activar verificación en dos pasos</button>'}</div><div id="totp-setup" hidden></div><div id="recovery-codes"></div>`;
  document.querySelector('.notification-list')?.before(panel);
}
function showRecoveryCodes(codes) {
  const target = document.getElementById('recovery-codes');
  if (!target || !codes?.length) return;
  const text = `Calle Segura - códigos de recuperación (${S.user?.email || ''})\nCada código sirve una sola vez si pierdes el celular con tu app autenticadora.\n\n${codes.join('\n')}\n`;
  target.innerHTML = `<div class="recovery-box"><h3>Guarda tus códigos de recuperación</h3><p class="hint">Si pierdes o cambias el celular, podrás entrar con uno de estos códigos en vez del de la app. <b>Cada uno sirve una sola vez.</b> Guárdalos fuera de este teléfono (papel, Drive o tu gestor de contraseñas). No los volveremos a mostrar.</p><ol class="recovery-list">${codes.map(c => `<li><code>${esc(c)}</code></li>`).join('')}</ol><div class="row"><button class="btn sm" type="button" data-recovery-copy>Copiar</button><button class="btn ghost sm" type="button" data-recovery-download>Descargar .txt</button></div></div>`;
  target.querySelector('[data-recovery-copy]').onclick = () => navigator.clipboard.writeText(text).then(() => toast('Códigos copiados'), () => toast('No se pudo copiar; anótalos a mano.'));
  target.querySelector('[data-recovery-download]').onclick = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: 'calle-segura-codigos-recuperacion.txt' });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function b64ToBytes(value) {
  const pad = '='.repeat((4 - value.length % 4) % 4);
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(raw, char => char.charCodeAt(0));
}
function bytesToB64(value) {
  const bytes = new Uint8Array(value);
  let raw = ''; bytes.forEach(byte => { raw += String.fromCharCode(byte); });
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function prepareCreationOptions(options) {
  options.challenge = b64ToBytes(options.challenge);
  options.user.id = b64ToBytes(options.user.id);
  options.excludeCredentials = (options.excludeCredentials || []).map(item => ({ ...item, id: b64ToBytes(item.id) }));
  return options;
}
function prepareRequestOptions(options) {
  options.challenge = b64ToBytes(options.challenge);
  options.allowCredentials = (options.allowCredentials || []).map(item => ({ ...item, id: b64ToBytes(item.id) }));
  return options;
}
let qrLibPromise = null;
function loadQrLib() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  qrLibPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';
    script.crossOrigin = 'anonymous';
    script.onload = () => window.qrcode ? resolve(window.qrcode) : reject(new Error('QR no disponible'));
    script.onerror = () => { qrLibPromise = null; reject(new Error('QR no disponible')); };
    document.head.appendChild(script);
  });
  return qrLibPromise;
}

async function totpQrDataUrl(text) {
  const qrcode = await loadQrLib();
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createDataURL(5, 2);
}

async function registerPasskey() {
  try {
    const options = prepareCreationOptions(await api('/api/passkey/register/options'));
    const credential = await navigator.credentials.create({ publicKey: options });
    const response = credential.response;
    await api('/api/passkey/register/verify', { method: 'POST', body: { id: credential.id, rawId: bytesToB64(credential.rawId), type: credential.type, response: { clientDataJSON: bytesToB64(response.clientDataJSON), attestationObject: bytesToB64(response.attestationObject) } } });
    toast(`Listo: tu huella ahora entra a ${S.user.email}`);
    loadPasskeyStatus();
  } catch (error) { toast(passkeyErrorMessage(error, 'No se pudo activar el ingreso con huella. Intenta nuevamente.')); }
}
async function loginWithPasskey() {
  try {
    const options = prepareRequestOptions(await api('/api/passkey/login/options'));
    const credential = await navigator.credentials.get({ publicKey: options });
    const response = credential.response;
    S.user = await api('/api/passkey/login/verify', { method: 'POST', body: { id: credential.id, rawId: bytesToB64(credential.rawId), type: credential.type, response: { clientDataJSON: bytesToB64(response.clientDataJSON), authenticatorData: bytesToB64(response.authenticatorData), signature: bytesToB64(response.signature), userHandle: response.userHandle ? bytesToB64(response.userHandle) : null } } });
    localStorage.setItem('cs_user', JSON.stringify(S.user));
    toast(`Hola, ${personName(S.user)} · cuenta de ${ROLE_LABELS[S.user.role] || ROLE_LABELS.citizen}`);
    go(isStaff() ? '/muni' : '/', true);
  } catch (error) { toast(passkeyErrorMessage(error, 'No se pudo ingresar con huella. Usa tu correo y contraseña.')); }
}
// Cada huella entra solo a la cuenta donde se activó: lo decimos claro para
// quien tiene cuenta de vecino y de funcionario en el mismo teléfono.
async function loadPasskeyStatus() {
  const box = $('#passkey-status');
  if (!box || !S.user) return;
  try {
    const { count } = await api('/api/passkey/status');
    const who = `<b>${esc(S.user.email)}</b> (${ROLE_LABELS[S.user.role] || ROLE_LABELS.citizen})`;
    box.innerHTML = count
      ? `✅ Activada para esta cuenta: ${who}. Si tienes otra cuenta, actívala también estando dentro de ella y elige la cuenta al ingresar.`
      : `Aún no está activada para ${who}. Ojo: la huella entra solo a la cuenta en que la actives.`;
  } catch { box.textContent = ''; }
}
// Los errores de WebAuthn vienen del navegador, en inglés y en jerga técnica.
function passkeyErrorMessage(error, fallback) {
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return 'Se canceló o venció la verificación con huella. Intenta nuevamente.';
  if (error?.name === 'InvalidStateError') return 'Tu huella ya está activada en este teléfono.';
  if (error?.name === 'NotSupportedError' || error?.name === 'SecurityError') return 'Este teléfono o navegador no permite ingresar con huella aquí.';
  return error instanceof DOMException ? fallback : (error?.message || fallback);
}

/* ---------- router ---------- */
function routeFromLocation() {
  if (location.hash.startsWith('#/')) return location.hash.slice(2).replace(/^\/+|\/+$/g, '');
  const path = location.pathname.startsWith(BASE_PATH) ? location.pathname.slice(BASE_PATH.length) : location.pathname;
  return path.replace(/^\/+|\/+$/g, '');
}
let navigatedInApp = false;
function go(path, replace = false) {
  const route = path.replace(/^\/+|\/+$/g, '');
  if (!replace) navigatedInApp = true;
  history[replace ? 'replaceState' : 'pushState']({}, '', `#/${route}`);
  return render();
}
let lastRoute = null, renderGeneration = 0;
async function render(skipData = false) {
  const generation = ++renderGeneration;
  const route = routeFromLocation();
  if (route !== 'reportar') {
    if ($('#picker-panel')?.classList.contains('expanded')) setPickerExpanded(false);
    clearReportPhoto();
  }
  if (route.startsWith('muni') && isStaff()) { if (!muniPollTimer) scheduleMuniPoll(); }
  else { stopMuniPolling(); clearLiveAlert(); }
  if (route === 'salir') {
    // Al cerrar sesión a propósito, este dispositivo deja de recibir avisos.
    // (El cierre por inactividad no los quita: el personal debe seguir enterándose.)
    if (S.user) await disablePush({ silent: true });
    pushSynced = false; pushState = 'checking';
    try { await api('/api/logout', { method: 'POST' }); } catch {}
    S.user = null; S.reports = []; S.users = []; S.notifications = []; localStorage.removeItem('cs_user'); history.replaceState({}, '', '#/'); return render();
  }
  resetIdleTimer();
  if (!S.user) S.reports = [];
  if (S.user && myOutbox().length && navigator.onLine !== false) flushOutbox();
  const app = $('#app');
  // El personal se queda siempre en su panel: el inicio de vecino lo confundía.
  if (route === '' && isStaff()) return go('/muni', true);
  // El servidor no deja usar el panel sin verificación en dos pasos (STAFF_REQUIRE_TOTP).
  if (route.startsWith('muni') && isStaff() && !S.user.totp_enabled) return go('/perfil', true);
  if (route.startsWith('muni') || (route === 'perfil' && isStaff())) {
    if (!isStaff()) { return go('/ingresar', true); }
    const detailId = route.startsWith('muni/reporte/') ? route.split('/')[2] : null;
    app.innerHTML = muniShell(route, route === 'perfil' ? vPerfil() : detailId ? mReportDetail(detailId) : route === 'muni/reportes' ? mReportes() : route === 'muni/usuarios' ? mUsuarios() : mResumen());
    if (route === 'muni' && pushState === 'checking') refreshPushState();
    if (route === 'muni') loadBackupStatus();
  } else {
    const fichaId = route.startsWith('reporte/') ? route.split('/')[1] : null;
    if (fichaId && isStaff() && !fichaId.startsWith('ejemplo')) return go(`/muni/reporte/${fichaId}`, true);
    const v = fichaId ? () => vFicha(fichaId)
      : { '': vInicio, mapa: vMapa, reportar: vReportar, perfil: vPerfil, ingresar: vLogin, 'ingresar-codigo': vLoginCode, registrar: vRegister, 'verificar-correo': vVerifyEmail, mfa: vMfa, privacidad: vPrivacidad }[route] || vInicio;
    app.innerHTML = shell(route, v());
    if (route === 'reportar') { setEmergencyService(); setCategoryOptions(S.form.category); setCustomCategory(); setReportPhotoVisibility(); updateDuplicateHint(); }
  }
  if (route === 'perfil') { mountTotpPanel(); refreshPushState(); loadMyWarnings(); }
  if (route === 'privacidad') fillPrivacyContact();
  addPasswordToggles();
  initMaps();
  loadInlinePhotos();
  document.querySelectorAll('#passkey-login, #register-passkey, #passkey-box').forEach(button => { button.hidden = !window.PublicKeyCredential; });
  if (window.PublicKeyCredential) loadPasskeyStatus();
  if (route !== lastRoute) window.scrollTo(0, 0);
  lastRoute = route;
  if (S.user && !skipData) {
    let shouldRefreshView = route === '' || route === 'mapa' || route === 'perfil' || route.startsWith('muni') || route.startsWith('reporte/');
    const requests = [api('/api/reports').then(reports => {
      if (S.offline) { S.offline = false; updateOutboxBanner(); }
      if (generation === renderGeneration && routeFromLocation() === route) S.reports = reports;
    }).catch(error => {
      if (generation !== renderGeneration || routeFromLocation() !== route) return;
      if (error.status === 401 || error.status === 403) {
        shouldRefreshView = true;
        S.user = null;
        S.reports = [];
        S.users = [];
        S.notifications = [];
        localStorage.removeItem('cs_user');
      } else if (error.offline) {
        // Sin señal: en vez de un mensaje que tapa la pantalla, aviso fijo arriba.
        S.offline = true;
        updateOutboxBanner();
      } else {
        toast(error.message);
      }
    })];
    if (route === 'muni/usuarios' || route === 'muni/reportes' || route.startsWith('muni/reporte/')) {
      requests.push(api('/api/users?email=' + encodeURIComponent(S.user.email)).then(users => {
        if (generation === renderGeneration && routeFromLocation() === route) S.users = users;
      }).catch(error => {
        if (generation === renderGeneration && routeFromLocation() === route && error.status !== 401 && error.status !== 403) toast(error.message);
      }));
    }
    if (route === 'perfil') {
      requests.push(api('/api/notifications').then(notifications => {
        if (generation === renderGeneration && routeFromLocation() === route) S.notifications = notifications;
      }).catch(error => {
        if (generation === renderGeneration && routeFromLocation() === route && error.status !== 401 && error.status !== 403) toast(error.message);
      }));
    }
    Promise.all(requests).then(() => {
      if (shouldRefreshView && generation === renderGeneration && routeFromLocation() === route) render(true);
    });
  }
}

/* ---------- avisos en vivo del portal municipal ---------- */
const MUNI_POLL_MS = 30000;
const BASE_TITLE = document.title;
let muniPollTimer = null, knownReportIds = null, unseenEmergencies = 0;
const reportsSignature = list => list.map(r => `${r.id}:${r.status}:${r.priority}:${r.assigned_to ?? ''}`).join('|');
function stopMuniPolling() {
  if (muniPollTimer) window.clearTimeout(muniPollTimer);
  muniPollTimer = null;
  knownReportIds = null;
}
function scheduleMuniPoll() {
  if (muniPollTimer) window.clearTimeout(muniPollTimer);
  muniPollTimer = window.setTimeout(pollMuniReports, MUNI_POLL_MS);
}
function userIsBusy() {
  const el = document.activeElement;
  return !!(document.querySelector('dialog[open]') || (el && el.matches('input, select, textarea')));
}
// Un sonido por nivel: urgente (emergencias) se distingue sin mirar la pantalla.
const ALERT_SOUNDS = {
  urgente: { type: 'square', freq: 1000, volume: 0.5, beeps: [0, 0.4, 0.8], length: 0.3 },
  alta: { type: 'triangle', freq: 800, volume: 0.45, beeps: [0, 0.45], length: 0.25 },
  normal: { type: 'sine', freq: 660, volume: 0.4, beeps: [0], length: 0.35 },
};
function alertLevel(reports) {
  if (reports.some(r => r.type === 'em' || r.priority === 'Urgente')) return 'urgente';
  if (reports.some(r => r.priority === 'Alta')) return 'alta';
  return 'normal';
}
function playAlertSound(level = 'urgente') {
  const sound = ALERT_SOUNDS[level] || ALERT_SOUNDS.urgente;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    sound.beeps.forEach(offset => {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      const start = ctx.currentTime + offset, end = start + sound.length;
      osc.type = sound.type;
      osc.frequency.value = sound.freq;
      gain.gain.setValueAtTime(sound.volume, start);
      gain.gain.setValueAtTime(sound.volume, end - 0.08);
      gain.gain.exponentialRampToValueAtTime(0.001, end);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(end);
    });
    window.setTimeout(() => ctx.close(), (Math.max(...sound.beeps) + sound.length) * 1000 + 300);
  } catch {}
}
const PRIORITY_RANK = { Urgente: 0, Alta: 1, Normal: 2 };
const priorityRank = r => PRIORITY_RANK[r.priority] ?? 2;
// Lo que llegó y aún no se ha visto. Se acumula hasta que se cierra la alerta,
// así una emergencia no queda escondida si después llega un problema común.
const pendingNew = new Map(), pendingEscalated = new Map();
let pendingSeq = 0;
const isUrgentReport = r => r.type === 'em' || r.priority === 'Urgente';
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
function liveAlertSummary() {
  const fresh = [...pendingNew.values()].map(e => e.report);
  const raised = [...pendingEscalated.values()].map(e => e.report);
  const emergencies = fresh.filter(r => r.type === 'em').length;
  const parts = [];
  if (fresh.length === 1) parts.push(emergencies ? 'Nueva emergencia' : 'Nuevo reporte');
  else if (fresh.length && emergencies === fresh.length) parts.push(`${fresh.length} emergencias nuevas`);
  else if (fresh.length) parts.push(`${fresh.length} reportes nuevos${emergencies ? ` (${plural(emergencies, 'emergencia', 'emergencias')})` : ''}`);
  if (raised.length === 1 && !fresh.length) parts.push(`Reporte marcado como ${raised[0].priority === 'Urgente' ? 'urgente' : 'prioridad alta'}`);
  else if (raised.length) parts.push(`${plural(raised.length, 'reporte subió', 'reportes subieron')} de prioridad`);
  // Destacado: lo más grave primero; entre iguales, lo más reciente.
  const featured = [...pendingNew.values(), ...pendingEscalated.values()]
    .sort((a, b) => (isUrgentReport(b.report) - isUrgentReport(a.report)) || (priorityRank(a.report) - priorityRank(b.report)) || (b.seq - a.seq))[0].report;
  const urgentCount = new Set([...fresh, ...raised].filter(isUrgentReport).map(r => r.id)).size;
  return { heading: parts.join(' · '), featured, total: pendingNew.size + pendingEscalated.size, urgentCount };
}
function showLiveAlert(newReports, escalated = []) {
  newReports.forEach(r => pendingNew.set(r.id, { report: r, seq: ++pendingSeq }));
  escalated.forEach(r => {
    if (pendingNew.has(r.id)) pendingNew.get(r.id).report = r;
    else pendingEscalated.set(r.id, { report: r, seq: ++pendingSeq });
  });
  const { heading, featured, total, urgentCount } = liveAlertSummary();
  unseenEmergencies = urgentCount;
  document.title = urgentCount ? `(${urgentCount}) ${BASE_TITLE}` : BASE_TITLE;
  updateLiveBadge();
  const detail = `${featured.category}${featured.emergency_service ? ` · ${featured.emergency_service}` : ''}`;
  document.querySelector('.live-alert')?.remove();
  const alertBox = document.createElement('aside');
  alertBox.className = `live-alert ${urgentCount ? 'em' : 'pr'}`;
  alertBox.setAttribute('role', urgentCount ? 'alert' : 'status');
  const seeAll = total > 1 ? '<button class="btn ghost sm" type="button" data-live-alert-all>Ver todos</button>' : '';
  alertBox.innerHTML = `<div><b>${esc(heading)}</b><span>${esc(detail)}</span></div><button class="btn sm" type="button" data-live-alert-open="${esc(featured.id)}">Ver en el mapa</button>${seeAll}<button class="btn ghost sm" type="button" data-live-alert-close>Cerrar</button>`;
  document.body.append(alertBox);
  placeLiveAlert();
  // El sonido corresponde a lo que acaba de llegar, no a lo acumulado.
  playAlertSound(alertLevel([...newReports, ...escalated]));
}
// --- Avisos push (llegan con la pantalla bloqueada o el portal cerrado) ---
// Estado: 'unsupported' | 'denied' | 'off' | 'on' | 'checking'
let pushState = 'checking', pushSynced = false;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
// Dentro de la app Android (WebView) no hay push web: la app revisa los avisos por su cuenta.
const inAndroidApp = /; wv\)/.test(navigator.userAgent);
// Los estilos propios de la app (barra inferior, etc.) viven en codigo.css bajo .in-app.
if (inAndroidApp) document.documentElement.classList.add('in-app');
function pushPanelHtml() {
  const staff = isStaff();
  const title = '<h3>Avisos en este dispositivo</h3>';
  const what = staff ? 'de cada reporte nuevo' : 'cuando cambie el estado de tus reportes';
  if (pushState === 'unsupported') {
    if (inAndroidApp && !staff) return `${title}<p class="hint">✅ En la app los avisos de tus reportes llegan solos (pueden tardar unos 15 minutos).</p>`;
    if (inAndroidApp) return `${title}<p class="hint">La app no avisa de reportes nuevos al personal. Para recibir esos avisos al instante, abre <b>proyectocallesegura.cl</b> en Chrome, ingresa y activa los avisos ahí.</p>`;
    return `${title}<p class="hint">Este navegador no permite avisos con la pantalla bloqueada. Abre Calle Segura en Chrome (Android o computador), o en iPhone agrégala a la pantalla de inicio, para recibirlos.</p>`;
  }
  if (pushState === 'denied') return `${title}<p class="hint">Los avisos están bloqueados para este sitio. Para activarlos, toca el candado junto a la dirección → Permisos → Notificaciones → Permitir, y recarga.</p>`;
  if (pushState === 'on') return `${title}<p class="hint">✅ Activos: te avisaremos ${what} aunque tengas el teléfono bloqueado.${staff ? ' Las emergencias se quedan en pantalla hasta que las abras.' : ''}</p><div class="row"><button class="btn sm" type="button" data-push="test">Enviar aviso de prueba</button><button class="btn ghost sm" type="button" data-push="off">Desactivar</button></div>`;
  if (pushState === 'checking') return `${title}<p class="hint">Revisando…</p>`;
  return `${title}<p class="hint">Recibe una notificación ${what}, incluso con la página cerrada o el teléfono bloqueado.</p><button class="btn sm" type="button" data-push="on">Activar avisos</button>`;
}
function updatePushPanel() {
  const box = document.getElementById('push-box');
  if (box) box.innerHTML = pushPanelHtml();
}
async function currentPushSubscription() {
  // getRegistration no se queda esperando si el service worker aún no existe.
  const registration = await navigator.serviceWorker.getRegistration();
  return registration ? registration.pushManager.getSubscription() : null;
}
async function refreshPushState() {
  if (!pushSupported()) { pushState = 'unsupported'; return updatePushPanel(); }
  if (Notification.permission === 'denied') { pushState = 'denied'; return updatePushPanel(); }
  try {
    const subscription = await currentPushSubscription();
    pushState = subscription && Notification.permission === 'granted' ? 'on' : 'off';
    // Una vez por carga, se reconfirma en el servidor (p. ej. tras cambiar de cuenta).
    if (subscription && !pushSynced && S.user) {
      pushSynced = true;
      api('/api/push/subscribe', { method: 'POST', body: subscription.toJSON() }).catch(() => {});
    }
  } catch { pushState = 'off'; }
  updatePushPanel();
}
function base64UrlToBytes(value) {
  const padded = (value + '='.repeat((4 - value.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
async function enablePush() {
  if (!pushSupported()) return toast('Este navegador no permite avisos. Usa Chrome.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') { await refreshPushState(); return toast('Sin permiso no podemos enviarte avisos.'); }
  try {
    const { public_key: publicKey } = await api('/api/push/public-key');
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) });
    const result = await api('/api/push/subscribe', { method: 'POST', body: subscription.toJSON() });
    pushSynced = true;
    toast(result.message);
  } catch (error) { toast(error.message || 'No se pudieron activar los avisos.'); }
  await refreshPushState();
}
async function disablePush({ silent = false } = {}) {
  try {
    const subscription = pushSupported() ? await currentPushSubscription() : null;
    if (subscription) {
      await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } }).catch(() => {});
      await subscription.unsubscribe();
    }
    if (!silent) toast('Avisos desactivados en este dispositivo');
  } catch (error) { if (!silent) toast(error.message); }
  pushSynced = false;
  if (!silent) await refreshPushState();
}
// Mismo número que el título de la pestaña, visible dentro de la app (en el
// celular el título de la pestaña no se ve).
function liveBadgeHtml() {
  return unseenEmergencies
    ? `<span class="badge" data-live-badge aria-label="${plural(unseenEmergencies, 'emergencia sin ver', 'emergencias sin ver')}">${unseenEmergencies}</span>`
    : '';
}
function updateLiveBadge() {
  const link = document.querySelector('.rail a[href="#/muni"][title="Resumen"]');
  if (!link) return;
  link.querySelector('[data-live-badge]')?.remove();
  link.insertAdjacentHTML('beforeend', liveBadgeHtml());
}
// La alerta va justo debajo de la barra superior / pestañas para no taparlas.
function placeLiveAlert() {
  const alertBox = document.querySelector('.live-alert');
  if (!alertBox) return;
  const bottom = Math.max(0, ...[...document.querySelectorAll('header, .rail')]
    .map(el => el.getBoundingClientRect())
    .filter(box => box.height && box.bottom > 0 && box.top < window.innerHeight / 2)
    .map(box => box.bottom));
  alertBox.style.top = `${Math.round(bottom) + 10}px`;
}
window.addEventListener('resize', placeLiveAlert);
window.addEventListener('scroll', placeLiveAlert, { passive: true });
function clearLiveAlert() {
  document.querySelector('.live-alert')?.remove();
  pendingNew.clear();
  pendingEscalated.clear();
  unseenEmergencies = 0;
  document.title = BASE_TITLE;
  updateLiveBadge();
}
async function pollMuniReports() {
  muniPollTimer = null;
  if (!isStaff() || !routeFromLocation().startsWith('muni')) { stopMuniPolling(); return; }
  if (document.visibilityState === 'visible') {
    try {
      const reports = await api('/api/reports');
      if (!isStaff() || !routeFromLocation().startsWith('muni')) { stopMuniPolling(); return; }
      if (!knownReportIds) knownReportIds = new Set(S.reports.map(r => r.id));
      const fresh = reports.filter(r => !knownReportIds.has(r.id));
      reports.forEach(r => knownReportIds.add(r.id));
      const changed = reportsSignature(reports) !== reportsSignature(S.reports);
      const previous = new Map(S.reports.map(r => [r.id, r]));
      const escalated = reports.filter(r => {
        const before = previous.get(r.id);
        return before && isActive(r) && r.status !== 'Resuelto' && priorityRank(r) < priorityRank(before);
      });
      S.reports = reports;
      if (fresh.length || escalated.length) showLiveAlert(fresh, escalated);
      if (changed && !userIsBusy()) {
        if (routeFromLocation() === 'muni/reportes') updateMuniReportRows();
        else render(true);
      }
    } catch (error) {
      if (error.status === 401 || error.status === 403) { stopMuniPolling(); return; }
      // Sin conexión momentánea: se reintenta en el próximo ciclo sin molestar.
    }
  }
  scheduleMuniPoll();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isStaff() && routeFromLocation().startsWith('muni') && !muniPollTimer) pollMuniReports();
});

function openReportMap(reportId) {
  const report = S.reports.find(item => String(item.id) === String(reportId));
  if (!report) return;
  go(isStaff() ? `/muni/reporte/${report.id}` : `/reporte/${report.id}`);
}

/* ---------- eventos ---------- */
document.addEventListener('click', async e => {
  const t = e.target;
  const link = t.closest('a[href]');
  if (link && link.origin === location.origin && link.getAttribute('href').startsWith('#/')) {
    e.preventDefault();
    if (link.matches('[data-clear]')) S.sel = null;
    // "Volver" desde la ficha regresa a donde estaba (inicio o mapa), si vino desde la app.
    if (link.matches('[data-back]') && navigatedInApp) { history.back(); return; }
    go(link.getAttribute('href').slice(1));
    return;
  }
  const reportRow = t.closest('tr[data-report-map]');
  if (reportRow && !t.closest('a,button,input,select,textarea,[contenteditable="true"]')) {
    openReportMap(reportRow.dataset.reportMap);
    return;
  }
  if (t.closest('[data-outbox-retry]')) { await flushOutbox({ manual: true }); return; }
  const pwToggle = t.closest('[data-pw-toggle]');
  if (pwToggle) {
    const input = pwToggle.parentElement.querySelector('input');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    const label = show ? 'Ocultar contraseña' : 'Mostrar contraseña';
    pwToggle.setAttribute('aria-label', label);
    pwToggle.title = label;
    pwToggle.innerHTML = ico(show ? 'eyeOff' : 'eye');
    return;
  }
  if (t.closest('[data-theme-toggle]')) { applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'); return; }
  const themeSet = t.closest('[data-theme-set]');
  if (themeSet) { applyTheme(themeSet.dataset.themeSet); return; }
  if (t.closest('[data-export-reports]')) { exportMuniReports(); return; }
  const liveOpen = t.closest('[data-live-alert-open]');
  if (liveOpen) { clearLiveAlert(); openReportMap(liveOpen.dataset.liveAlertOpen); return; }
  if (t.closest('[data-live-alert-close]')) { clearLiveAlert(); return; }
  const backupButton = t.closest('[data-backup-download]');
  if (backupButton) { await downloadBackup(backupButton); return; }
  const pushAction = t.closest('[data-push]')?.dataset.push;
  if (pushAction === 'on') { await enablePush(); return; }
  if (pushAction === 'off') { await disablePush(); return; }
  if (pushAction === 'test') {
    try { toast((await api('/api/push/test', { method: 'POST' })).message + '. Debería llegarte en unos segundos.'); }
    catch (error) { toast(error.message); }
    return;
  }
  if (t.closest('[data-live-alert-all]')) { clearLiveAlert(); go('/muni/reportes'); return; }
  const feedbackButton = t.closest('[data-feedback]');
  if (feedbackButton) {
    if (feedbackButton.dataset.solved === '1') await sendFeedback(feedbackButton.dataset.feedback, true);
    else askNotSolved(feedbackButton.dataset.feedback);
    return;
  }
  const dupView = t.closest('[data-dup-view]');
  if (dupView) { setPickerExpanded(false); openReportMap(dupView.dataset.dupView); return; }
  if (t.closest('[data-false-report]')) { showFalseReport(t.closest('[data-false-report]').dataset.falseReport); return; }
  if (t.closest('#register-passkey')) { await registerPasskey(); return; }
  if (t.closest('#passkey-login')) { await loginWithPasskey(); return; }
  if (t.closest('[data-code-login-start]')) { loginCodeEmail = $('#em')?.value.trim() || loginCodeEmail; loginCodeSent = false; }
  if (t.closest('[data-code-login-reset]')) { e.preventDefault(); loginCodeSent = false; render(true); return; }
  if (t.closest('[data-totp-setup]')) {
    try {
      const setup = await api('/api/totp/setup');
      if (setup.enabled) { S.user.totp_enabled = 1; localStorage.setItem('cs_user', JSON.stringify(S.user)); render(true); return; }
      const target = document.querySelector('#totp-setup');
      if (target) {
        // El QR se genera aquí mismo: el secreto nunca sale del navegador hacia terceros.
        let qrImage = '';
        try { qrImage = `<img class="totp-qr" src="${esc(await totpQrDataUrl(setup.otpauth_uri))}" alt="Código QR para configurar el autenticador">`; }
        catch { qrImage = '<p class="hint">No se pudo mostrar el código QR. Usa la clave de abajo.</p>'; }
        target.hidden = false;
        target.innerHTML = `<p class="hint">1. Escanea el código QR con tu app de autenticación.<br>2. Escribe el código de 6 dígitos que aparece en la app.</p>${qrImage}<p class="hint">¿No puedes escanear? Agrega esta clave en la app: <code>${esc(setup.secret)}</code></p><label for="totp-code">Código de 6 dígitos</label><input id="totp-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000"><button class="btn pr" type="button" data-totp-enable>Activar</button>`;
      }
    } catch (error) { toast(error.message); }
    return;
  }
  if (t.closest('[data-totp-enable]')) {
    try {
      const result = await api('/api/totp/enable', { method: 'POST', body: { code: $('#totp-code').value.trim() } });
      S.user.totp_enabled = result.totp_enabled; localStorage.setItem('cs_user', JSON.stringify(S.user)); toast(result.message); render(true);
      showRecoveryCodes(result.recovery_codes);
    } catch (error) { toast(error.message); }
    return;
  }
  if (t.closest('[data-history-back]')) { history.length > 1 ? history.back() : go('/'); return; }
  if (t.closest('[data-totp-disable]')) {
    try {
      const result = await api('/api/totp/disable', { method: 'POST', body: { password: $('#totp-disable-password').value } });
      S.user.totp_enabled = 0; localStorage.setItem('cs_user', JSON.stringify(S.user)); toast(result.message); render(true);
    } catch (error) { toast(error.message); }
    return;
  }
  if (t.closest('[data-recovery-regenerate]')) {
    try {
      const result = await api('/api/totp/recovery-codes', { method: 'POST', body: { code: $('#recovery-totp').value.trim() } });
      toast(result.message);
      showRecoveryCodes(result.recovery_codes);
    } catch (error) { toast(error.message); }
    return;
  }
  if (t.closest('[data-mfa-recovery]')) {
    e.preventDefault();
    const input = $('#mfa-code');
    const recovery = input.inputMode === 'numeric';
    Object.assign(input, { inputMode: recovery ? 'text' : 'numeric', placeholder: recovery ? 'ABCD-EFGH' : '000000', value: '' });
    input.autocomplete = recovery ? 'off' : 'one-time-code';
    input.style.textTransform = recovery ? 'uppercase' : '';
    $('#mfa-label').textContent = recovery ? 'Código de recuperación' : 'Código de 6 dígitos';
    t.closest('[data-mfa-recovery]').textContent = recovery ? 'Usar el código de la app' : '¿No tienes tu celular? Usa un código de recuperación';
    input.focus();
    return;
  }
  if (t.closest('[data-dismiss-report-confirmation]')) {
    localStorage.removeItem('cs_last_report');
    t.closest('.report-confirmation')?.remove();
    return;
  }
  const pin = t.closest('[data-pin]');
  if (pin) { go(`/reporte/${pin.dataset.pin}`); return; }
  if (t.closest('[data-clear-detail]')) { S.sel = null; if (isStaff()) go('/muni/reportes'); else render(); return; }
  const voteButton = t.closest('[data-vote]');
  if (voteButton) { voteButton.disabled = true; await sendVote(voteButton.dataset.report, voteButton.dataset.vote); return; }
  if (t.closest('[data-clear]')) { S.sel = null; }
  const nextStep = t.closest('[data-report-next]');
  if (nextStep) {
    if (nextStep.dataset.reportNext === '2' && $('#cat')?.value === 'Otro' && !$('#customcat')?.value.trim()) {
      toast('Escribe qué está pasando');
      $('#customcat').focus();
      return;
    }
    if (nextStep.dataset.reportNext === '3' && emergencyDescriptionMissing()) return;
    setReportStep(+nextStep.dataset.reportNext);
    return;
  }
  const backStep = t.closest('[data-report-back]');
  if (backStep) { setReportStep(+backStep.dataset.reportBack); return; }
  const photoButton = t.closest('[data-view-photo]');
  if (photoButton) { await showReportPhoto(photoButton); return; }
  const messagesTrigger = t.closest('[data-messages]');
  if (messagesTrigger) { await showReportMessages(messagesTrigger.dataset.messages); return; }
  const historyButton = t.closest('[data-history]');
  if (historyButton) { await showReportHistory(historyButton.dataset.history); return; }
  const readButton = t.closest('[data-read-notification]');
  if (readButton) {
    try {
      await api(`/api/notifications/${readButton.dataset.readNotification}/read`, { method: 'POST', body: {} });
      S.notifications = S.notifications.map(notification => notification.id === Number(readButton.dataset.readNotification)
        ? { ...notification, is_read: 1 }
        : notification);
      render(true);
    } catch (error) { toast(error.message); }
    return;
  }
  const fl = t.closest('[data-filter]');
  if (fl) { S.filter = fl.dataset.filter; S.sel = null; render(); return; }
  const ty = t.closest('[data-type]');
  if (ty) {
    saveReportForm();
    S.type = ty.dataset.type;
    document.querySelectorAll('[data-type]').forEach(b => b.classList.toggle('on', b === ty));
    document.querySelectorAll('.report-submit').forEach(button => {
      button.classList.remove('em', 'pr');
      button.classList.add(S.type);
    });
    setEmergencyService();
    setCategoryOptions();
    setCustomCategory();
    setReportPhotoVisibility();
    return;
  }
  if (t.closest('#open-picker')) { setPickerExpanded(true); return; }
  if (t.closest('#close-picker')) { setPickerExpanded(false); return; }
  if (t.closest('[data-remove-photo]')) { clearReportPhoto(); return; }
  if (t.closest('[data-stop-tracking]')) { stopLiveTracking(); render(); return; }
  if (t.closest('#usegps')) { useGps(); return; }
  const bl = t.closest('[data-block]');
  if (bl) {
    try { await api(`/api/users/${bl.dataset.block}/block`, { method: 'POST', body: { email: S.user.email, blocked: +bl.dataset.to } }); toast(+bl.dataset.to ? 'Usuario bloqueado: ya no puede ver ni crear reportes' : 'Usuario desbloqueado'); render(); } catch (err) { toast(err.message); }
  }
});
document.addEventListener('change', async e => {
  if (e.target.id === 'report-photo') {
    const file = e.target.files?.[0];
    if (!file) { clearReportPhoto(); return; }
    if (file.size > 40 * 1024 * 1024) { clearReportPhoto(); toast('La foto es demasiado grande'); return; }
    if (file.type && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      clearReportPhoto();
      toast('Usa una foto JPG, PNG o WebP');
      return;
    }
    const small = await shrinkPhoto(file);
    if (small.size > 5 * 1024 * 1024) { clearReportPhoto(); toast('La foto no debe superar 5 MB'); return; }
    S.photo = small;
    if (photoPreviewUrl) URL.revokeObjectURL(photoPreviewUrl);
    photoPreviewUrl = URL.createObjectURL(small);
    $('#photo-preview').src = photoPreviewUrl;
    $('#photo-preview-wrap').hidden = false;
    return;
  }
  if (e.target.id === 'service') { saveReportForm(); setCategoryOptions(); setCustomCategory(); setReportPhotoVisibility(); return; }
  if (e.target.id === 'cat') { saveReportForm(); setCustomCategory(); updateDuplicateHint(); return; }
  if (e.target.id === 'customcat') { updateDuplicateHint(); return; }
  if (e.target.id === 'muni-status-filter') { S.muniStatus = e.target.value; updateMuniReportRows(); return; }
  if (e.target.id === 'muni-type-filter') { S.muniType = e.target.value; updateMuniReportRows(); return; }
  if (e.target.id === 'muni-sort') { S.muniSort = e.target.value; localStorage.setItem('cs_muni_sort', S.muniSort); updateMuniReportRows(); return; }
  if (e.target.id === 'muni-priority-filter') { S.muniPriority = e.target.value; updateMuniReportRows(); return; }
  if (e.target.id === 'muni-assignee-filter') { S.muniAssignee = e.target.value; updateMuniReportRows(); return; }
  const assignment = e.target.closest('[data-assignment]');
  if (assignment) {
    try {
      await api(`/api/reports/${assignment.dataset.assignment}/assignment`, {
        method: 'POST',
        body: { user_id: assignment.value ? Number(assignment.value) : null }
      });
      toast('Responsable actualizado');
      render();
    } catch (error) { toast(error.message); }
    return;
  }
  const priority = e.target.closest('[data-priority]');
  if (priority) {
    try {
      await api(`/api/reports/${priority.dataset.priority}/priority`, { method: 'POST', body: { priority: priority.value } });
      // Se actualiza la copia local para no avisarse a sí mismo de su propio cambio.
      const changedReport = S.reports.find(r => String(r.id) === priority.dataset.priority);
      if (changedReport) changedReport.priority = priority.value;
      toast('Prioridad actualizada');
      render();
    } catch (error) { toast(error.message); }
    return;
  }
  const sel = e.target.closest('[data-status]');
  if (!sel) return;
  try {
    await api(`/api/reports/${sel.dataset.status}/status`, { method: 'POST', body: { email: S.user.email, status: sel.value } });
    toast(sel.value === DISCARDED
      ? 'Reporte descartado: ya no aparece en el mapa ni en las estadísticas. Para recuperarlo, cambia su estado.'
      : 'Estado actualizado');
    render();
  } catch (err) { toast(err.message); }
});
document.addEventListener('input', e => {
  if (e.target.id !== 'muni-search') return;
  S.muniSearch = e.target.value;
  updateMuniReportRows();
});
document.addEventListener('submit', async e => {
  e.preventDefault();
  if (e.target.id === 'delete-account-form') {
    const confirmText = $('#delete-confirm').value.trim().toUpperCase();
    if (confirmText !== 'ELIMINAR') { toast('Escribe ELIMINAR para confirmar'); return; }
    const button = e.target.querySelector('button');
    button.disabled = true;
    try {
      await api('/api/account/delete', { method: 'POST', body: { confirm: confirmText } });
    } catch (error) { button.disabled = false; toast(error.message); return; }
    try { await disablePush({ silent: true }); } catch {}
    for (const item of myOutbox()) { try { await removeFromOutbox(item.client_id); } catch {} }
    pushSynced = false; pushState = 'checking';
    S.user = null; S.reports = []; S.users = []; S.notifications = []; localStorage.removeItem('cs_user');
    history.replaceState({}, '', '#/'); await render();
    toast('Tu cuenta y tus reportes fueron eliminados');
    return;
  }
  if (e.target.id === 'phone-form') {
    const phone = $('#phone-number').value.trim();
    const action = e.submitter?.value;
    try {
      const path = action === 'verify' ? '/api/phone/verify' : '/api/phone/save';
      const body = action === 'verify' ? { phone_number: phone, code: $('#phone-code').value.trim() } : { phone_number: phone };
      const result = await api(path, { method: 'POST', body });
      if (S.user) { S.user.phone_number = result.phone_number || phone; S.user.phone_verified = action === 'verify' ? 1 : 0; localStorage.setItem('cs_user', JSON.stringify(S.user)); }
      toast(result.message); render(true);
    } catch (error) { toast(error.message); }
    return;
  }
  if (e.target.id === 'mfa-form') {
    try {
      S.user = await api('/api/totp/login', { method: 'POST', body: { mfa_token: pendingMfaToken, code: $('#mfa-code').value.trim() } });
      const left = S.user.recovery_codes_left; delete S.user.recovery_codes_left;
      localStorage.setItem('cs_user', JSON.stringify(S.user)); pendingMfaToken = '';
      if (left !== undefined) toast(left ? `Usaste un código de recuperación. Te quedan ${left}. Si cambiaste de celular, ve a Perfil para configurarlo de nuevo.` : 'Usaste tu último código de recuperación. Genera nuevos en Perfil.');
      else toast('Hola, ' + personName(S.user));
      go(isStaff() ? '/muni' : '/', true);
    } catch (error) { toast(error.message); }
    return;
  }
  if (e.target.id === 'code-login-form') {
    if (e.submitter?.value === 'send') {
      const field = $('#code-em');
      if (field) loginCodeEmail = field.value.trim();
      try {
        await api('/api/login/code/request', { method: 'POST', body: { email: loginCodeEmail } });
        const firstSend = !loginCodeSent;
        loginCodeSent = true;
        if (firstSend) render(true);
        toast(firstSend ? 'Te enviamos el código. Revisa tu correo.' : 'Código reenviado. Usa el más reciente.');
      } catch (err) {
        // Si ya hay un código vigente, se pasa igual al paso de escribirlo.
        if (err.status === 429 && !loginCodeSent && /Ya te enviamos/.test(err.message)) { loginCodeSent = true; render(true); }
        toast(err.message);
      }
      return;
    }
    try {
      S.user = await api('/api/login/code/verify', { method: 'POST', body: { email: loginCodeEmail, code: $('#code-value').value.trim() } });
      localStorage.setItem('cs_user', JSON.stringify(S.user));
      loginCodeEmail = ''; loginCodeSent = false;
      toast('Hola, ' + personName(S.user));
      go(isStaff() ? '/muni' : '/', true);
    } catch (err) {
      if (err.payload?.mfa_required) {
        pendingMfaToken = err.payload.mfa_token;
        loginCodeSent = false;
        go('/mfa', true);
        return;
      }
      toast(err.message);
    }
    return;
  }
  if (e.target.id === 'lform') {
    try {
      S.user = await api('/api/login', { method: 'POST', body: { email: $('#em').value, password: $('#pw').value } });
      localStorage.setItem('cs_user', JSON.stringify(S.user));
      toast('Hola, ' + personName(S.user));
      go(isStaff() ? '/muni' : '/', true);
    } catch (err) {
      if (err.payload?.mfa_required) {
        pendingMfaToken = err.payload.mfa_token;
        go('/mfa', true);
        return;
      }
      if (err.payload?.verification_required) {
        pendingVerificationEmail = err.payload.email || $('#em').value;
        go('/verificar-correo', true);
      }
      toast(err.message);
    }
  }
  if (e.target.id === 'regform') {
    try {
      const result = await api('/api/register', { method: 'POST', body: { full_name: $('#reg-name').value, email: $('#reg-em').value, phone_number: $('#reg-phone').value, password: $('#reg-pw').value, accept_privacy: $('#reg-privacy').checked } });
      pendingVerificationEmail = result.email || $('#reg-em').value;
      go('/verificar-correo', true);
      toast('Te enviamos un código para confirmar tu correo.');
    } catch (err) {
      if (err.payload?.verification_required) {
        pendingVerificationEmail = err.payload.email || $('#reg-em').value;
        go('/verificar-correo', true);
      }
      toast(err.message);
    }
  }
  if (e.target.id === 'verify-email-form') {
    const email = $('#verify-em').value.trim();
    pendingVerificationEmail = email;
    if (e.submitter?.value === 'resend') {
      try {
        const result = await api('/api/resend-verification', { method: 'POST', body: { email } });
        toast(result.message);
      } catch (err) { toast(err.message); }
      return;
    }
    try {
      S.user = await api('/api/verify-email', { method: 'POST', body: { email, code: $('#verify-code').value.trim() } });
      localStorage.setItem('cs_user', JSON.stringify(S.user));
      pendingVerificationEmail = '';
      toast('Correo confirmado. Hola, ' + personName(S.user));
      go(isStaff() ? '/muni' : '/', true);
    } catch (err) { toast(err.message); }
  }
  if (e.target.id === 'rform') {
    if (!S.pick) { toast('Falta marcar el lugar: toca el mapa o usa tu ubicación'); return; }
    const category = $('#cat').value === 'Otro' ? $('#customcat').value.trim() : $('#cat').value;
    if (!category) { toast('Escribe qué está pasando'); return; }
    if (emergencyDescriptionMissing()) return;
    const service = S.type === 'em' ? $('#service').value : '';
    const report = { email: S.user.email, type: S.type, category, emergency_service: service, description: $('#desc').value, address: $('#addr').value, latitude: S.pick.lat, longitude: S.pick.lon };
    if (S.photo && S.type === 'pr' && $('#photo-public')?.checked) report.photo_public = 1;
    const item = { client_id: newClientId(), email: S.user.email, report, photo: S.photo || null, photoName: S.photo?.name || '', saved_at: Date.now() };
    const submitButtons = document.querySelectorAll('.report-submit');
    submitButtons.forEach(button => { button.disabled = true; });
    try {
      // Sin señal no vale la pena esperar 15 segundos: se guarda de inmediato.
      if (navigator.onLine === false) throw Object.assign(new Error('Sin conexión'), { offline: true });
      const created = await api('/api/reports', { method: 'POST', body: outboxBody(item) });
      if (S.type === 'em' && category === 'Robo o asalto' && $('#track-location').checked) startLiveTracking(created.id);
      localStorage.setItem('cs_last_report', JSON.stringify({ id: created.id, createdAt: Date.now() }));
      S.pick = null; S.form = {}; clearReportPhoto(); toast('Reporte enviado. ¡Gracias!'); go('/mapa');
    } catch (err) {
      if (!err.offline) { toast(err.message); return; }
      // Se anota la hora real, para que el personal sepa que ocurrió antes de llegar.
      const when = new Date(item.saved_at).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      const note = `\n[Creado sin señal el ${when}; enviado al volver la conexión]`;
      item.report = { ...report, description: report.description.slice(0, 1000 - note.length) + note };
      try { await saveToOutbox(item); } catch {
        toast('No hay señal y no pudimos guardar el reporte en este teléfono. Intenta de nuevo cuando tengas conexión.');
        return;
      }
      S.offline = true;
      S.pick = null; S.form = {}; clearReportPhoto();
      toast('📴 Sin señal: tu reporte quedó guardado en el teléfono y se enviará solo cuando vuelva la conexión.');
      go('/mapa');
    } finally {
      submitButtons.forEach(button => { button.disabled = false; });
    }
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('#picker-panel')?.classList.contains('expanded')) { setPickerExpanded(false); return; }
  const reportRow = e.target.closest?.('tr[data-report-map]');
  if ((e.key === 'Enter' || e.key === ' ') && reportRow && e.target === reportRow) {
    e.preventDefault();
    openReportMap(reportRow.dataset.reportMap);
    return;
  }
  if (e.key === 'Enter' && e.target.closest?.('[data-pin]')) e.target.closest('[data-pin]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
window.addEventListener('hashchange', render);
render().finally(() => setTimeout(() => $('#splash').classList.add('off'), 900));
loadOutbox().then(() => flushOutbox());
})();
