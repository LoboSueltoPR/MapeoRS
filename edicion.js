// ── INGRESO Y EDICIÓN CON CONTRASEÑA ───────────────────────
// El mapa y el estado de la red se ven solo con sesión iniciada (Firebase Authentication):
//   - EDITOR_EMAIL ve y edita
//   - las cuentas con documento en lectores/{uid} (se crean desde la consola) solo miran
// Las reglas de Firestore controlan las dos cosas, así que esto no se puede saltear desde el navegador.
//
// También permite incorporar al mapa los equipos que se registraron desde cada PC con
// http://192.168.1.17/alta.php (el pfSense los publica en maps/altas). Nada de eso entra solo:
// se revisa y se acepta en «Relevados», y nunca cambia un equipo que ya tiene IP o MAC.

const EDITOR_EMAIL = 'sistemas@regionsanitaria1.ar';
let ALTAS = [];

function edPuedeEditar() { return !document.body.classList.contains('solo-lectura'); }

function edIniciar() {
  document.body.classList.add('solo-lectura');
  window.soloLectura = true;
  edInyectarUI();

  // Bloquear las acciones de edición mientras esté en modo lectura
  const guard = fn => function () { if (!edPuedeEditar()) return; return fn.apply(this, arguments); };
  openDevModal = guard(openDevModal);
  openAreaModal = guard(openAreaModal);
  deleteDevice = guard(deleteDevice);
  deleteCable = guard(deleteCable);
  startCable = guard(startCable);
  const _setMode = setMode;
  setMode = function (m) { if (m !== 'sel' && !edPuedeEditar()) return; return _setMode.apply(this, arguments); };
  const _save = saveToFirebase;
  saveToFirebase = function () { if (!edPuedeEditar()) { edAbrirLogin(); return Promise.resolve(false); } return _save.apply(this, arguments); };

  document.addEventListener('mapa-cargado', edPintarPendientes);   // el mapa se (re)cargó desde Firebase

  if (typeof firebase === 'undefined' || !fbDB) {
    edIngresoVer('No se pudo conectar con Firebase. Revisá la conexión y recargá la página.');
    return;
  }
  firebase.auth().onAuthStateChanged(u => {
    if (!u) {
      if (_edAdentro) edLimpiar(); else edIngresoVer('');
      return;
    }
    // Entró con otra cuenta y la anterior no había podido leer el mapa: arrancar de nuevo
    if (_edAdentro && !mapaCargado) { location.reload(); return; }
    _edAdentro = true;
    document.getElementById('ingreso').classList.add('oculto');
    abrirSesion();
    edAplicar(u.email === EDITOR_EMAIL);
  });

  sesionLista.then(() => fbDB.collection('maps').doc('altas').onSnapshot(snap => {
    ALTAS = snap.exists ? (snap.data().altas || []) : [];
    edPintarPendientes();
  }, () => { ALTAS = []; edPintarPendientes(); }));
}

// ── Ingreso ────────────────────────────────────────────────
let _edAdentro = false;
function edIngresoVer(error) {
  const g = document.getElementById('ingreso');
  g.classList.remove('oculto', 'esperando');
  document.getElementById('in-error').textContent = error;
  if (!error) document.getElementById('in-email').focus();
}
async function edIngresar(ev) {
  ev.preventDefault();
  const btn = document.getElementById('in-entrar'), err = document.getElementById('in-error');
  btn.disabled = true; err.textContent = '';
  try {
    await firebase.auth().signInWithEmailAndPassword(document.getElementById('in-email').value.trim(), document.getElementById('in-pass').value);
  } catch (e) { err.textContent = edErrorLogin(e, 'Email o contraseña incorrectos.'); }
  finally { btn.disabled = false; }
}
// Al salir no queda nada del mapa en este navegador
function edLimpiar() {
  S.devices = []; S.cables = []; S.areas = []; S.altasHechas = [];
  saveStorage();
  location.reload();
}
function edSalir() {
  if (edPuedeEditar() && !confirm('¿Salir? Lo que no hayas guardado se pierde.')) return;
  firebase.auth().signOut();
}

function edAplicar(editor) {
  document.body.classList.toggle('solo-lectura', !editor);
  window.soloLectura = !editor;
  const b = document.getElementById('btn-lock');
  b.innerHTML = editor ? ico('log-out') + '<span class="lbl-t">Salir</span>' : ico('lock') + '<span class="lbl-t">Editar</span>';
  b.title = editor ? 'Cerrar la sesión' : 'Desbloquear la edición del mapa';
  b.classList.toggle('active', editor);
  if (!editor) { setMode('sel'); closeDevModal(); closeAreaModal(); closeCabModal(); }
  edPintarPendientes();
}

// ── Login ──────────────────────────────────────────────────
function edAbrirLogin() {
  document.getElementById('ed-error').textContent = '';
  document.getElementById('ed-pass').value = '';
  document.getElementById('ed-modal').classList.add('open');
  setTimeout(() => document.getElementById('ed-pass').focus(), 60);
}
function edCerrarLogin() { document.getElementById('ed-modal').classList.remove('open'); }
function edErrorLogin(e, incorrecta) {
  return ['auth/wrong-password', 'auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/user-not-found', 'auth/invalid-email'].includes(e.code) ? incorrecta
    : e.code === 'auth/too-many-requests' ? 'Demasiados intentos. Esperá unos minutos y probá de nuevo.'
    : e.code === 'auth/network-request-failed' ? 'No hay conexión. Probá de nuevo.'
    : e.code === 'auth/operation-not-allowed' ? 'Falta activar el ingreso con contraseña en Firebase.'
    : 'No se pudo ingresar: ' + (e.code || e.message);
}
async function edEntrar(ev) {
  ev.preventDefault();
  const btn = document.getElementById('ed-entrar'), err = document.getElementById('ed-error');
  btn.disabled = true; err.textContent = '';
  try {
    await firebase.auth().signInWithEmailAndPassword(EDITOR_EMAIL, document.getElementById('ed-pass').value);
    edCerrarLogin();
  } catch (e) {
    err.textContent = edErrorLogin(e, 'Contraseña incorrecta.');
  } finally { btn.disabled = false; }
}
function edBoton() {
  if (edPuedeEditar()) edSalir(); else edAbrirLogin();
}

// ── Equipos relevados desde cada PC ────────────────────────
function edValida(a) {
  // Solo registros con forma de venir del pfSense: MAC válida e IP de la LAN de la Región (192.168.0.0/23)
  return a && typeof a.mac === 'string' && /^([0-9a-f]{1,2}:){5}[0-9a-f]{1,2}$/i.test(a.mac)
    && typeof a.ip === 'string' && /^192\.168\.[01]\.\d{1,3}$/.test(a.ip)
    && (!a.dispositivo || /^D\d+$/.test(a.dispositivo));
}
function edPendientes() {
  if (!mapaCargado) return [];   // sin el mapa no se sabe qué ya está incorporado
  const hechas = new Set((S.altasHechas || []).map(m => m.toLowerCase()));
  return ALTAS.filter(a => edValida(a) && !hechas.has(a.mac.toLowerCase()));
}
function edPintarPendientes() {
  const b = document.getElementById('btn-altas'); if (!b) return;
  const n = edPendientes().length;
  b.style.display = n && edPuedeEditar() ? '' : 'none';
  b.querySelector('.n-altas').textContent = n;
  if (document.getElementById('altas-modal')?.classList.contains('open')) edPintarAltas();
}
function edEquipoDe(a) {
  return (a.dispositivo && S.devices.find(x => x.id === a.dispositivo))
      || S.devices.find(x => x.relevadoMac === a.mac.toLowerCase());
}
function edDestino(a) {
  const d = edEquipoDe(a);
  return d ? `<b>${esc(d.name)}</b>` : `<b>Equipo nuevo</b> en ${esc(a.area || 'sin área')}`;
}
// Un alta no puede cambiarle la IP ni la MAC a un equipo que ya las tiene. Devuelve el motivo, o '' si se puede incorporar.
function edConflicto(a) {
  const mac = estNorm(a.mac), d = edEquipoDe(a);
  const ipDe = x => (x.ip || '').trim();
  if (d && d.mac && estNorm(d.mac) !== mac) return 'Ese equipo ya tiene otra MAC en el mapa';
  if (d && ipDe(d) && ipDe(d) !== a.ip) return 'Ese equipo ya tiene otra IP en el mapa';
  const otro = S.devices.find(x => x !== d && (ipDe(x) === a.ip || estNorm(x.mac) === mac));
  return otro ? `«${otro.name}» ya tiene esa ${ipDe(otro) === a.ip ? 'IP' : 'MAC'} en el mapa` : '';
}
function edPintarAltas() {
  const lista = edPendientes();
  const cuerpo = document.getElementById('altas-lista');
  if (!lista.length) { cuerpo.innerHTML = '<p class="red-meta">No hay equipos relevados pendientes.</p>'; return; }
  cuerpo.innerHTML = '<table class="red-tabla"><thead><tr><th>Se carga en</th><th>Datos de la PC</th><th>Responsable</th><th></th></tr></thead><tbody>' +
    lista.map(a => { const choque = edConflicto(a); return `<tr><td>${edDestino(a)}${a.nombre ? `<small style="display:block;font-family:inherit">como «${esc(a.nombre)}»</small>` : ''}
        ${choque ? `<small class="ed-choque">${esc(choque)}. Si el cambio es correcto, hacelo a mano en el equipo.</small>` : ''}</td>
      <td><code>${esc(a.ip)}</code><small>${esc(a.mac)}</small></td>
      <td>${esc(a.responsable || '—')}</td>
      <td class="ed-acciones">${choque ? '' : `<button class="mbtn save" data-mac="${esc(a.mac)}" onclick="edIncorporar([this.dataset.mac])">Incorporar</button>`}
        <button class="mbtn cancel" data-mac="${esc(a.mac)}" onclick="edDescartar(this.dataset.mac)">Descartar</button></td></tr>`; }).join('') +
    '</tbody></table>';
}
function edAbrirAltas() { document.getElementById('altas-modal').classList.add('open'); edPintarAltas(); }
function edCerrarAltas() { document.getElementById('altas-modal').classList.remove('open'); }

function edLugarLibre(area, k) {
  // Ubica equipos nuevos en una grilla dentro del área, sin encimarse
  const paso = 46, cols = Math.max(1, Math.floor((area.w - 30) / paso));
  return { x: area.x + 30 + (k % cols) * paso, y: area.y + 48 + Math.floor(k / cols) * paso };
}
// Vuelca un registro de alta sobre el equipo del mapa (o crea uno nuevo en su área).
// En un equipo que ya estaba solo completa lo que falta: lo cargado a mano no se pisa.
function edVolcar(a, nuevosPorArea) {
  const mac = a.mac.toLowerCase();
  let d = edEquipoDe(a);
  if (!d) {
    const area = S.areas.find(x => x.name === a.area) || S.areas[0];
    const ya = S.devices.filter(x => x.relevadoMac && x.relevadoArea === area.id).length;
    const k = ya + (nuevosPorArea[area.id] = (nuevosPorArea[area.id] ?? -1) + 1);
    const pos = edLugarLibre(area, k);
    d = { id: 'D' + (S.seq++), type: TYPES[a.tipo] ? a.tipo : 'pc', name: '', owner: '', host: '', ip: '', mask: '', mac: '', os: '', model: '', port: '', notes: '',
          x: pos.x, y: pos.y, relevadoMac: mac, relevadoArea: area.id };
    S.devices.push(d);
  }
  d.ip = a.ip; d.mac = a.mac;
  if (!d.name) d.name = a.nombre || a.nombre_dhcp || 'Equipo nuevo';
  if (!d.owner && a.responsable) d.owner = a.responsable;
  if (!d.host && a.nombre_dhcp) d.host = a.nombre_dhcp;
  if (!d.os && a.so) d.os = a.so;
  if (a.notas && !(d.notes || '').includes(a.notas)) d.notes = d.notes ? d.notes + '\n' + a.notas : a.notas;
}

async function edIncorporar(macs) {
  if (!edPuedeEditar()) { edAbrirLogin(); return; }
  const lista = edPendientes().filter(a => !macs || macs.includes(a.mac));
  const nuevos = {};
  let hechas = 0;
  for (const a of lista) {
    if (edConflicto(a)) continue;   // se mira uno por uno: el anterior de la tanda pudo ocupar esa IP
    edVolcar(a, nuevos);
    S.altasHechas = [...(S.altasHechas || []), a.mac.toLowerCase()];
    hechas++;
  }
  if (!hechas) { edPintarPendientes(); return; }
  render(); saveStorage();
  const ok = await saveToFirebase();
  if (!ok) alert('Los equipos relevados se ven en el mapa pero no se pudieron guardar. Probá con Guardar.');
  edPintarPendientes();
}
// Saca un registro de la lista sin tocar el mapa
async function edDescartar(mac) {
  if (!edPuedeEditar() || !confirm('¿Descartar este registro? No se carga en el mapa.')) return;
  S.altasHechas = [...(S.altasHechas || []), mac.toLowerCase()];
  if (!await saveToFirebase()) alert('No se pudo guardar. Probá con Guardar.');
  edPintarPendientes();
}

// ── UI ─────────────────────────────────────────────────────
function edInyectarUI() {
  const css = document.createElement('style');
  css.textContent = `
    .solo-lectura #btn-add-dev, .solo-lectura #btn-add-cab, .solo-lectura #btn-add-area,
    .solo-lectura label[for="file-import-json"], .solo-lectura #btn-save, .solo-lectura .grupo-edicion,
    .solo-lectura .d-actions, .solo-lectura .conn-del, .solo-lectura #ctx-menu,
    .solo-lectura .fila-chica .i, .solo-lectura #d-est-pick { display:none !important; }
    .solo-lectura .dmarker { cursor:pointer; }
    #btn-altas .n-altas { background:#fff; color:var(--accent); border-radius:20px; padding:0 7px; font-size:.72rem; font-weight:700; }
    #btn-altas { background:var(--accent); color:#fff; }
    #btn-altas:hover { background:#244BA6; border-color:#244BA6; }
    #ingreso { position:fixed; inset:0; z-index:5000; display:flex; align-items:center; justify-content:center; padding:16px; background:var(--mesa); }
    #ingreso.oculto { display:none; } #ingreso.esperando .modal { visibility:hidden; }
    .ed-choque { display:block; color:var(--mal); font-family:inherit !important; line-height:1.4; margin-top:3px; }
    .ed-acciones { display:flex; flex-wrap:wrap; gap:6px; }
    .ed-ayuda { color:var(--grafito); font-size:.82rem; margin:-8px 0 14px; line-height:1.45; }
    #ed-error, #in-error { color:var(--mal); font-size:.82rem; min-height:1.2em; margin-top:6px; }
    .ed-registrar { padding:14px 16px 4px; }
    .ed-reg-btn { display:flex; align-items:center; justify-content:center; gap:7px; padding:9px 12px; border-radius:var(--r);
      background:var(--accent); color:#fff; text-decoration:none; font-size:.84rem; font-weight:600; transition:background .15s, transform .1s; }
    .ed-reg-btn:hover { background:#244BA6; } .ed-reg-btn:active { transform:translateY(1px); }
    .ed-registrar small { display:block; color:var(--grafito); font-size:.74rem; line-height:1.4; margin-top:7px; }
  `;
  document.head.appendChild(css);

  // Los botones de edición quedan juntos en un grupo que se oculta en modo lectura
  const header = document.querySelector('header');
  const lock = document.createElement('button');
  lock.className = 'tbtn'; lock.id = 'btn-lock'; lock.onclick = edBoton;
  const altas = document.createElement('button');
  altas.className = 'tbtn'; altas.id = 'btn-altas'; altas.style.display = 'none'; altas.onclick = edAbrirAltas;
  altas.title = 'Equipos registrados desde cada PC, para cargar en el mapa';
  altas.innerHTML = ico('inbox') + '<span class="lbl-t">Relevados</span><span class="n-altas">0</span>';
  // Acceso a la página de alta del pfSense (solo funciona desde una PC de la Región)
  const registrar = document.createElement('a');
  registrar.className = 'tbtn'; registrar.id = 'btn-registrar';
  registrar.href = 'http://192.168.1.17/alta.php'; registrar.target = '_blank'; registrar.rel = 'noopener';
  registrar.title = 'Abre la página para registrar en el mapa la PC desde la que estás (solo funciona dentro de la red de la Región)';
  registrar.innerHTML = ico('monitor-check') + '<span class="lbl-t">Registrar esta PC</span>';
  registrar.style.textDecoration = 'none';
  // En el detalle de cada equipo: "Registrar esta PC acá" → registra la máquina desde la que se aprieta en ESE equipo
  const _renderDetail = renderDetail;
  renderDetail = function (id) {
    _renderDetail.apply(this, arguments);
    const d = id && S.devices.find(x => x.id === id);
    const wrap = document.getElementById('detail-wrap');
    if (!d || !wrap || wrap.querySelector('.ed-registrar')) return;
    const bloque = document.createElement('div');
    bloque.className = 'ed-registrar';
    bloque.innerHTML = `<a class="ed-reg-btn" href="http://192.168.1.17/alta.php?d=${encodeURIComponent(d.id)}&auto=1" target="_blank" rel="noopener">${ico('monitor-check')}Registrar esta PC acá</a>
      <small>Apretalo desde la PC que corresponde a «${esc(d.name)}»: se mandan su IP y su MAC, y Sistemas las incorpora desde «Relevados». Solo funciona dentro de la red de la Región.</small>`;
    const acciones = wrap.querySelector('.d-actions');
    acciones ? acciones.before(bloque) : wrap.appendChild(bloque);
  };

  const save = document.getElementById('btn-save');
  header.insertBefore(registrar, save); header.insertBefore(altas, save); header.insertBefore(lock, save);
  document.querySelector('.grupo[aria-label="Agregar al plano"]')?.classList.add('grupo-edicion');

  const ingreso = document.createElement('div');
  ingreso.id = 'ingreso'; ingreso.className = 'esperando';   // hasta saber si ya hay una sesión abierta
  ingreso.innerHTML = `<form class="modal" style="width:360px" onsubmit="edIngresar(event)">
    <h2>${ico('lock')}Red de la Región Sanitaria I</h2>
    <p class="ed-ayuda">Ingresá con tu cuenta para ver el mapa y el estado de la red.</p>
    <div class="fgroup"><label for="in-email">Email</label><input type="email" id="in-email" autocomplete="username" required></div>
    <div class="fgroup"><label for="in-pass">Contraseña</label><input type="password" id="in-pass" autocomplete="current-password" required></div>
    <div id="in-error" role="alert"></div>
    <div class="modal-foot"><button type="submit" class="mbtn save" id="in-entrar">Ingresar</button></div>
  </form>`;
  document.body.appendChild(ingreso);

  const login = document.createElement('div');
  login.className = 'modal-bg'; login.id = 'ed-modal';
  login.innerHTML = `<form class="modal" style="width:360px" onsubmit="edEntrar(event)">
    <h2>${ico('lock')}Desbloquear la edición</h2>
    <p class="ed-ayuda">Tu cuenta es solo de lectura. Para agregar, mover o borrar equipos hace falta la contraseña de Sistemas.</p>
    <input type="text" name="username" autocomplete="username" value="${EDITOR_EMAIL}" hidden>
    <div class="fgroup"><label for="ed-pass">Contraseña</label><input type="password" id="ed-pass" autocomplete="current-password" required></div>
    <div id="ed-error" role="alert"></div>
    <div class="modal-foot"><button type="button" class="mbtn peligro" onclick="edSalir()">Cerrar sesión</button>
      <button type="button" class="mbtn cancel" onclick="edCerrarLogin()">Cancelar</button>
      <button type="submit" class="mbtn save" id="ed-entrar">Desbloquear</button></div>
  </form>`;
  login.addEventListener('click', e => { if (e.target === login) edCerrarLogin(); });
  document.body.appendChild(login);

  const m = document.createElement('div');
  m.className = 'modal-bg'; m.id = 'altas-modal';
  m.innerHTML = `<div class="modal" style="width:min(820px,95vw);max-height:86vh;display:flex;flex-direction:column">
    <h2>${ico('inbox')}Equipos relevados</h2>
    <p class="ed-ayuda">Se registraron desde cada PC con <code>http://192.168.1.17/alta.php</code>. Revisá cada uno: al incorporarlo se le carga la IP, la MAC y el responsable en el mapa. Los equipos que ya tienen IP o MAC no se cambian.</p>
    <div id="altas-lista" style="overflow:auto;flex:1"></div>
    <div class="modal-foot"><button class="mbtn cancel" onclick="edCerrarAltas()">Cerrar</button>
      <button class="mbtn save" onclick="edIncorporar(null)">${ico('check-check')}Incorporar todos</button></div>
  </div>`;
  m.addEventListener('click', e => { if (e.target === m) edCerrarAltas(); });
  document.body.appendChild(m);

  edAplicar(false);
}

edIniciar();
