// ── ESTADO DE RED EN VIVO ─────────────────────────────────
// El pfSense (cron cada 2 min, /root/monitor_red.php) hace ping+ARP a cada equipo registrado
// en el DHCP y publica el resultado en Firestore: maps/estado. Acá se lee en vivo y se pinta:
//   - punto verde/rojo/gris en cada equipo del mapa (se cruza por IP, y si no por MAC)
//   - "SECTOR CAÍDO" cuando todos los equipos de un área que estaban andando se caen juntos
//   - aviso arriba si el monitor deja de mandar datos (= pfSense o internet de la Región caídos)
//   - estado de las dos conexiones a internet
//   - panel "📡 Red" con todos los equipos, y selector de IP al editar un equipo
// Fuera de horario de oficina los equipos apagados se ven en gris, no en rojo.

const EST_CFG = {
  horario: { dias: [1, 2, 3, 4, 5], desde: 7, hasta: 16 }, // lun a vie, 7 a 16 h
  monitorViejoMin: 6,       // sin datos hace más de esto → aviso
  sectorVentanaMin: 15,     // para "sector caído": los equipos estaban arriba hace menos de esto
  sectorMinEquipos: 2,
  urlLocal: 'http://192.168.1.17/estado_red.json' // respaldo solo si la página se abre por http dentro de la red
};

let EST = null;          // último documento de estado
let EST_ERR = null;      // texto de error si no se puede leer
let EST_FUENTE = '';

function estEnHorario(d = new Date()) {
  const h = d.getHours() + d.getMinutes() / 60;
  return EST_CFG.horario.dias.includes(d.getDay()) && h >= EST_CFG.horario.desde && h < EST_CFG.horario.hasta;
}
function estNorm(mac) { return (mac || '').toLowerCase().replace(/-/g, ':').trim(); }
function estHace(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 90) return 'hace ' + s + ' s';
  if (s < 5400) return 'hace ' + Math.round(s / 60) + ' min';
  if (s < 172800) return 'hace ' + Math.round(s / 3600) + ' h';
  return 'hace ' + Math.round(s / 86400) + ' días';
}
function estHora(ts) { return ts ? new Date(ts * 1000).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'; }

// Busca el host del monitor que corresponde a un equipo del mapa
function estHostDe(d) {
  if (!EST || !d) return null;
  const hosts = EST.hosts || {};
  if (d.ip && hosts[d.ip.trim()]) return Object.assign({ ip: d.ip.trim() }, hosts[d.ip.trim()]);
  const mac = estNorm(d.mac);
  if (mac) for (const [ip, h] of Object.entries(hosts)) if (estNorm(h.mac) === mac) return Object.assign({ ip }, h);
  return null;
}

// 'up' | 'down' | 'off' (apagado fuera de horario) | 'nodata' (sin IP/MAC o sin monitor)
function estDe(d) {
  const h = estHostDe(d);
  if (!h || estMonitorViejo()) return { cls: 'nodata', h };
  if (h.up) return { cls: 'up', h };
  return { cls: estEnHorario() ? 'down' : 'off', h };
}
function estMonitorViejo() { return !EST || (Date.now() / 1000 - EST.ts) > EST_CFG.monitorViejoMin * 60; }

function estAreaDe(d) {
  return S.areas.find(a => d.x >= a.x && d.x <= a.x + a.w && d.y >= a.y && d.y <= a.y + a.h) || null;
}

// Resumen por área: cuántos equipos con estado, cuántos arriba, y si el sector se cayó entero
function estSectores() {
  const r = {};
  if (!EST) return r;
  const ahora = Date.now() / 1000;
  for (const d of S.devices) {
    const a = estAreaDe(d); if (!a) continue;
    const h = estHostDe(d); if (!h) continue;
    const s = r[a.id] || (r[a.id] = { total: 0, up: 0, recienCaidos: 0 });
    s.total++;
    if (h.up) s.up++;
    else if (h.ultimo_arriba && ahora - h.ultimo_arriba < EST_CFG.sectorVentanaMin * 60) s.recienCaidos++;
  }
  for (const s of Object.values(r)) {
    s.caido = !estMonitorViejo() && s.total >= EST_CFG.sectorMinEquipos && s.up === 0 && s.recienCaidos === s.total;
  }
  return r;
}

// ── Lectura de datos ───────────────────────────────────────
function estIniciar() {
  estInyectarUI();
  if (typeof fbDB !== 'undefined' && fbDB) {
    fbDB.collection('maps').doc('estado').onSnapshot(snap => {
      if (!snap.exists) { EST_ERR = 'El monitor todavía no publicó datos'; estRespaldoLocal(); return; }
      EST = snap.data(); EST_ERR = null; EST_FUENTE = 'Firebase'; estRefrescar();
    }, err => {
      EST_ERR = err.code === 'permission-denied' ? 'Falta la regla de Firebase para maps/estado' : (err.code || err.message);
      estRespaldoLocal();
    });
  } else {
    EST_ERR = 'Firebase no disponible'; estRespaldoLocal();
  }
  setInterval(estRefrescar, 30000); // para que "hace X min" y el aviso de monitor caído se actualicen solos
}

let _estLocalTimer = null;
function estRespaldoLocal() {
  // Solo funciona si la página se abre por http dentro de la red (desde https el navegador lo bloquea)
  if (location.protocol === 'https:') { estRefrescar(); return; }
  const cargar = () => fetch(EST_CFG.urlLocal + '?t=' + Date.now()).then(r => r.json())
    .then(j => { EST = j; EST_FUENTE = 'pfSense (red local)'; EST_ERR = null; estRefrescar(); })
    .catch(() => estRefrescar());
  cargar();
  if (!_estLocalTimer) _estLocalTimer = setInterval(cargar, 60000);
}

// ── Pintado ────────────────────────────────────────────────
function estRefrescar() {
  estPintarMarcadores();
  estPintarSectores();
  estPintarBarra();
  if (document.getElementById('red-modal')?.classList.contains('open')) estPintarPanel();
  if (S.sel) estPintarDetalle(S.sel);
}

function estPintarMarcadores() {
  for (const el of devLayer.querySelectorAll('.dmarker')) {
    const d = S.devices.find(x => x.id === el.dataset.id); if (!d) continue;
    const { cls, h } = estDe(d);
    el.classList.remove('est-up', 'est-down', 'est-off', 'est-nodata');
    el.classList.add('est-' + cls);
    let dot = el.querySelector('.est-dot');
    if (!dot) { dot = document.createElement('span'); dot.className = 'est-dot'; el.querySelector('.ico')?.appendChild(dot); }
    dot.title = cls === 'up' ? 'Conectado' : cls === 'down' ? 'Sin respuesta desde ' + estHora(h?.caido_desde)
      : cls === 'off' ? 'Apagado (fuera de horario)' : 'Sin datos (cargale IP o MAC)';
  }
}

function estPintarSectores() {
  areasSvg.querySelectorAll('.est-sector').forEach(n => n.remove());
  const sec = estSectores();
  for (const a of S.areas) {
    const s = sec[a.id]; if (!s) continue;
    const NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(NS, 'g'); g.setAttribute('class', 'est-sector'); g.setAttribute('pointer-events', 'none');
    if (s.caido) {
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', a.x); r.setAttribute('y', a.y); r.setAttribute('width', a.w); r.setAttribute('height', a.h);
      r.setAttribute('rx', 5); r.setAttribute('class', 'est-sector-caido');
      g.appendChild(r);
    }
    const txt = document.createElementNS(NS, 'text');
    txt.setAttribute('x', a.x + a.w - 8); txt.setAttribute('y', a.y + a.h - 8);
    txt.setAttribute('text-anchor', 'end'); txt.setAttribute('font-size', s.caido ? '13' : '11');
    txt.setAttribute('font-weight', '700'); txt.setAttribute('font-family', 'Segoe UI, system-ui, sans-serif');
    txt.setAttribute('fill', s.caido ? '#ef4444' : (s.up === s.total ? '#22c55e' : '#94a3b8'));
    txt.textContent = s.caido ? '⚠ SECTOR CAÍDO' : `${s.up}/${s.total} en línea`;
    g.appendChild(txt);
    areasSvg.appendChild(g);
  }
}

function estPintarBarra() {
  const barra = document.getElementById('est-banner');
  const pill = document.getElementById('est-pill');
  if (!barra || !pill) return;
  let aviso = '';
  if (!EST) aviso = '📡 Estado de red: ' + (EST_ERR || 'esperando datos del monitor…');
  else if (estMonitorViejo()) aviso = `⚠️ El monitor no manda datos desde ${estHora(EST.ts)} — ¿se cayó internet de la Región o el pfSense?`;
  else {
    const caidos = Object.entries(estSectores()).filter(([, s]) => s.caido).map(([id]) => S.areas.find(a => a.id === id)?.name).filter(Boolean);
    const gwMal = (EST.gateways || []).filter(g => g.estado && g.estado !== 'online');
    if (caidos.length) aviso = '🔴 Sector caído: ' + caidos.join(', ');
    if (gwMal.length) aviso = (aviso ? aviso + ' · ' : '') + '🌐 Internet con problemas: ' + gwMal.map(g => `${g.nombre} (${g.estado})`).join(', ');
  }
  barra.textContent = aviso; barra.style.display = aviso ? 'block' : 'none';
  barra.className = 'est-banner' + (EST && !estMonitorViejo() && !aviso.startsWith('📡') ? ' grave' : '');

  if (EST) {
    const r = EST.resumen || {};
    const gws = (EST.gateways || []).map(g => `<span class="${g.estado === 'online' ? 'ok' : 'mal'}" title="pérdida ${esc(String(g.perdida))} · ${esc(String(g.rtt))}">${esc(g.nombre)}</span>`).join(' ');
    const num = v => Number.isFinite(Number(v)) ? String(Number(v)) : '?';
    pill.innerHTML = `<span class="${estMonitorViejo() ? 'mal' : 'ok'}">●</span> ${num(r.arriba)}/${num(r.registrados)} en línea · ${gws} · <small>${esc(estHace(Number(EST.ts)))}</small>`;
  } else pill.innerHTML = '<span class="mal">●</span> sin datos';
}

function estPintarDetalle(id) {
  const wrap = document.getElementById('detail-wrap');
  const d = S.devices.find(x => x.id === id); if (!wrap || !d) return;
  wrap.querySelector('.est-detalle')?.remove();
  const { cls, h } = estDe(d);
  const txt = { up: '🟢 Conectado', down: '🔴 Sin respuesta', off: '⚪ Apagado (fuera de horario)', nodata: '⚪ Sin datos' }[cls];
  let extra = '';
  if (h) {
    if (cls === 'down' || cls === 'off') extra = `Última vez visto: ${estHora(h.ultimo_arriba)} (${estHace(h.ultimo_arriba)})`;
    if (h.mac_distinta) extra += `<br>⚠ En la red aparece con otra MAC: ${esc(h.mac_distinta)}`;
    if (!d.ip) extra += `<br>IP según el DHCP: ${esc(h.ip)}`;
  } else extra = 'Cargale la IP o la MAC (✏️ Editar → "Elegir de la red").';
  const div = document.createElement('div');
  div.className = 'd-field est-detalle';
  div.innerHTML = `<label>Estado de red</label><div class="val">${txt}<br><small style="color:var(--muted)">${extra}</small></div>`;
  const header = wrap.querySelector('.d-header');
  header ? header.after(div) : wrap.prepend(div);
}

// ── Panel "📡 Red": todos los equipos que controla el monitor ─
function estAbrirPanel() { document.getElementById('red-modal').classList.add('open'); estPintarPanel(); }
function estCerrarPanel() { document.getElementById('red-modal').classList.remove('open'); }

function estPintarPanel() {
  const cuerpo = document.getElementById('red-lista');
  if (!EST) { cuerpo.innerHTML = `<p style="color:var(--muted)">${esc(EST_ERR || 'Sin datos todavía')}</p>`; return; }
  const q = (document.getElementById('red-buscar').value || '').toLowerCase();
  const filtro = document.getElementById('red-filtro').value;
  const enMapa = {};
  for (const d of S.devices) { const h = estHostDe(d); if (h) enMapa[h.ip] = d; }
  const filas = Object.entries(EST.hosts || {}).map(([ip, h]) => ({ ip, ...h, dev: enMapa[ip] }))
    .filter(x => filtro === 'todos' || (filtro === 'up' ? x.up : filtro === 'down' ? !x.up : !x.dev))
    .filter(x => !q || [x.ip, x.mac, x.nombre, x.dev?.name].join(' ').toLowerCase().includes(q))
    .sort((a, b) => (b.up - a.up) || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  let html = `<div style="color:var(--muted);font-size:.72rem;margin-bottom:8px">Fuente: ${esc(EST_FUENTE)} · actualizado ${estHace(EST.ts)} · ${filas.length} equipos</div>`;
  html += '<table class="red-tabla"><tr><th></th><th>IP</th><th>Nombre en el DHCP</th><th>En el mapa</th><th>Última vez</th></tr>';
  for (const x of filas) {
    html += `<tr><td>${x.up ? '🟢' : (estEnHorario() ? '🔴' : '⚪')}</td><td><code>${esc(x.ip)}</code><br><small>${esc(x.mac || '')}</small></td>
      <td>${esc(x.nombre || '—')}</td>
      <td>${x.dev ? `<a href="#" onclick="estIrA('${x.dev.id}');return false">${esc(x.dev.name)}</a>` : '<span style="color:var(--muted)">—</span>'}</td>
      <td>${x.up ? 'ahora' : estHace(x.ultimo_arriba)}</td></tr>`;
  }
  html += '</table>';
  const nr = Object.entries(EST.no_registrados || {});
  if (nr.length) html += `<p style="margin-top:12px;font-size:.75rem;color:var(--muted)">Vistos en la red pero sin registrar en el DHCP (IP fija puesta a mano): ${nr.map(([ip, mac]) => `<code>${esc(ip)}</code> ${esc(mac)}`).join(' · ')}</p>`;
  cuerpo.innerHTML = html;
}
function estIrA(id) { estCerrarPanel(); const d = S.devices.find(x => x.id === id); if (d) { select(id); panTo(d); } }

// ── Selector "Elegir de la red" en el modal de equipo ───────
function estLlenarSelector() {
  const sel = document.getElementById('d-est-pick'); if (!sel) return;
  const usados = new Set(S.devices.filter(d => d.id !== S.editId).map(d => estHostDe(d)?.ip).filter(Boolean));
  const hosts = Object.entries(EST?.hosts || {}).map(([ip, h]) => ({ ip, ...h }))
    .sort((a, b) => (b.up - a.up) || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  sel.innerHTML = '<option value="">— Elegir de la red (conectados primero) —</option>' + hosts.map(h =>
    `<option value="${esc(h.ip)}">${h.up ? '🟢' : '⚫'} ${esc(h.ip)} — ${esc(h.nombre || 'sin nombre')}${usados.has(h.ip) ? ' (ya está en el mapa)' : ''}</option>`).join('');
  sel.disabled = !hosts.length;
}
function estElegir(ip) {
  const h = EST?.hosts?.[ip]; if (!h) return;
  document.getElementById('d-ip').value = ip;
  if (h.mac) document.getElementById('d-mac').value = h.mac;
  if (!document.getElementById('d-host').value && h.nombre) document.getElementById('d-host').value = h.nombre;
}

// ── UI que se agrega a la página ───────────────────────────
function estInyectarUI() {
  const css = document.createElement('style');
  css.textContent = `
    .dmarker .ico { position:relative; }
    .est-dot { position:absolute; right:-3px; bottom:-3px; width:12px; height:12px; border-radius:50%; border:2px solid #0f1117; background:#64748b; }
    .est-up .est-dot { background:#22c55e; }
    .est-down .est-dot { background:#ef4444; animation:pulse 1.2s infinite; }
    .est-down .ico { border-color:#ef4444 !important; }
    .est-off .ico, .est-nodata .ico { opacity:.75; }
    .est-sector-caido { fill:#ef4444; fill-opacity:.18; stroke:#ef4444; stroke-width:3; animation:pulse 1.2s infinite; }
    .est-banner { display:none; padding:6px 14px; font-size:.8rem; background:#1e2130; border-bottom:1px solid var(--border); color:#cbd5e1; }
    .est-banner.grave { background:#3b1219; color:#fecaca; border-color:#7f1d1d; font-weight:600; }
    #est-pill { font-size:.72rem; color:var(--muted); cursor:pointer; white-space:nowrap; }
    #est-pill .ok { color:#22c55e; } #est-pill .mal { color:#ef4444; font-weight:700; }
    .red-tabla { width:100%; border-collapse:collapse; font-size:.75rem; }
    .red-tabla th { text-align:left; color:var(--muted); font-weight:600; padding:4px 6px; border-bottom:1px solid var(--border); position:sticky; top:0; background:var(--surface); }
    .red-tabla td { padding:4px 6px; border-bottom:1px solid var(--border); vertical-align:top; }
    .red-tabla code { color:var(--accent); }
    .red-tabla a { color:var(--accent); }
  `;
  document.head.appendChild(css);

  const header = document.querySelector('header');
  const btn = document.createElement('button');
  btn.className = 'tbtn'; btn.textContent = '📡 Red'; btn.title = 'Estado de todos los equipos de la red';
  btn.onclick = estAbrirPanel;
  const pill = document.createElement('span'); pill.id = 'est-pill'; pill.onclick = estAbrirPanel;
  const sync = header.querySelector('.sync-indicator');
  header.insertBefore(btn, sync); header.insertBefore(pill, sync);
  const sep = document.createElement('div'); sep.className = 'sep'; header.insertBefore(sep, sync);

  const banner = document.createElement('div'); banner.id = 'est-banner'; banner.className = 'est-banner';
  header.after(banner);

  const modal = document.createElement('div');
  modal.className = 'modal-bg'; modal.id = 'red-modal';
  modal.innerHTML = `<div class="modal" style="width:min(820px,95vw);max-height:85vh;display:flex;flex-direction:column">
    <h2>📡 Estado de la red</h2>
    <div class="modal-row" style="margin-bottom:8px">
      <input type="text" id="red-buscar" placeholder="Buscar IP, MAC, nombre…" oninput="estPintarPanel()" style="flex:1">
      <select id="red-filtro" onchange="estPintarPanel()">
        <option value="todos">Todos</option><option value="up">Conectados</option>
        <option value="down">Sin respuesta</option><option value="sinmapa">No están en el mapa</option>
      </select>
    </div>
    <div id="red-lista" style="overflow:auto;flex:1"></div>
    <div class="modal-foot"><button class="mbtn cancel" onclick="estCerrarPanel()">Cerrar</button></div>
  </div>`;
  modal.addEventListener('click', e => { if (e.target === modal) estCerrarPanel(); });
  document.body.appendChild(modal);

  // Selector en el modal de equipo, arriba del campo IP
  const ipRow = document.getElementById('d-ip')?.closest('.modal-row');
  if (ipRow) {
    const fg = document.createElement('div'); fg.className = 'fgroup';
    fg.innerHTML = `<label>Elegir de la red</label><select id="d-est-pick" onchange="estElegir(this.value)"></select>`;
    ipRow.before(fg);
  }

  // Engancharse a las funciones del mapa sin modificarlas
  const _renderDevMarkers = renderDevMarkers;
  renderDevMarkers = function () { _renderDevMarkers.apply(this, arguments); estPintarMarcadores(); };
  const _renderAreas = renderAreas;
  renderAreas = function () { _renderAreas.apply(this, arguments); estPintarSectores(); };
  const _renderDetail = renderDetail;
  renderDetail = function (id) { _renderDetail.apply(this, arguments); if (id) estPintarDetalle(id); };
  const _openDevModal = openDevModal;
  openDevModal = function () { _openDevModal.apply(this, arguments); estLlenarSelector(); };
}

estIniciar();
