/* FreeMind Web - client. Plain JavaScript, no build step.
 *
 * Sections:
 *   1. helpers + API
 *   2. views: auth, map list
 *   3. .mm parsing and serialising (round-trips attributes it does not understand)
 *   4. layout + rendering (HTML nodes, SVG edges)
 *   5. pan / zoom / drag gestures
 *   6. editing commands, undo, search, save
 */
'use strict';

// ------------------------------------------------------------------ 1. helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

async function api(method, path, body, isForm = false) {
  const opts = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    if (isForm) opts.body = body;
    else { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  }
  const res = await fetch(path, opts);
  let data = null;
  if ((res.headers.get('content-type') || '').includes('application/json')) data = await res.json();
  if (!res.ok) {
    const detail = data && data.detail;
    const err = new Error(typeof detail === 'string' ? detail : (Array.isArray(detail) ? detail.map(d => d.msg).join(', ') : res.statusText));
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

function fmtDate(unixSeconds) {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ' ' +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function showView(name) {
  for (const v of $$('.view')) v.classList.toggle('hidden', v.id !== 'view-' + name);
  document.body.dataset.view = name;
}

const childElements = (e) => Array.from(e.childNodes).filter(c => c.nodeType === 1);

// ------------------------------------------------------------------ 2. auth + list
const authForm = $('#auth-form');
const authMsg = $('#auth-msg');

async function loadConfig() {
  try {
    const cfg = await api('GET', '/api/config');
    $('#btn-register').classList.toggle('hidden', !cfg.registration);
  } catch (e) { /* server not reachable: form will show the error on submit */ }
}

async function doAuth(action) {
  const fd = new FormData(authForm);
  const username = (fd.get('username') || '').trim();
  const password = fd.get('password') || '';
  authMsg.textContent = '';
  if (!username || !password) { authMsg.textContent = 'Enter a username and a password.'; return; }
  try {
    await api('POST', '/api/' + action, { username, password });
    authForm.reset();
    await enterList();
  } catch (e) { authMsg.textContent = e.message; }
}
authForm.addEventListener('submit', (e) => { e.preventDefault(); doAuth('login'); });
$('#btn-register').addEventListener('click', () => doAuth('register'));

const mapList = $('#map-list');
const listMsg = $('#list-msg');

async function enterList() {
  showView('list');
  listMsg.textContent = '';
  try {
    const me = await api('GET', '/api/me');
    $('#whoami').textContent = me.username;
  } catch (e) { showView('auth'); return; }
  await refreshList();
}

async function refreshList() {
  let maps;
  try { maps = await api('GET', '/api/maps'); } catch (e) { listMsg.textContent = e.message; return; }
  mapList.innerHTML = '';
  $('#list-empty').classList.toggle('hidden', maps.length > 0);
  for (const m of maps) {
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="info"><div class="name"></div><div class="meta"></div></div>
      <div class="ops">
        <button data-op="rename" title="Rename">Rename</button>
        <button data-op="download" title="Download .mm">.mm</button>
        <button data-op="delete" class="danger" title="Delete">Delete</button>
      </div>`;
    $('.name', li).textContent = m.name;
    $('.meta', li).textContent = `Updated ${fmtDate(m.updated_at)} · v${m.version} · ${(m.size / 1024).toFixed(1)} KB`;
    $('.info', li).addEventListener('click', () => openMap(m.id));
    $('[data-op=rename]', li).addEventListener('click', async () => {
      const name = prompt('Map name', m.name);
      if (name === null || !name.trim()) return;
      try { await api('PATCH', `/api/maps/${m.id}`, { name }); refreshList(); } catch (e) { listMsg.textContent = e.message; }
    });
    $('[data-op=download]', li).addEventListener('click', () => {
      if (window.__demoDownload) window.__demoDownload(m.id);          // demo mode: no server to download from
      else window.location.href = `/api/maps/${m.id}/download`;
    });
    $('[data-op=delete]', li).addEventListener('click', async () => {
      if (!confirm(`Delete "${m.name}"? This cannot be undone.`)) return;
      try { await api('DELETE', `/api/maps/${m.id}`); refreshList(); } catch (e) { listMsg.textContent = e.message; }
    });
    mapList.appendChild(li);
  }
}

$('#btn-logout').addEventListener('click', async () => { await api('POST', '/api/logout'); showView('auth'); });
$('#btn-new').addEventListener('click', async () => {
  const name = prompt('Name of the new map', 'New map');
  if (name === null) return;
  try { const m = await api('POST', '/api/maps', { name: name.trim() || 'New map' }); openMap(m.id); }
  catch (e) { listMsg.textContent = e.message; }
});
$('#file-upload').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  let last = null;
  for (const f of files) {
    const fd = new FormData(); fd.append('file', f, f.name);
    try { last = await api('POST', '/api/maps/upload', fd, true); }
    catch (err) { listMsg.textContent = `${f.name}: ${err.message}`; }
  }
  if (files.length === 1 && last) openMap(last.id); else refreshList();
});

// ------------------------------------------------------------------ 3. .mm format
const BLOCK_TAGS = new Set(['p', 'div', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote']);

/** Plain text out of a <richcontent> XHTML fragment, keeping paragraph breaks. */
function htmlToText(elem) {
  let out = '';
  (function walk(n) {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) {
        const t = c.nodeValue.replace(/\s+/g, ' ');
        if (t === ' ' && (out === '' || out.endsWith('\n'))) continue;   // indentation between blocks
        out += t;
      } else if (c.nodeType === 1) {
        const tag = c.localName.toLowerCase();
        if (tag === 'head') continue;
        if (tag === 'br') { out += '\n'; continue; }
        const block = BLOCK_TAGS.has(tag);
        if (block && out && !out.endsWith('\n')) out += '\n';
        walk(c);
        if (block && !out.endsWith('\n')) out += '\n';
      }
    }
  })(elem);
  return out.split('\n').map(s => s.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function escText(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/\r/g, '&#xd;').replace(/\n/g, '&#xa;').replace(/\t/g, '&#x9;');
}

// FreeMind (Java) writes emoji and other characters outside the BMP as two separately escaped
// UTF-16 halves, e.g. "&#xd83d;&#xdc00;". XML forbids references to surrogates, so parsers reject
// the file. Merge such pairs into the real character; a stray half becomes U+FFFD.
const HI_REF = '&#(?:x0*[dD][89abAB][0-9a-fA-F]{2}|0*(?:5529[6-9]|55[3-9][0-9]{2}|56[0-2][0-9]{2}|563[01][0-9]));';
const LO_REF = '&#(?:x0*[dD][c-fC-F][0-9a-fA-F]{2}|0*(?:5632[0-9]|563[3-9][0-9]|56[4-9][0-9]{2}|57[0-2][0-9]{2}|573[0-3][0-9]|5734[0-3]));';
const SURROGATE_REFS = new RegExp(`(${HI_REF})(${LO_REF})|${HI_REF}|${LO_REF}`, 'g');
function refValue(ref) { const b = ref.slice(2, -1); return b[0] === 'x' ? parseInt(b.slice(1), 16) : parseInt(b, 10); }
function fixSurrogateRefs(xml) {
  return xml.replace(SURROGATE_REFS, (m, hi, lo) => hi ? String.fromCharCode(refValue(hi), refValue(lo)) : '�');
}

function parseMap(xml) {
  const doc = new DOMParser().parseFromString(fixSurrogateRefs(xml), 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('The file is not well-formed XML.');
  const mapEl = doc.documentElement;
  if (mapEl.localName !== 'map') throw new Error('Not a FreeMind map: the root element is not <map>.');
  const rootEl = childElements(mapEl).find(e => e.localName === 'node');
  if (!rootEl) throw new Error('The map has no root node.');
  const model = { mapEl, ids: new Set(), root: null };
  model.root = buildNode(rootEl, null, model.ids);
  // First-level nodes without POSITION: alternate sides like FreeMind does.
  let i = 0;
  for (const c of model.root.children) {
    if (c.position !== 'left' && c.position !== 'right') c.position = (i % 2 === 0) ? 'right' : 'left';
    i++;
  }
  return model;
}

function buildNode(e, parent, ids) {
  const n = {
    el: e, parent, children: [],
    id: e.getAttribute('ID'),
    text: e.getAttribute('TEXT') || '',
    rich: false, textDirty: false,
    note: '', noteDirty: false,
    folded: e.getAttribute('FOLDED') === 'true',
    position: e.getAttribute('POSITION'),
    link: e.getAttribute('LINK'),
    color: e.getAttribute('COLOR'), bg: e.getAttribute('BACKGROUND_COLOR'), style: e.getAttribute('STYLE'),
    created: e.getAttribute('CREATED'), modified: e.getAttribute('MODIFIED'),
    icons: [], font: null, edge: null,
  };
  if (n.id) ids.add(n.id);
  for (const c of childElements(e)) {
    switch (c.localName) {
      case 'node': n.children.push(buildNode(c, n, ids)); break;
      case 'richcontent': {
        const type = (c.getAttribute('TYPE') || 'NODE').toUpperCase();
        if (type === 'NODE') { n.rich = true; n.text = htmlToText(c); }
        else if (type === 'NOTE') n.note = htmlToText(c);
        break;
      }
      case 'icon': n.icons.push(c.getAttribute('BUILTIN') || ''); break;
      case 'font': n.font = { bold: c.getAttribute('BOLD') === 'true', italic: c.getAttribute('ITALIC') === 'true', size: c.getAttribute('SIZE') }; break;
      case 'edge': n.edge = { color: c.getAttribute('COLOR'), width: c.getAttribute('WIDTH') }; break;
      default: break;
    }
  }
  return n;
}

function newId(ids) {
  let id;
  do { id = 'ID_' + String(Math.floor(Math.random() * 1e10)).padStart(10, '0'); } while (ids.has(id));
  ids.add(id);
  return id;
}

function makeNode(text, parent, ids) {
  const ms = String(Date.now());
  return {
    el: null, parent, children: [], id: newId(ids), text, rich: false, textDirty: true, note: '', noteDirty: false,
    folded: false, position: null, link: null, color: null, bg: null, style: null, created: ms, modified: ms,
    icons: [], font: null, edge: null,
  };
}

function noteXml(text) {
  const body = text.split('\n').map(l => '<p>' + escText(l) + '</p>').join('\n');
  return '<richcontent TYPE="NOTE"><html>\n  <head>\n    \n  </head>\n  <body>\n' + body + '\n  </body>\n</html>\n</richcontent>';
}

function serializeMap(model) {
  const ser = new XMLSerializer();
  const out = [];
  let open = '<map';
  for (const a of model.mapEl.attributes) open += ` ${a.name}="${escAttr(a.value)}"`;
  if (!model.mapEl.hasAttribute('version')) open += ' version="1.0.1"';
  out.push(open + '>');
  out.push('<!-- To view this file, download free mind mapping software FreeMind from http://freemind.sourceforge.net -->');
  for (const c of childElements(model.mapEl)) if (c.localName !== 'node') out.push(ser.serializeToString(c));
  writeNode(model.root, out, ser);
  out.push('</map>');
  return out.join('\n') + '\n';
}

function writeNode(n, out, ser) {
  const attrs = new Map();
  if (n.el) for (const a of n.el.attributes) attrs.set(a.name, a.value);
  if (!n.rich || n.textDirty) attrs.set('TEXT', n.text);
  if (n.folded && n.children.length) attrs.set('FOLDED', 'true'); else attrs.delete('FOLDED');
  if (n.parent && !n.parent.parent && n.position) attrs.set('POSITION', n.position); else attrs.delete('POSITION');
  if (n.id) attrs.set('ID', n.id);
  if (n.created) attrs.set('CREATED', n.created);
  if (n.modified) attrs.set('MODIFIED', n.modified);
  if (n.link) attrs.set('LINK', n.link); else attrs.delete('LINK');
  if (n.color) attrs.set('COLOR', n.color); else attrs.delete('COLOR');

  let open = '<node';
  const keys = n.el ? Array.from(attrs.keys()) : Array.from(attrs.keys()).sort();   // new nodes: FreeMind's alphabetical order
  for (const k of keys) open += ` ${k}="${escAttr(attrs.get(k))}"`;

  const inner = [];
  if (n.el) {
    for (const c of childElements(n.el)) {
      if (c.localName === 'node') continue;
      if (c.localName === 'richcontent') {
        const type = (c.getAttribute('TYPE') || 'NODE').toUpperCase();
        if (type === 'NODE' && n.textDirty) continue;   // replaced by TEXT attribute
        if (type === 'NOTE' && n.noteDirty) continue;   // rewritten below
      }
      inner.push(ser.serializeToString(c));
    }
  }
  if (n.noteDirty && n.note.trim()) inner.push(noteXml(n.note));

  if (!inner.length && !n.children.length) { out.push(open + '/>'); return; }
  out.push(open + '>');
  for (const s of inner) out.push(s);
  for (const c of n.children) writeNode(c, out, ser);
  out.push('</node>');
}

// Builtin FreeMind icon names -> something a browser can show without image files.
const ICONS = {
  idea: '💡', help: '❓', yes: '✅', button_ok: '✔️', button_cancel: '❌', messagebox_warning: '⚠️', stop: '🛑', 'stop-sign': '🛑',
  flag: '🚩', 'flag-black': '🏴', 'flag-blue': '🔵', 'flag-green': '🟢', 'flag-orange': '🟠', 'flag-pink': '🩷', 'flag-yellow': '🟡',
  bookmark: '🔖', attach: '📎', info: 'ℹ️', go: '▶️', prepare: '⏳', closed: '🔒', clock: '⏰', clock2: '⏱️', hourglass: '⌛',
  calendar: '📅', bell: '🔔', mail: '✉️', Mail: '✉️', pencil: '✏️', edit: '📝', list: '📋', folder: '📁', kaddressbook: '📇',
  knotify: '🎵', 'password-key': '🔑', penguin: '🐧', launch: '🚀', xmag: '🔍', wizard: '🧙', family: '👪', group: '👥',
  female1: '👩', female2: '👩', male1: '👨', male2: '👨', fema: '👩', freemind_butterfly: '🦋', clanbomber: '💣', desktop_new: '🖥️',
  licq: '❤️', ksmiletris: '😀', smily_bad: '🙁', 'smiley-neutral': '😐', 'smiley-oh': '😮', 'smiley-angry': '😠',
  back: '⬅️', forward: '➡️', up: '⬆️', down: '⬇️', star: '⭐', broken: '💔', 'broken-line': '〰️', positive: '👍', negative: '👎',
  encrypted: '🔐', decrypted: '🔓', gohome: '🏠', kmail: '📬', Mail2: '📨', korn: '📥', phone: '📞', 'very_negative': '👎',
  'very_positive': '👍', 'checked': '☑️', 'unchecked': '☐', 'revision': '🔄', 'lightbulb': '💡', 'trash': '🗑️',
  'full-0': '0️⃣', 'full-1': '1️⃣', 'full-2': '2️⃣', 'full-3': '3️⃣', 'full-4': '4️⃣', 'full-5': '5️⃣', 'full-6': '6️⃣', 'full-7': '7️⃣', 'full-8': '8️⃣', 'full-9': '9️⃣',
  '0%': '0%', '25%': '25%', '50%': '50%', '75%': '75%', '100%': '100%',
};

// ------------------------------------------------------------------ 4. layout + render
const H_GAP = 44, V_GAP = 10, PAD = 400;
const canvas = $('#canvas'), world = $('#world'), svg = $('#edges'), nodesDiv = $('#nodes');

const ed = {           // editor state
  mapId: null, mapName: '', version: 0,
  model: null, selected: null,
  view: { x: 0, y: 0, z: 1 },
  off: { x: 0, y: 0 },
  dirty: false, saving: false, saveTimer: null,
  rootWorld: null,
  undo: [], redo: [],
  searchOpen: new Set(), matches: [], matchIndex: -1,
  editingNode: null,
};

function applyView() {
  world.style.transform = `translate(${ed.view.x}px, ${ed.view.y}px) scale(${ed.view.z})`;
}

function* walk(n) { yield n; for (const c of n.children) yield* walk(c); }
function isOpen(n) { return !n.folded || ed.searchOpen.has(n); }
function* visible(n) { yield n; if (isOpen(n)) for (const c of n.children) yield* visible(c); }

function sideOf(n) {
  while (n.parent && n.parent.parent) n = n.parent;
  return n.parent ? (n.position === 'left' ? 'left' : 'right') : 'right';
}
function nodeDepth(n) { let d = 0; while (n.parent) { d++; n = n.parent; } return d; }

function nodeDom(n, depth) {
  const d = document.createElement('div');
  d.className = `node depth-${Math.min(depth, 3)} side-${sideOf(n)}` + (n.style === 'bubble' ? ' bubble' : '');
  d.dataset.id = n.id;
  if (n.bg) d.style.background = n.bg;
  if (n.color) d.style.color = n.color;
  if (n.font) {
    if (n.font.bold) d.style.fontWeight = 'bold';
    if (n.font.italic) d.style.fontStyle = 'italic';
    if (n.font.size && +n.font.size > 0) d.style.fontSize = Math.min(+n.font.size, 40) + 'px';
  }
  if (n.icons.length) {
    const sp = document.createElement('span'); sp.className = 'icons';
    for (const name of n.icons) {
      const i = document.createElement('span');
      if (ICONS[name]) { i.className = 'ico'; i.textContent = ICONS[name]; }
      else { i.className = 'ico chip'; i.textContent = name; }
      sp.appendChild(i);
    }
    d.appendChild(sp);
  }
  const t = document.createElement('span'); t.className = 'text'; t.textContent = n.text || ' ';
  d.appendChild(t);
  if (n.link) { const a = document.createElement('span'); a.className = 'mark link'; a.textContent = '🔗'; a.title = n.link; d.appendChild(a); }
  if (n.note) { const m = document.createElement('span'); m.className = 'mark'; m.textContent = '📝'; m.title = n.note.slice(0, 200); d.appendChild(m); }
  if (n.children.length) {
    const f = document.createElement('span');
    f.className = 'fold' + (isOpen(n) ? ' open' : '');
    f.textContent = isOpen(n) ? '' : String(countAll(n));
    f.title = isOpen(n) ? 'Fold' : 'Unfold';
    d.appendChild(f);
  }
  if (n === ed.selected) d.classList.add('selected');
  if (ed.matches.includes(n)) d.classList.add('match');
  if (ed.matches[ed.matchIndex] === n) d.classList.add('current');
  return d;
}
function countAll(n) { let c = 0; for (const k of n.children) c += 1 + countAll(k); return c; }

function subtreeHeight(n) {
  if (n._sh !== undefined) return n._sh;
  let h = n.h;
  if (isOpen(n) && n.children.length) {
    let sum = 0;
    for (const c of n.children) sum += subtreeHeight(c);
    sum += V_GAP * (n.children.length - 1);
    h = Math.max(h, sum);
  }
  return (n._sh = h);
}

function place(n, x, cy, dir) {
  n.x = dir > 0 ? x : x - n.w;
  n.y = cy - n.h / 2;
  n.cx = n.x + n.w / 2; n.cy = cy;
  if (!isOpen(n) || !n.children.length) return;
  let total = 0;
  for (const c of n.children) total += subtreeHeight(c);
  total += V_GAP * (n.children.length - 1);
  let top = cy - total / 2;
  const cx = dir > 0 ? n.x + n.w + H_GAP : n.x - H_GAP;
  for (const c of n.children) {
    place(c, cx, top + subtreeHeight(c) / 2, dir);
    top += subtreeHeight(c) + V_GAP;
  }
}

function render(opts = {}) {
  const m = ed.model; if (!m) return;
  const root = m.root;
  // Where the root currently sits on screen, so the map does not jump after a re-layout.
  const prevRootScreen = ed.rootWorld ? { x: ed.rootWorld.x * ed.view.z + ed.view.x, y: ed.rootWorld.y * ed.view.z + ed.view.y } : null;

  // 1. build DOM for visible nodes and measure
  nodesDiv.innerHTML = '';
  for (const n of walk(root)) n.dom = null;
  const list = Array.from(visible(root));
  for (const n of list) { n._sh = undefined; n.dom = nodeDom(n, nodeDepth(n)); nodesDiv.appendChild(n.dom); }
  for (const n of list) { n.w = n.dom.offsetWidth; n.h = n.dom.offsetHeight; }

  // 2. layout: root in the middle, right-side and left-side subtrees around it
  root.x = -root.w / 2; root.y = -root.h / 2; root.cx = 0; root.cy = 0;
  for (const dir of [1, -1]) {
    const kids = root.children.filter(c => (c.position === 'left') === (dir < 0));
    if (!kids.length) continue;
    let total = 0; for (const c of kids) total += subtreeHeight(c);
    total += V_GAP * (kids.length - 1);
    let top = -total / 2;
    const x = dir > 0 ? root.x + root.w + H_GAP : root.x - H_GAP;
    for (const c of kids) { place(c, x, top + subtreeHeight(c) / 2, dir); top += subtreeHeight(c) + V_GAP; }
  }

  // 3. bounds and offset so everything has positive coordinates
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of list) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  ed.off = { x: PAD - minX, y: PAD - minY };
  const W = maxX - minX + 2 * PAD, H = maxY - minY + 2 * PAD;
  world.style.width = W + 'px'; world.style.height = H + 'px';
  svg.setAttribute('width', W); svg.setAttribute('height', H);

  for (const n of list) {
    n.dom.style.left = (n.x + ed.off.x) + 'px';
    n.dom.style.top = (n.y + ed.off.y) + 'px';
    n.dom.classList.add('placed');
  }

  // 4. edges
  const paths = [];
  for (const n of list) {
    if (!n.parent) continue;
    const p = n.parent, dir = sideOf(n) === 'left' ? -1 : 1;
    const x1 = (dir > 0 ? p.x + p.w : p.x) + ed.off.x, y1 = p.cy + ed.off.y;
    const x2 = (dir > 0 ? n.x : n.x + n.w) + ed.off.x, y2 = n.cy + ed.off.y;
    const mx = (x1 + x2) / 2;
    const color = (n.edge && n.edge.color) || '';
    const width = n.edge && n.edge.width && n.edge.width !== 'thin' && !isNaN(+n.edge.width) ? +n.edge.width : '';
    paths.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"${color ? ` stroke="${color}"` : ''}${width ? ` stroke-width="${width}"` : ''}/>`);
  }
  svg.innerHTML = paths.join('');

  // 5. keep the root where it was on screen (or center it on first render)
  ed.rootWorld = { x: root.cx + ed.off.x, y: root.cy + ed.off.y };
  if (opts.center || !prevRootScreen) centerOn(root, true);
  else {
    ed.view.x = prevRootScreen.x - ed.rootWorld.x * ed.view.z;
    ed.view.y = prevRootScreen.y - ed.rootWorld.y * ed.view.z;
    applyView();
  }
  if (opts.reveal && ed.selected) ensureVisible(ed.selected);
  updateToolbar();
}

function screenRect(n) {
  const z = ed.view.z;
  return { left: (n.x + ed.off.x) * z + ed.view.x, top: (n.y + ed.off.y) * z + ed.view.y, w: n.w * z, h: n.h * z };
}

function centerOn(n, instant) {
  const r = canvas.getBoundingClientRect();
  ed.view.x = r.width / 2 - (n.cx + ed.off.x) * ed.view.z;
  ed.view.y = r.height / 2 - (n.cy + ed.off.y) * ed.view.z;
  applyView();
}

function ensureVisible(n) {
  if (n.x === undefined || !n.dom) return;
  const r = canvas.getBoundingClientRect();
  const s = screenRect(n), m = 24;
  let dx = 0, dy = 0;
  if (s.left < m) dx = m - s.left; else if (s.left + s.w > r.width - m) dx = r.width - m - (s.left + s.w);
  if (s.top < m) dy = m - s.top; else if (s.top + s.h > r.height - m) dy = r.height - m - (s.top + s.h);
  if (dx || dy) { ed.view.x += dx; ed.view.y += dy; applyView(); }
}

function fitMap() {
  const r = canvas.getBoundingClientRect();
  const list = Array.from(visible(ed.model.root));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of list) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); maxX = Math.max(maxX, n.x + n.w); maxY = Math.max(maxY, n.y + n.h); }
  const w = maxX - minX + 60, h = maxY - minY + 60;
  ed.view.z = Math.max(0.15, Math.min(1.5, Math.min(r.width / w, r.height / h)));
  ed.view.x = r.width / 2 - ((minX + maxX) / 2 + ed.off.x) * ed.view.z;
  ed.view.y = r.height / 2 - ((minY + maxY) / 2 + ed.off.y) * ed.view.z;
  applyView();
}

function zoomBy(factor, sx, sy) {
  const r = canvas.getBoundingClientRect();
  if (sx === undefined) { sx = r.width / 2; sy = r.height / 2; }
  const z = Math.max(0.15, Math.min(4, ed.view.z * factor));
  const wx = (sx - ed.view.x) / ed.view.z, wy = (sy - ed.view.y) / ed.view.z;
  ed.view.z = z;
  ed.view.x = sx - wx * z; ed.view.y = sy - wy * z;
  applyView();
}

// ------------------------------------------------------------------ 5. gestures
const pointers = new Map();
let gesture = null, lastTap = { id: null, t: 0 };

function nodeFromEvent(target) {
  const d = target && target.closest ? target.closest('.node') : null;
  return d ? findNode(d.dataset.id) : null;
}
function findNode(id) { for (const n of walk(ed.model.root)) if (n.id === id) return n; return null; }
function isDescendant(n, maybeAncestor) { for (let p = n; p; p = p.parent) if (p === maybeAncestor) return true; return false; }

function pinchState() {
  const [a, b] = Array.from(pointers.values());
  return { dist: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
}

canvas.addEventListener('pointerdown', (e) => {
  if (e.target.closest('textarea, input, .panel')) return;
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    if (gesture && gesture.type === 'node' && gesture.ghost) gesture.ghost.remove();
    const p = pinchState();
    gesture = { type: 'pinch', startDist: p.dist, startZ: ed.view.z, mx: p.mx, my: p.my, wx: (p.mx - ed.view.x) / ed.view.z, wy: (p.my - ed.view.y) / ed.view.z };
    return;
  }
  if (pointers.size > 2) return;
  const r = canvas.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  if (e.target.closest('.fold')) { gesture = { type: 'fold', node: nodeFromEvent(e.target) }; return; }
  const n = nodeFromEvent(e.target);
  if (n) {
    if (n.dom.classList.contains('editing')) { gesture = null; return; }
    gesture = { type: 'node', node: n, sx, sy, dragging: false, ghost: null, target: null };
  } else {
    gesture = { type: 'pan', sx, sy, vx: ed.view.x, vy: ed.view.y, moved: false };
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!gesture) return;
  const r = canvas.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  if (gesture.type === 'pinch') {
    if (pointers.size < 2) return;
    const p = pinchState();
    const z = Math.max(0.15, Math.min(4, gesture.startZ * p.dist / gesture.startDist));
    ed.view.z = z;
    ed.view.x = (p.mx - r.left) - gesture.wx * z;
    ed.view.y = (p.my - r.top) - gesture.wy * z;
    applyView();
  } else if (gesture.type === 'pan') {
    const dx = sx - gesture.sx, dy = sy - gesture.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) gesture.moved = true;
    ed.view.x = gesture.vx + dx; ed.view.y = gesture.vy + dy; applyView();
  } else if (gesture.type === 'node') {
    const dist = Math.hypot(sx - gesture.sx, sy - gesture.sy);
    if (!gesture.dragging) {
      if (dist < 10 || !gesture.node.parent) return;      // the root does not move
      gesture.dragging = true;
      const g = gesture.node.dom.cloneNode(true);
      g.classList.add('ghost'); g.classList.remove('selected');
      g.style.left = '0'; g.style.top = '0';
      g.style.width = gesture.node.w + 'px';
      document.body.appendChild(g);
      gesture.ghost = g;
      gesture.node.dom.classList.add('dragging');
      hideHint();
    }
    gesture.ghost.style.transform = `translate(${e.clientX}px, ${e.clientY}px) translate(-50%, -50%)`;
    const t = nodeFromEvent(document.elementFromPoint(e.clientX, e.clientY));
    const ok = t && t !== gesture.node && !isDescendant(t, gesture.node);
    if (gesture.target && gesture.target !== t) gesture.target.dom.classList.remove('drop-target');
    gesture.target = ok ? t : null;
    if (ok) t.dom.classList.add('drop-target');
  }
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (!gesture) return;
  const g = gesture;
  if (g.type === 'pinch') {
    if (pointers.size === 1) {
      const r = canvas.getBoundingClientRect();
      const [p] = pointers.values();
      gesture = { type: 'pan', sx: p.x - r.left, sy: p.y - r.top, vx: ed.view.x, vy: ed.view.y, moved: true };
    } else if (pointers.size === 0) gesture = null;
    return;
  }
  gesture = null;
  if (g.type === 'fold') { if (g.node) toggleFold(g.node); return; }
  if (g.type === 'pan') { if (!g.moved && e.type !== 'pointercancel') { select(null); closeNote(); closeColor(); } return; }
  if (g.type === 'node') {
    if (g.ghost) g.ghost.remove();
    g.node.dom.classList.remove('dragging');
    if (g.target) g.target.dom.classList.remove('drop-target');
    if (g.dragging) { if (g.target && e.type !== 'pointercancel') moveNodeTo(g.node, g.target); return; }
    if (e.type === 'pointercancel') return;
    const now = Date.now();
    if (lastTap.id === g.node.id && now - lastTap.t < 350) { lastTap = { id: null, t: 0 }; select(g.node); startEdit(g.node); }
    else { lastTap = { id: g.node.id, t: now }; select(g.node); }
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = canvas.getBoundingClientRect();
  const sx = e.clientX - r.left, sy = e.clientY - r.top;
  if (e.ctrlKey || e.metaKey) { zoomBy(Math.exp(-e.deltaY * 0.01), sx, sy); return; }   // pinch on a trackpad
  const trackpad = e.deltaMode === 0 && (e.deltaX !== 0 || (Math.abs(e.deltaY) < 40 && !Number.isInteger(e.deltaY)));
  if (trackpad) { ed.view.x -= e.deltaX; ed.view.y -= e.deltaY; applyView(); return; }    // two-finger scroll pans
  if (e.shiftKey) { ed.view.x -= e.deltaY; applyView(); return; }
  zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, sx, sy);                                         // mouse wheel zooms
}, { passive: false });

canvas.addEventListener('dblclick', (e) => e.preventDefault());

// ------------------------------------------------------------------ 6. editing
function select(n) {
  if (ed.selected && ed.selected.dom) ed.selected.dom.classList.remove('selected');
  ed.selected = n;
  if (n && n.dom) n.dom.classList.add('selected');
  updateToolbar();
}

function updateToolbar() {
  const n = ed.selected;
  const has = !!n, child = has && !!n.parent;
  for (const b of $$('#toolbar button')) {
    const c = b.dataset.cmd;
    if (['child', 'edit', 'note', 'link', 'color'].includes(c)) b.disabled = !has;
    else if (['sibling', 'delete', 'up', 'down'].includes(c)) b.disabled = !child;
    else if (c === 'fold') { b.disabled = !has || !n.children.length; b.textContent = has && n.children.length && n.folded ? 'Unfold' : 'Fold'; }
    else if (c === 'side') b.disabled = !(child && !n.parent.parent);
    else if (c === 'undo') b.disabled = !ed.undo.length;
    else if (c === 'redo') b.disabled = !ed.redo.length;
  }
}

function snapshot() { return { xml: serializeMap(ed.model), sel: ed.selected ? ed.selected.id : null }; }
function restore(s) {
  const selId = ed.selected ? ed.selected.id : s.sel;
  ed.model = parseMap(s.xml);
  ed.selected = selId ? findNode(selId) : null;
  if (colorNode) { colorNode = findNode(colorNode.id); if (colorNode) refreshColorPanel(); else closeColor(); }
  ed.searchOpen.clear(); runSearch($('#search').value);
  render({ reveal: true });
}

/** Run a model change: records undo, marks dirty, re-renders. */
function mutate(fn, opts = {}) {
  ed.undo.push(snapshot()); if (ed.undo.length > 100) ed.undo.shift();
  ed.redo.length = 0;
  fn();
  markDirty();
  runSearch($('#search').value);
  render({ reveal: true, ...opts });
}
function touch(n) { n.modified = String(Date.now()); }

function undo() { if (!ed.undo.length) return; ed.redo.push(snapshot()); restore(ed.undo.pop()); markDirty(); }
function redo() { if (!ed.redo.length) return; ed.undo.push(snapshot()); restore(ed.redo.pop()); markDirty(); }

function toggleFold(n) {
  if (!n.children.length) return;
  ed.searchOpen.delete(n);
  n.folded = !n.folded;
  markDirty();
  select(n);
  render();
}

function addChild() {
  const p = ed.selected; if (!p) return;
  let child;
  mutate(() => {
    child = makeNode('', p, ed.model.ids);
    if (!p.parent) child.position = rightCount(p) <= leftCount(p) ? 'right' : 'left';
    p.children.push(child); p.folded = false; touch(p);
  });
  select(child); startEdit(child);
}
function rightCount(root) { return root.children.filter(c => c.position !== 'left').length; }
function leftCount(root) { return root.children.filter(c => c.position === 'left').length; }

function addSibling() {
  const n = ed.selected; if (!n || !n.parent) return;
  let sib;
  mutate(() => {
    sib = makeNode('', n.parent, ed.model.ids);
    sib.position = n.position;
    n.parent.children.splice(n.parent.children.indexOf(n) + 1, 0, sib); touch(n.parent);
  });
  select(sib); startEdit(sib);
}

function deleteSelected() {
  const n = ed.selected; if (!n || !n.parent) return;
  const count = countAll(n);
  if (count && !confirm(`Delete "${n.text.slice(0, 40)}" and its ${count} sub-node${count > 1 ? 's' : ''}?`)) return;
  const p = n.parent, idx = p.children.indexOf(n);
  mutate(() => { p.children.splice(idx, 1); touch(p); });
  select(p.children[Math.min(idx, p.children.length - 1)] || p);
}

function moveSelected(delta) {
  const n = ed.selected; if (!n || !n.parent) return;
  const sibs = n.parent.children;
  const sameSide = !n.parent.parent ? sibs.filter(s => s.position === n.position) : sibs;
  const i = sameSide.indexOf(n), j = i + delta;
  if (j < 0 || j >= sameSide.length) return;
  const other = sameSide[j];
  mutate(() => {
    const a = sibs.indexOf(n), b = sibs.indexOf(other);
    sibs[a] = other; sibs[b] = n; touch(n.parent);
  });
}

function switchSide() {
  const n = ed.selected; if (!n || !n.parent || n.parent.parent) return;
  mutate(() => { n.position = n.position === 'left' ? 'right' : 'left'; touch(n); });
}

function moveNodeTo(n, target) {
  if (!n.parent || target === n || isDescendant(target, n)) return;
  mutate(() => {
    n.parent.children.splice(n.parent.children.indexOf(n), 1);
    touch(n.parent);
    const side = !target.parent ? (rightCount(target) <= leftCount(target) ? 'right' : 'left') : null;
    n.parent = target; n.position = side;
    target.children.push(n); target.folded = false; touch(target);
  });
  select(n);
}

function setLink() {
  const n = ed.selected; if (!n) return;
  const v = prompt('Hyperlink for this node (empty to remove)', n.link || 'https://');
  if (v === null) return;
  const link = v.trim() === '' || v.trim() === 'https://' ? null : v.trim();
  if (link === n.link) return;
  mutate(() => { n.link = link; touch(n); });
}

// Inline text editing ------------------------------------------------------
function startEdit(n) {
  if (!n || !n.dom || ed.editingNode) return;
  ed.editingNode = n;
  const d = n.dom;
  d.classList.add('editing');
  const textSpan = $('.text', d);
  const ta = document.createElement('textarea');
  ta.className = 'inline'; ta.value = n.text; ta.rows = 1;
  d.style.maxWidth = 'none'; d.style.minWidth = Math.max(n.w, 200) + 'px';
  textSpan.replaceWith(ta);
  for (const m of $$('.mark, .fold', d)) m.style.display = 'none';
  const grow = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
  grow();
  ta.addEventListener('input', grow);
  let done = false;
  const finish = (commit) => {
    if (done) return; done = true;
    const value = ta.value.replace(/\r\n/g, '\n');
    ed.editingNode = null;
    if (commit && value !== n.text) mutate(() => { n.text = value; n.textDirty = true; touch(n); });
    else render();
    select(n);
    canvas.focus({ preventScroll: true });
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Tab') { e.preventDefault(); finish(true); setTimeout(addChild, 0); }
    e.stopPropagation();
  });
  ta.addEventListener('blur', () => finish(true));
  ensureVisible(n);
  ta.focus(); ta.select();
}

// Notes ----------------------------------------------------------------------
const notePanel = $('#note-panel'), noteText = $('#note-text');
let noteNode = null;
function openNote() {
  const n = ed.selected; if (!n) return;
  closeColor();
  noteNode = n;
  $('#note-for').textContent = n.text.slice(0, 60);
  noteText.value = n.note;
  notePanel.classList.remove('hidden');
  noteText.focus();
}
function closeNote() { notePanel.classList.add('hidden'); noteNode = null; }

// Text color -----------------------------------------------------------------
// Stored as the node's COLOR attribute ("#rrggbb"), the same thing FreeMind's "Node color" sets.
const PALETTE = ['#000000', '#6b7280', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0d9488', '#2563eb', '#4f46e5', '#9333ea', '#db2777', '#78350f'];
const colorPanel = $('#color-panel'), swatches = $('#swatches'), colorCustom = $('#color-custom');
let colorNode = null;
for (const c of PALETTE) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'swatch'; b.dataset.color = c; b.style.background = c; b.title = c;
  b.setAttribute('aria-label', 'Color ' + c);
  b.addEventListener('click', () => applyColor(c));
  swatches.appendChild(b);
}
function openColor() {
  const n = ed.selected; if (!n) return;
  closeNote();
  colorNode = n;
  $('#color-for').textContent = n.text.slice(0, 60);
  colorPanel.classList.remove('hidden');
  refreshColorPanel();
}
function closeColor() { colorPanel.classList.add('hidden'); colorNode = null; }
function refreshColorPanel() {
  const cur = (colorNode && colorNode.color || '').toLowerCase();
  for (const b of $$('.swatch', swatches)) b.classList.toggle('current', b.dataset.color === cur);
  colorCustom.value = /^#[0-9a-f]{6}$/.test(cur) ? cur : '#000000';
}
function applyColor(color) {
  const n = colorNode; if (!n) return;
  if ((color || null) === (n.color || null)) return;
  mutate(() => { n.color = color || null; touch(n); });
  refreshColorPanel();
}
$('#color-close').addEventListener('click', closeColor);
$('#color-default').addEventListener('click', () => applyColor(null));
colorCustom.addEventListener('change', () => applyColor(colorCustom.value));
$('#note-close').addEventListener('click', closeNote);
$('#note-save').addEventListener('click', () => {
  const n = noteNode; if (!n) return;
  const v = noteText.value.replace(/\r\n/g, '\n').trim();
  if (v !== n.note) mutate(() => { n.note = v; n.noteDirty = true; touch(n); });
  closeNote();
});

// Search ---------------------------------------------------------------------
function runSearch(q) {
  q = (q || '').trim().toLowerCase();
  ed.searchOpen.clear();
  ed.matches = [];
  if (!q) { ed.matchIndex = -1; return; }
  for (const n of walk(ed.model.root)) {
    if (n.text.toLowerCase().includes(q) || n.note.toLowerCase().includes(q)) {
      ed.matches.push(n);
      for (let p = n.parent; p; p = p.parent) if (p.folded) ed.searchOpen.add(p);
    }
  }
  if (ed.matchIndex >= ed.matches.length) ed.matchIndex = ed.matches.length ? 0 : -1;
}
const searchBox = $('#search');
searchBox.addEventListener('input', () => {
  ed.matchIndex = 0;
  runSearch(searchBox.value);
  render();
  if (ed.matches.length) { select(ed.matches[0]); ensureVisible(ed.matches[0]); }
});
searchBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!ed.matches.length) return;
    ed.matchIndex = (ed.matchIndex + (e.shiftKey ? -1 : 1) + ed.matches.length) % ed.matches.length;
    render(); const n = ed.matches[ed.matchIndex]; select(n); ensureVisible(n);
  } else if (e.key === 'Escape') { searchBox.value = ''; runSearch(''); render(); searchBox.blur(); }
});

// Keyboard -------------------------------------------------------------------
document.addEventListener('keydown', (e) => {
  if (document.body.dataset.view !== 'editor') return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'input') return;
  const n = ed.selected;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
  if (ctrl && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (ctrl && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
  if (ctrl && e.key.toLowerCase() === 'f') { e.preventDefault(); searchBox.focus(); return; }
  if (ctrl && (e.key === '+' || e.key === '=')) { e.preventDefault(); zoomBy(1.2); return; }
  if (ctrl && e.key === '-') { e.preventDefault(); zoomBy(1 / 1.2); return; }
  if (ctrl && e.key === '0') { e.preventDefault(); ed.view.z = 1; centerOn(ed.model.root); return; }
  if (!n) { if (e.key === 'Escape') select(null); return; }
  switch (e.key) {
    case 'Enter': e.preventDefault(); if (n.parent) addSibling(); else addChild(); break;
    case 'Tab': case 'Insert': e.preventDefault(); addChild(); break;
    case 'F2': e.preventDefault(); startEdit(n); break;
    case ' ': e.preventDefault(); toggleFold(n); break;
    case 'Delete': case 'Backspace': e.preventDefault(); deleteSelected(); break;
    case 'Escape': select(null); closeNote(); closeColor(); break;
    case 'ArrowUp': case 'ArrowDown': {
      e.preventDefault();
      if (ctrl) { moveSelected(e.key === 'ArrowUp' ? -1 : 1); break; }
      if (!n.parent) break;
      const sibs = !n.parent.parent ? n.parent.children.filter(s => s.position === n.position) : n.parent.children;
      const i = sibs.indexOf(n) + (e.key === 'ArrowUp' ? -1 : 1);
      if (sibs[i]) { select(sibs[i]); ensureVisible(sibs[i]); }
      break;
    }
    case 'ArrowLeft': case 'ArrowRight': {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 'right' : 'left';
      let target = null;
      if (!n.parent) target = n.children.find(c => c.position === dir);
      else if (sideOf(n) === dir) { if (n.folded) toggleFold(n); target = n.children[0]; }
      else target = n.parent;
      if (target) { select(target); ensureVisible(target); }
      break;
    }
    default: return;
  }
});

$('#toolbar').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  const n = ed.selected;
  switch (b.dataset.cmd) {
    case 'child': addChild(); break;
    case 'sibling': addSibling(); break;
    case 'edit': if (n) startEdit(n); break;
    case 'note': openNote(); break;
    case 'link': setLink(); break;
    case 'color': openColor(); break;
    case 'fold': if (n) toggleFold(n); break;
    case 'up': moveSelected(-1); break;
    case 'down': moveSelected(1); break;
    case 'side': switchSide(); break;
    case 'delete': deleteSelected(); break;
    case 'undo': undo(); break;
    case 'redo': redo(); break;
    case 'zoomin': zoomBy(1.25); break;
    case 'zoomout': zoomBy(1 / 1.25); break;
    case 'fit': fitMap(); break;
    case 'center': ed.view.z = 1; centerOn(ed.model.root); break;
  }
});

// Saving ---------------------------------------------------------------------
const saveState = $('#save-state');
function setSaveState(text, cls) {
  saveState.textContent = text; saveState.className = 'muted ' + (cls || '');
  $('#btn-save').className = 'primary ' + (cls || '');   // on small screens the button carries the state
  $('#btn-save').title = text + ' (Ctrl+S)';
}

function markDirty() {
  ed.dirty = true;
  setSaveState('Unsaved changes', 'dirty');
  clearTimeout(ed.saveTimer);
  ed.saveTimer = setTimeout(() => save(), 2500);
  updateToolbar();
}

async function save(force = false) {
  if (!ed.model || !ed.mapId) return;
  if (!ed.dirty && !force) return;
  if (ed.saving) { ed.saveTimer = setTimeout(() => save(force), 1000); return; }
  clearTimeout(ed.saveTimer);
  ed.saving = true;
  setSaveState('Saving…');
  const xml = serializeMap(ed.model);
  try {
    const res = await api('PUT', `/api/maps/${ed.mapId}`, { xml, version: ed.version, force });
    ed.version = res.version;
    ed.dirty = serializeMap(ed.model) !== xml;     // changes made while saving stay dirty
    setSaveState(ed.dirty ? 'Unsaved changes' : 'Saved', ed.dirty ? 'dirty' : 'ok');
    if (ed.dirty) markDirty();
  } catch (e) {
    if (e.status === 409) {
      setSaveState('Changed elsewhere', 'error');
      const when = e.data && e.data.updated_at ? fmtDate(e.data.updated_at) : 'recently';
      if (confirm(`This map was saved from another device (${when}). Overwrite it with this version?\n\nCancel keeps your changes here unsaved; reload the map to see the other version.`)) {
        ed.saving = false;
        return save(true);
      }
    } else if (e.status === 401) {
      setSaveState('Logged out', 'error');
      alert('Your session has expired. Download the map with the Save button after logging in again, or copy your changes.');
    } else {
      setSaveState('Save failed: ' + e.message, 'error');
    }
  } finally { ed.saving = false; }
}
$('#btn-save').addEventListener('click', () => save(true));

window.addEventListener('beforeunload', (e) => { if (ed.dirty) { e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (document.hidden && ed.dirty) save(); });

// Open / close ---------------------------------------------------------------
async function openMap(id) {
  let data;
  try { data = await api('GET', `/api/maps/${id}`); }
  catch (e) { listMsg.textContent = e.message; return; }
  try { ed.model = parseMap(data.xml); }
  catch (e) { listMsg.textContent = `${data.name}: ${e.message}`; return; }
  ed.mapId = data.id; ed.mapName = data.name; ed.version = data.version;
  ed.selected = null; ed.dirty = false; ed.undo = []; ed.redo = []; ed.searchOpen.clear(); ed.matches = []; ed.matchIndex = -1;
  ed.view = { x: 0, y: 0, z: 1 };
  ed.rootWorld = null;
  searchBox.value = '';
  $('#map-title').textContent = data.name;
  setSaveState('Saved', 'ok');
  showView('editor');
  closeNote();
  closeColor();
  $('#hint').classList.remove('gone');
  setTimeout(hideHint, 6000);
  render({ center: true });
  if (Array.from(visible(ed.model.root)).length > 12) {
    fitMap();
    if (ed.view.z < 0.75) { ed.view.z = 0.75; centerOn(ed.model.root); }   // readable rather than tiny; pan to the rest
  }
  history.replaceState(null, '', '#map=' + id);
}

function hideHint() { $('#hint').classList.add('gone'); }

$('#btn-back').addEventListener('click', async () => {
  if (ed.dirty) { await save(); if (ed.dirty && !confirm('Changes could not be saved. Leave anyway?')) return; }
  ed.mapId = null; ed.model = null;
  history.replaceState(null, '', location.pathname);
  enterList();
});

window.addEventListener('resize', () => { if (ed.model && ed.rootWorld) ensureVisible(ed.selected || ed.model.root); });

// Boot -----------------------------------------------------------------------
(async function boot() {
  canvas.tabIndex = -1;
  await loadConfig();
  try {
    await api('GET', '/api/me');
    const m = location.hash.match(/#map=(\d+)/);
    if (m) { showView('list'); await openMap(+m[1]); if (!ed.mapId) enterList(); }
    else enterList();
  } catch (e) { showView('auth'); }
})();
