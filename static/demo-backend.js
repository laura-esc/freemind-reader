/* Demo mode: a fake backend inside the browser.
 *
 * Active when the page is opened straight from disk (file://) or with ?demo in the URL.
 * Any username/password logs in, maps live in localStorage of this browser only, and the
 * sample map is preloaded. Lets you try the UI without installing or running the server.
 * When served by server.py this file does nothing.
 */
(function () {
  if (location.protocol !== 'file:' && !/[?&]demo\b/.test(location.search)) return;

  const KEY = 'freemind-web-demo';
  const SAMPLE = `<map version="1.0.1">
<!-- To view this file, download free mind mapping software FreeMind from http://freemind.sourceforge.net -->
<node CREATED="1700000000000" ID="ID_1000000001" MODIFIED="1700000000000" TEXT="Weekend trip">
<font BOLD="true" NAME="SansSerif" SIZE="16"/>
<node CREATED="1700000000000" ID="ID_1000000002" MODIFIED="1700000000000" POSITION="right" TEXT="Packing">
<icon BUILTIN="list"/>
<node CREATED="1700000000000" ID="ID_1000000003" MODIFIED="1700000000000" TEXT="Clothes">
<node CREATED="1700000000000" ID="ID_1000000004" MODIFIED="1700000000000" TEXT="Rain jacket"/>
<node CREATED="1700000000000" ID="ID_1000000005" MODIFIED="1700000000000" TEXT="Hiking boots">
<icon BUILTIN="button_ok"/>
</node>
</node>
<node CREATED="1700000000000" ID="ID_1000000006" MODIFIED="1700000000000" TEXT="Documents">
<node CREATED="1700000000000" ID="ID_1000000007" MODIFIED="1700000000000" TEXT="ID card"/>
<node CREATED="1700000000000" ID="ID_1000000008" MODIFIED="1700000000000" TEXT="Train tickets&#xa;(printed + on phone)"/>
</node>
</node>
<node COLOR="#338800" CREATED="1700000000000" FOLDED="true" ID="ID_1000000009" MODIFIED="1700000000000" POSITION="right" TEXT="Food">
<edge COLOR="#338800"/>
<node CREATED="1700000000000" ID="ID_1000000010" MODIFIED="1700000000000" TEXT="Breakfast at the station"/>
<node CREATED="1700000000000" ID="ID_1000000011" MODIFIED="1700000000000" TEXT="Picnic lunch"/>
<node CREATED="1700000000000" ID="ID_1000000012" MODIFIED="1700000000000" TEXT="Book a table for Saturday">
<icon BUILTIN="messagebox_warning"/>
</node>
</node>
<node CREATED="1700000000000" ID="ID_1000000013" MODIFIED="1700000000000" POSITION="left" STYLE="bubble" TEXT="Places to see">
<icon BUILTIN="idea"/>
<node CREATED="1700000000000" ID="ID_1000000014" LINK="https://en.wikipedia.org/wiki/National_park" MODIFIED="1700000000000" TEXT="National park">
<richcontent TYPE="NOTE"><html>
  <head>

  </head>
  <body>
    <p>
      Opens at 8:00. Parking is scarce on weekends, take the early bus.
    </p>
  </body>
</html>
</richcontent>
</node>
<node CREATED="1700000000000" ID="ID_1000000015" MODIFIED="1700000000000">
<richcontent TYPE="NODE"><html>
  <head>

  </head>
  <body>
    <p>
      Old town <b>market</b>
    </p>
    <p>
      Sunday mornings only
    </p>
  </body>
</html>
</richcontent>
</node>
<node BACKGROUND_COLOR="#ffffcc" CREATED="1700000000000" ID="ID_1000000016" MODIFIED="1700000000000" TEXT="Lighthouse walk">
<font ITALIC="true" NAME="SansSerif" SIZE="12"/>
</node>
</node>
<node CREATED="1700000000000" ID="ID_1000000017" MODIFIED="1700000000000" POSITION="left" TEXT="Budget">
<icon BUILTIN="full-1"/>
<node CREATED="1700000000000" ID="ID_1000000018" MODIFIED="1700000000000" TEXT="Transport: 60"/>
<node CREATED="1700000000000" ID="ID_1000000019" MODIFIED="1700000000000" TEXT="Hotel: 180"/>
<node CREATED="1700000000000" ID="ID_1000000020" MODIFIED="1700000000000" TEXT="Food &amp; extras: 100"/>
</node>
</node>
</map>
`;

  const now = () => Math.floor(Date.now() / 1000);
  let state;
  try { state = JSON.parse(localStorage.getItem(KEY)); } catch (e) { state = null; }
  if (!state || !Array.isArray(state.maps)) {
    state = { user: null, next: 2, maps: [{ id: 1, name: 'Weekend trip (sample)', xml: SAMPLE, version: 1, created_at: now(), updated_at: now() }] };
  }
  const persist = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* storage full or disabled */ } };
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const summary = (m) => ({ id: m.id, name: m.name, version: m.version, created_at: m.created_at, updated_at: m.updated_at, size: m.xml.length });
  const find = (id) => state.maps.find(m => m.id === +id);
  // Same repair as fixSurrogateRefs in app.js: FreeMind escapes emoji as two surrogate halves.
  const HI = '&#(?:x0*[dD][89abAB][0-9a-fA-F]{2}|0*(?:5529[6-9]|55[3-9][0-9]{2}|56[0-2][0-9]{2}|563[01][0-9]));';
  const LO = '&#(?:x0*[dD][c-fC-F][0-9a-fA-F]{2}|0*(?:5632[0-9]|563[3-9][0-9]|56[4-9][0-9]{2}|57[0-2][0-9]{2}|573[0-3][0-9]|5734[0-3]));';
  const SURR = new RegExp(`(${HI})(${LO})|${HI}|${LO}`, 'g');
  const refVal = (r) => { const b = r.slice(2, -1); return b[0] === 'x' ? parseInt(b.slice(1), 16) : parseInt(b, 10); };
  const fixSurrogates = (xml) => xml.replace(SURR, (m, hi, lo) => hi ? String.fromCharCode(refVal(hi), refVal(lo)) : '�');
  const validate = (xml) => {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return 'Not valid XML';
    if (doc.documentElement.localName !== 'map') return 'Not a FreeMind map: root element must be <map>';
    return null;
  };

  window.fetch = async function (path, opts) {
    opts = opts || {};
    const method = (opts.method || 'GET').toUpperCase();
    const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body;
    const m = path.match(/^\/api\/maps\/(\d+)(\/download)?$/);

    if (path === '/api/config') return json(200, { registration: true });
    if (path === '/api/register' || path === '/api/login') {
      if (!body.username || !body.password) return json(400, { detail: 'Enter a username and a password' });
      state.user = body.username; persist();
      return json(200, { username: body.username });
    }
    if (path === '/api/logout') { state.user = null; persist(); return json(200, { ok: true }); }
    if (!state.user) return json(401, { detail: 'Not logged in' });
    if (path === '/api/me') return json(200, { id: 1, username: state.user });
    if (path === '/api/maps' && method === 'GET') {
      return json(200, state.maps.slice().sort((a, b) => b.updated_at - a.updated_at).map(summary));
    }
    if (path === '/api/maps' && method === 'POST') {
      const name = (body.name || '').trim() || 'New map';
      const ms = Date.now();
      const xml = body.xml ? fixSurrogates(body.xml) : `<map version="1.0.1">\n<node CREATED="${ms}" ID="ID_${String(Math.floor(Math.random() * 1e10)).padStart(10, '0')}" MODIFIED="${ms}" TEXT="${name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')}"/>\n</map>\n`;
      const err = validate(xml); if (err) return json(400, { detail: err });
      const map = { id: state.next++, name, xml, version: 1, created_at: now(), updated_at: now() };
      state.maps.push(map); persist();
      return json(201, summary(map));
    }
    if (path === '/api/maps/upload') {
      const file = body.get('file');
      const xml = fixSurrogates(await file.text());
      const err = validate(xml); if (err) return json(400, { detail: err });
      const map = { id: state.next++, name: file.name.replace(/\.[^.]+$/, '') || 'map', xml, version: 1, created_at: now(), updated_at: now() };
      state.maps.push(map); persist();
      return json(201, summary(map));
    }
    if (m) {
      const map = find(m[1]);
      if (!map) return json(404, { detail: 'Map not found' });
      if (method === 'GET') return json(200, Object.assign(summary(map), { xml: map.xml }));
      if (method === 'PUT') {
        const xml = fixSurrogates(body.xml);
        const err = validate(xml); if (err) return json(400, { detail: err });
        if (body.version !== map.version && !body.force) return json(409, { detail: 'The map was changed on another device', server_version: map.version, updated_at: map.updated_at });
        map.xml = xml; map.version++; map.updated_at = now(); persist();
        return json(200, { id: map.id, version: map.version, updated_at: map.updated_at });
      }
      if (method === 'PATCH') { map.name = (body.name || '').trim() || map.name; persist(); return json(200, { id: map.id, name: map.name }); }
      if (method === 'DELETE') { state.maps = state.maps.filter(x => x !== map); persist(); return json(200, { ok: true }); }
    }
    return json(404, { detail: 'Demo mode: unknown route ' + method + ' ' + path });
  };

  // Downloads cannot go through a URL in demo mode: build the file in the browser instead.
  window.__demoDownload = function (id) {
    const map = find(id); if (!map) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([map.xml], { type: 'application/xml' }));
    a.download = map.name.replace(/[^A-Za-z0-9 _.-]+/g, '_') + '.mm';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  document.addEventListener('DOMContentLoaded', () => {
    const b = document.createElement('div');
    b.textContent = 'Demo mode: any login works, maps are kept in this browser only.';
    b.style.cssText = 'position:fixed;top:58px;right:8px;z-index:99;background:#fbbf24;color:#111;font:11px system-ui;padding:3px 10px;border-radius:999px;opacity:.9;pointer-events:none;';
    document.body.appendChild(b);
  });
})();
