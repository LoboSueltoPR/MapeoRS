// ── ESTADO DE RED EN VIVO ─────────────────────────────────
// El pfSense (cron cada 2 min, /root/monitor_red.php) hace ping+ARP a cada equipo registrado
// en el DHCP y publica el resultado en Firestore: maps/estado. Acá se lee en vivo y se pinta:
//   - punto verde/rojo/gris en cada equipo del mapa (se cruza por IP, y si no por MAC)
//   - "SECTOR CAÍDO" cuando todos los equipos de un área que estaban andando se caen juntos
//   - aviso arriba si el monitor deja de mandar datos (= pfSense o internet de la Región caídos)
//   - estado de las dos conexiones a internet
//   - panel de estado de la red (clic en el indicador) con todos los equipos, y selector de IP al editar un equipo
// Fuera de horario de oficina los equipos apagados se ven en gris, no en rojo.

const EST_CFG = {
  horario: { dias: [1, 2, 3, 4, 5], desde: 8, hasta: 14 }, // lun a vie, 8 a 14 h (desde las 12 la gente se va yendo)
  monitorViejoMin: 6,       // sin datos hace más de esto → aviso
  sectorVentanaMin: 15,     // para "sector caído": los equipos estaban arriba hace menos de esto
  sectorMinEquipos: 2,
  sectorSimultaneoMin: 5,   // un corte tira todo el sector junto; si se apagaron de a uno (gente yéndose) no es caída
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
// Equipos sin conexion hace mas de N dias: candidatos a liberar su IP del DHCP
const EST_LIBERAR_DIAS = 30;
function estSinUso(h) { return h && !h.up && (!h.ultimo_arriba || Date.now() / 1000 - h.ultimo_arriba > EST_LIBERAR_DIAS * 86400); }
function estDesde() { const t = Number(EST?.resumen?.historial_desde); return t ? new Date(t * 1000).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }) : '27/11'; }
function estVisto(h) { return h.up ? 'ahora' : h.ultimo_arriba ? estHace(h.ultimo_arriba) : 'nunca desde el ' + estDesde(); }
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
    const s = r[a.id] || (r[a.id] = { total: 0, up: 0, recienCaidos: 0, caidas: [] });
    s.total++;
    if (h.up) s.up++;
    else if (h.ultimo_arriba && ahora - h.ultimo_arriba < EST_CFG.sectorVentanaMin * 60) { s.recienCaidos++; s.caidas.push(Number(h.caido_desde) || ahora); }
  }
  for (const s of Object.values(r)) {
    const juntos = s.caidas.length && Math.max(...s.caidas) - Math.min(...s.caidas) <= EST_CFG.sectorSimultaneoMin * 60;
    s.caido = !estMonitorViejo() && s.total >= EST_CFG.sectorMinEquipos && s.up === 0 && s.recienCaidos === s.total && juntos;
  }
  return r;
}

// ── Lectura de datos ───────────────────────────────────────
function estIniciar() {
  estInyectarUI();
  if (typeof fbDB !== 'undefined' && fbDB) {
    sesionLista.then(() => fbDB.collection('maps').doc('estado').onSnapshot(snap => {
      if (!snap.exists) { EST_ERR = 'El monitor todavía no publicó datos'; estRespaldoLocal(); return; }
      EST = snap.data(); EST_ERR = null; EST_FUENTE = 'Firebase'; estRefrescar();
    }, err => {
      EST_ERR = err.code === 'permission-denied' ? 'Esta cuenta no tiene permiso para ver el estado de la red' : (err.code || err.message);
      estRespaldoLocal();
    }));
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

const EST_CLASES = ['est-up', 'est-down', 'est-off', 'est-nodata'];
function estPintarMarcadores() {
  // El anillo del marcador es el estado (lo pinta el CSS según la clase)
  for (const el of devLayer.querySelectorAll('.dmarker')) {
    const d = S.devices.find(x => x.id === el.dataset.id); if (!d) continue;
    const { cls, h } = estDe(d);
    el.classList.remove(...EST_CLASES); el.classList.add('est-' + cls);
    el.querySelector('.ico').title = cls === 'up' ? 'En línea' : cls === 'down' ? 'Sin respuesta desde ' + estHora(h?.caido_desde)
      : cls === 'off' ? 'Apagado (fuera de horario)' : 'Sin datos: cargale la IP o la MAC';
  }
  // Mismo anillo en la lista de equipos
  for (const el of document.querySelectorAll('#dev-list .dev-item')) {
    const d = S.devices.find(x => x.id === el.dataset.id); const chip = el.querySelector('.dev-chip');
    if (!d || !chip) continue;
    chip.classList.remove(...EST_CLASES); chip.classList.add('est-' + estDe(d).cls);
  }
}

function estPintarSectores() {
  const NS = 'http://www.w3.org/2000/svg';
  areasSvg.querySelectorAll('.est-sector').forEach(n => n.remove());
  // Rayado de "corte" (como en un plano de arquitectura) para el sector caído
  if (!areasSvg.querySelector('#est-rayado')) {
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<pattern id="est-rayado" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="9" height="9" fill="#D6342C" fill-opacity=".07"/><line x1="0" y1="0" x2="0" y2="9" stroke="#D6342C" stroke-width="2.2" stroke-opacity=".55"/></pattern>';
    areasSvg.prepend(defs);
  }
  const sec = estSectores();
  for (const a of S.areas) {
    const s = sec[a.id]; if (!s) continue;
    const g = document.createElementNS(NS, 'g'); g.setAttribute('class', 'est-sector'); g.setAttribute('pointer-events', 'none');
    if (s.caido) {
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', a.x); r.setAttribute('y', a.y); r.setAttribute('width', a.w); r.setAttribute('height', a.h);
      r.setAttribute('rx', 5); r.setAttribute('class', 'est-sector-caido');
      g.appendChild(r);
    }
    // Etiqueta "3/5" abajo a la derecha del área
    const texto = s.caido ? 'Sector caído' : `${s.up}/${s.total}`;
    const ancho = texto.length * 6.4 + 14;
    const bx = a.x + a.w - ancho - 6, by = a.y + 6;
    const fondo = document.createElementNS(NS, 'rect');
    fondo.setAttribute('x', bx); fondo.setAttribute('y', by); fondo.setAttribute('width', ancho); fondo.setAttribute('height', 18); fondo.setAttribute('rx', 9);
    fondo.setAttribute('fill', s.caido ? '#D6342C' : '#fff'); fondo.setAttribute('stroke', s.caido ? '#D6342C' : '#D6DDE5');
    const txt = document.createElementNS(NS, 'text');
    txt.setAttribute('x', bx + ancho / 2); txt.setAttribute('y', by + 12.5); txt.setAttribute('text-anchor', 'middle');
    txt.setAttribute('font-size', '10.5'); txt.setAttribute('font-weight', '600');
    txt.setAttribute('font-family', "'IBM Plex Sans', system-ui, sans-serif");
    txt.setAttribute('fill', s.caido ? '#fff' : (s.up === s.total ? '#12965F' : '#637080'));
    txt.textContent = texto;
    g.appendChild(fondo); g.appendChild(txt);
    areasSvg.appendChild(g);
  }
}

function estPintarBarra() {
  const barra = document.getElementById('est-banner');
  const pill = document.getElementById('est-pill');
  if (!barra || !pill) return;
  let aviso = '', icono = 'info', grave = false;
  if (!EST) aviso = 'Estado de red: ' + (EST_ERR || 'esperando datos del monitor');
  else if (estMonitorViejo()) { icono = 'unplug'; grave = true; aviso = `El monitor no manda datos desde ${estHora(EST.ts)}. Puede estar caído internet de la Región o el pfSense.`; }
  else {
    const caidos = Object.entries(estSectores()).filter(([, s]) => s.caido).map(([id]) => S.areas.find(a => a.id === id)?.name).filter(Boolean);
    const gwMal = (EST.gateways || []).filter(g => g.estado && g.estado !== 'online');
    if (caidos.length) { icono = 'triangle-alert'; grave = true; aviso = 'Sector caído: ' + caidos.join(', '); }
    if (gwMal.length) { icono = 'globe'; grave = true; aviso = (aviso ? aviso + ' · ' : '') + 'Internet con problemas: ' + gwMal.map(g => `${g.nombre} (${g.estado})`).join(', '); }
  }
  barra.innerHTML = aviso ? ico(icono) + '<span>' + esc(aviso) + '</span>' : '';
  barra.style.display = aviso ? 'flex' : 'none';
  barra.className = 'est-banner' + (grave ? ' grave' : '');

  const num = v => Number.isFinite(Number(v)) ? String(Number(v)) : '?';
  if (EST) {
    const r = EST.resumen || {};
    const viejo = estMonitorViejo();
    const gws = (EST.gateways || []).map(g => `<span class="gw ${g.estado === 'online' ? 'ok' : 'mal'}" title="${esc(g.nombre)}: ${esc(String(g.estado))} · pérdida ${esc(String(g.perdida))} · ${esc(String(g.rtt))}">${ico('globe')}${esc(g.nombre === 'GPROV' ? 'Provincia' : g.nombre === 'WAN_DHCP' ? 'ISP' : g.nombre)}</span>`).join('');
    pill.className = viejo ? 'mal' : '';
    pill.innerHTML = `<span class="vivo ${viejo ? 'mal' : ''}"></span><b>${num(r.arriba)}</b><small>/${num(r.registrados)} en línea</small>${gws}`;
    pill.title = 'Actualizado ' + estHace(Number(EST.ts)) + ' · clic para ver todos los equipos';
  } else { pill.className = 'mal'; pill.innerHTML = '<span class="vivo mal"></span><small>Sin datos de la red</small>'; }
}

function estPintarDetalle(id) {
  const wrap = document.getElementById('detail-wrap');
  const d = S.devices.find(x => x.id === id); if (!wrap || !d) return;
  wrap.querySelector('.est-detalle')?.remove();
  const { cls, h } = estDe(d);
  wrap.querySelector('.d-header .big-ico')?.classList.remove(...EST_CLASES);
  wrap.querySelector('.d-header .big-ico')?.classList.add('est-' + cls);
  const txt = { up: 'En línea', down: 'Sin respuesta', off: 'Apagado (fuera de horario)', nodata: 'Sin datos' }[cls];
  const extra = [];
  if (h) {
    if (cls === 'down' || cls === 'off') extra.push(h.ultimo_arriba ? `Visto por última vez ${estHace(h.ultimo_arriba)} (${estHora(h.ultimo_arriba)})` : `Sin conexión desde el ${estDesde()} (inicio del registro)`);
    if (estSinUso(h)) extra.push(`Más de ${EST_LIBERAR_DIAS} días sin conectarse: su IP se puede liberar`);
    if (h.mac_distinta) extra.push(`En la red aparece con otra MAC: ${esc(h.mac_distinta)}`);
    if (!d.ip) extra.push(`IP según el DHCP: ${esc(h.ip)}`);
  } else extra.push('Para ver su estado, editalo y elegí su IP en «Elegir de la red».');
  const div = document.createElement('div');
  div.className = 'd-field est-detalle';
  div.innerHTML = `<label>Estado de red</label><div class="val"><span class="estado-tag ${cls}">${txt}</span>${extra.map(x => `<span class="estado-sub">${x}</span>`).join('')}</div>`;
  const header = wrap.querySelector('.d-header');
  header ? header.after(div) : wrap.prepend(div);
  if (h?.ip) estPintarHistorial(div, h.ip, id);
}

// ── Historial de conexión (últimos 14 días, lo sube el pfSense cada 10 min) ──
let EST_HIST = null, EST_HIST_TS = 0;
async function estCargarHistorial() {
  if (EST_HIST && Date.now() - EST_HIST_TS < 5 * 60 * 1000) return EST_HIST;
  if (typeof fbDB === 'undefined' || !fbDB) return null;
  const snap = await fbDB.collection('maps').doc('historial').get();
  EST_HIST = snap.exists ? snap.data() : null; EST_HIST_TS = Date.now();
  return EST_HIST;
}
function estHHMM(m) { return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); }
async function estPintarHistorial(contenedor, ip, id) {
  let H; try { H = await estCargarHistorial(); } catch (e) { return; }
  if (!H || !Array.isArray(H.dias) || S.sel !== id || !contenedor.isConnected) return;
  contenedor.parentNode.querySelector('.est-hist')?.remove();
  const fila = (H.ips || {})[ip] || [];
  const ini = EST_CFG.horario.desde * 60, fin = EST_CFG.horario.hasta * 60;
  const pct = m => (m / 1440 * 100).toFixed(2) + '%';
  const todas = Object.values(H.ips || {});
  let inicio = H.dias.findIndex((_, i) => todas.some(f => f && f[i]));   // primer día con registro
  if (inicio < 0) inicio = H.dias.length - 1;
  let filas = '', minutosHabiles = 0, diasHabiles = 0;
  const ult = H.dias.length - 1;
  for (let i = ult; i >= inicio; i--) {
    const f = new Date(H.dias[i] + 'T12:00:00');
    const habil = EST_CFG.horario.dias.includes(f.getDay()), sinReg = i < inicio;
    const tramos = String(fila[i] || '').split(',').filter(Boolean).map(t => t.split('-').map(Number)).filter(t => t.length === 2 && t.every(Number.isFinite));
    if (habil && !sinReg && i < ult) { diasHabiles++; for (const [a, b] of tramos) minutosHabiles += Math.max(0, Math.min(b + 2, fin) - Math.max(a, ini)); }
    const etiqueta = f.toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric' }).replace('.', '');
    filas += `<div class="eh-fila${habil ? '' : ' finde'}${sinReg ? ' sinreg' : ''}"${sinReg ? ' title="Todavía no había registro"' : ''}><span class="eh-dia">${esc(etiqueta)}</span><div class="eh-barra">` +
      `<i class="eh-ofi" style="left:${pct(ini)};width:${pct(fin - ini)}"></i>` +
      tramos.map(([a, b]) => `<i class="eh-on" style="left:${pct(a)};width:max(2px,${pct(b - a + 2)})" title="${estHHMM(a)} a ${estHHMM(Math.min(b + 2, 1439))}"></i>`).join('') +
      `</div></div>`;
  }
  const prom = diasHabiles ? Math.round(minutosHabiles / diasHabiles / 6) / 10 : 0;
  const box = document.createElement('div');
  box.className = 'd-field est-hist';
  box.innerHTML = `<label>${ult - inicio < 1 ? 'Conexión de hoy' : `Conexión, últimos ${ult - inicio + 1} días`}</label>
    <div class="eh">${filas}<div class="eh-eje"><span></span><div><b style="left:0">0</b><b style="left:${pct(ini)}">${EST_CFG.horario.desde}</b><b style="left:${pct(fin)}">${EST_CFG.horario.hasta}</b><b style="left:${pct(1200)}">20</b></div></div></div>
    <span class="estado-sub">${!diasHabiles ? 'El promedio aparece cuando haya un día hábil completo.' : fila.some(Boolean) ? `En horario de oficina estuvo conectada ${String(prom).replace('.', ',')} h por día hábil, en promedio.` : 'Sin conexiones registradas en estos días.'} El registro arrancó el ${esc(new Date(H.dias[inicio] + 'T12:00:00').toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' }))}.</span>`;
  contenedor.after(box);
}

// ── Panel de estado: todos los equipos que controla el monitor ─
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
    .filter(x => filtro === 'todos' || (filtro === 'up' ? x.up : filtro === 'down' ? !x.up : filtro === 'liberar' ? estSinUso(x) : !x.dev))
    .filter(x => !q || [x.ip, x.mac, x.nombre, x.dev?.name].join(' ').toLowerCase().includes(q))
    .sort(filtro === 'liberar' ? ((a, b) => (a.ultimo_arriba || 0) - (b.ultimo_arriba || 0) || a.ip.localeCompare(b.ip, undefined, { numeric: true }))
      : ((a, b) => (b.up - a.up) || a.ip.localeCompare(b.ip, undefined, { numeric: true })));
  const nLib = Object.values(EST.hosts || {}).filter(estSinUso).length;
  let html = filtro === 'liberar' ? '' : `<button type="button" class="red-liberar" onclick="document.getElementById('red-filtro').value='liberar';estPintarPanel()">${ico('archive-x')}<b>${nLib}</b> IPs sin uso hace más de ${EST_LIBERAR_DIAS} días · ver para liberar</button>`;
  if (filtro === 'liberar') html += `<p class="red-nota" style="margin:0 0 10px">${ico('info')}<span>Registradas en el DHCP pero sin conectarse hace más de ${EST_LIBERAR_DIAS} días (el registro arranca el ${estDesde()}). Las más viejas primero. Se liberan a pedido desde SoporteRS1.</span></p>`;
  html += `<div class="red-meta">${filas.length} equipos · actualizado ${esc(estHace(Number(EST.ts)))} · fuente: ${esc(EST_FUENTE)}</div>`;
  html += '<table class="red-tabla"><thead><tr><th>Estado</th><th>IP / MAC</th><th>Nombre en el DHCP</th><th>En el mapa</th><th>Visto</th></tr></thead><tbody>';
  for (const x of filas) {
    const c = x.up ? 'up' : (estEnHorario() ? 'down' : 'off');
    html += `<tr><td><span class="estado-tag ${c}">${x.up ? 'En línea' : c === 'down' ? 'Sin respuesta' : 'Apagado'}</span></td>
      <td><code>${esc(x.ip)}</code><small>${esc(x.mac || '')}</small></td>
      <td>${esc(x.nombre || '—')}</td>
      <td>${x.dev ? `<a href="#" onclick="estIrA('${esc(x.dev.id)}');return false">${ico('map-pin')}${esc(x.dev.name)}</a>` : '<span class="nada">—</span>'}</td>
      <td class="visto">${esc(estVisto(x))}</td></tr>`;
  }
  html += '</tbody></table>';
  const nr = Object.entries(EST.no_registrados || {});
  if (nr.length) html += `<p class="red-nota">${ico('info')}<span>Conectados pero sin registrar en el DHCP (IP fija puesta a mano): ${nr.map(([ip, mac]) => `<code>${esc(ip)}</code> ${esc(mac)}`).join(' · ')}</span></p>`;
  cuerpo.innerHTML = html;
}
function estIrA(id) { estCerrarPanel(); const d = S.devices.find(x => x.id === id); if (d) { select(id); panTo(d); } }

// ── Selector "Elegir de la red" en el modal de equipo ───────
function estLlenarSelector() {
  const sel = document.getElementById('d-est-pick'); if (!sel) return;
  const usados = new Set(S.devices.filter(d => d.id !== S.editId).map(d => estHostDe(d)?.ip).filter(Boolean));
  const hosts = Object.entries(EST?.hosts || {}).map(([ip, h]) => ({ ip, ...h }))
    .sort((a, b) => (b.up - a.up) || a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  const grupo = (titulo, lista) => lista.length ? `<optgroup label="${titulo}">` + lista.map(h =>
    `<option value="${esc(h.ip)}">${esc(h.ip)} · ${esc(h.nombre || 'sin nombre')}${usados.has(h.ip) ? ' (ya en el mapa)' : ''}</option>`).join('') + '</optgroup>' : '';
  sel.innerHTML = '<option value="">Elegí un equipo de la red…</option>' +
    grupo('Conectados ahora', hosts.filter(h => h.up)) + grupo('Sin respuesta', hosts.filter(h => !h.up));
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
    .est-sector-caido { fill:url(#est-rayado); stroke:#D6342C; stroke-width:2.5; animation:est-respira 2.4s ease-in-out infinite; }
    @keyframes est-respira { 50% { stroke-opacity:.35; } }
    .est-banner { display:none; align-items:center; gap:8px; padding:7px 16px; font-size:.82rem; background:var(--papel2);
      border-bottom:1px solid var(--linea); color:var(--grafito); animation:fade .3s var(--ease); }
    .est-banner.grave { background:#FCEAE9; color:#9B1C15; border-color:#F3C4C1; font-weight:500; }
    #est-pill { display:flex; align-items:center; gap:6px; height:34px; padding:0 12px 0 10px; border-radius:20px; cursor:pointer;
      background:#fff; border:1px solid var(--linea); white-space:nowrap; transition:border-color .15s, box-shadow .15s; font-size:.8rem; }
    #est-pill:hover { border-color:var(--grafito); box-shadow:var(--sombra); }
    #est-pill.mal { border-color:#F3C4C1; background:#FCEAE9; }
    #est-pill b { font-family:var(--display); font-size:1.02rem; font-weight:700; font-variant-numeric:tabular-nums; }
    #est-pill small { color:var(--grafito); font-size:.76rem; margin-right:4px; }
    #est-pill .vivo { width:8px; height:8px; border-radius:50%; background:var(--ok); position:relative; }
    #est-pill .vivo::after { content:''; position:absolute; inset:0; border-radius:50%; background:var(--ok); animation:onda 2s var(--ease) infinite; }
    #est-pill .vivo.mal, #est-pill .vivo.mal::after { background:var(--mal); }
    #est-pill .gw { display:flex; align-items:center; gap:3px; font-size:.72rem; padding:2px 7px; border-radius:20px; margin-left:2px; }
    #est-pill .gw .i { width:12px; height:12px; }
    #est-pill .gw.ok { color:var(--ok); background:#E5F4EC; } #est-pill .gw.mal { color:#fff; background:var(--mal); }
    .red-busqueda { display:flex; gap:8px; margin-bottom:10px; }
    .red-busqueda input, .red-busqueda select { padding:8px 10px; border:1px solid var(--linea); border-radius:var(--r); font-size:.84rem; background:#fff; color:var(--tinta); }
    .red-busqueda input { flex:1; }
    .red-busqueda input:focus, .red-busqueda select:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 3px var(--accent-s); }
    .red-meta { color:var(--grafito); font-size:.74rem; margin-bottom:8px; }
    .red-tabla { width:100%; border-collapse:collapse; font-size:.8rem; }
    .red-tabla th { text-align:left; color:var(--grafito); font-weight:600; font-size:.7rem; text-transform:uppercase; letter-spacing:.05em;
      padding:6px 8px; border-bottom:1px solid var(--linea); position:sticky; top:0; background:var(--papel); }
    .red-tabla td { padding:7px 8px; border-bottom:1px solid var(--papel2); vertical-align:middle; }
    .red-tabla tbody tr { transition:background .12s; } .red-tabla tbody tr:hover { background:var(--papel2); }
    .red-tabla code { font-family:var(--mono); color:var(--tinta); display:block; }
    .red-tabla small { font-family:var(--mono); color:var(--grafito); font-size:.7rem; }
    .red-tabla .estado-tag { font-size:.76rem; }
    .red-tabla a { color:var(--accent); text-decoration:none; display:inline-flex; align-items:center; gap:4px; }
    .red-tabla a:hover { text-decoration:underline; } .red-tabla a .i { width:13px; height:13px; }
    .red-tabla .nada { color:var(--off); } .red-tabla .visto { color:var(--grafito); white-space:nowrap; }
    .red-nota { display:flex; gap:8px; margin-top:12px; font-size:.78rem; color:var(--grafito); }
    .red-liberar { display:flex; align-items:center; gap:7px; width:100%; margin-bottom:10px; padding:9px 12px; border:1px dashed var(--linea);
      border-radius:var(--r); background:var(--papel2); color:var(--grafito); font-size:.8rem; cursor:pointer; text-align:left; transition:border-color .15s, color .15s; }
    .red-liberar:hover { border-color:var(--grafito); color:var(--tinta); } .red-liberar b { font-family:var(--display); color:var(--tinta); font-size:.95rem; }
    .red-liberar .i { width:15px; height:15px; }
    .eh { display:flex; flex-direction:column; gap:3px; margin-top:2px; }
    .eh-fila { display:grid; grid-template-columns:44px 1fr; align-items:center; gap:6px; }
    .eh-dia { font-size:.68rem; color:var(--grafito); font-variant-numeric:tabular-nums; text-transform:capitalize; }
    .eh-fila.finde .eh-dia { color:var(--off); }
    .eh-fila.sinreg { opacity:.35; } .eh-fila.sinreg .eh-barra { background:repeating-linear-gradient(-45deg, var(--papel2) 0 3px, transparent 3px 6px); }
    .eh-barra { position:relative; height:9px; background:var(--papel2); border-radius:3px; overflow:hidden; }
    .eh-barra i { position:absolute; top:0; bottom:0; }
    .eh-ofi { background:var(--linea); opacity:.55; }
    .eh-on { background:var(--ok); border-radius:2px; }
    .eh-eje { display:grid; grid-template-columns:44px 1fr; gap:6px; }
    .eh-eje div { position:relative; height:12px; }
    .eh-eje b { position:absolute; transform:translateX(-50%); font-size:.62rem; font-weight:400; color:var(--off); font-family:var(--mono); }
    .eh-eje b:first-child { transform:none; }
    .red-nota code { font-family:var(--mono); color:var(--tinta); }
  `;
  document.head.appendChild(css);

  const header = document.querySelector('header');
  const pill = document.createElement('button'); pill.id = 'est-pill'; pill.type = 'button'; pill.onclick = estAbrirPanel;
  pill.setAttribute('aria-label', 'Estado de la red');
  const grupo = header.querySelector('.grupo');
  header.insertBefore(pill, grupo);

  const banner = document.createElement('div'); banner.id = 'est-banner'; banner.className = 'est-banner';
  banner.setAttribute('role', 'status');
  header.after(banner);

  const modal = document.createElement('div');
  modal.className = 'modal-bg'; modal.id = 'red-modal';
  modal.innerHTML = `<div class="modal" style="width:min(860px,95vw);max-height:86vh;display:flex;flex-direction:column">
    <h2>${ico('radar')}Estado de la red</h2>
    <div class="red-busqueda">
      <input type="text" id="red-buscar" placeholder="Buscar por IP, MAC o nombre" oninput="estPintarPanel()">
      <select id="red-filtro" onchange="estPintarPanel()">
        <option value="todos">Todos</option><option value="up">En línea</option>
        <option value="down">Sin respuesta</option><option value="sinmapa">Sin ubicar en el mapa</option><option value="liberar">Para liberar (+30 días)</option>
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
  const _renderDevList = renderDevList;
  renderDevList = function () { _renderDevList.apply(this, arguments); estPintarMarcadores(); };
  const _renderAreas = renderAreas;
  renderAreas = function () { _renderAreas.apply(this, arguments); estPintarSectores(); };
  const _renderDetail = renderDetail;
  renderDetail = function (id) { _renderDetail.apply(this, arguments); if (id) estPintarDetalle(id); };
  const _openDevModal = openDevModal;
  openDevModal = function () { _openDevModal.apply(this, arguments); estLlenarSelector(); };
}

estIniciar();
