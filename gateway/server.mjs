// Moondump gateway: the sign-in door in front of FileBrowser Quantum.
// Accounts and invite links: auth.mjs (invite-only accounts in Moondump's own SQLite database).
// A signed-in visitor is passed through to FileBrowser with X-Moondump-User / X-Moondump-Role headers
// (FileBrowser's proxy sign-in). Anyone else only gets the sign-in page and public share links.
// Gateway's own pages and API live under /_md/ so they never collide with FileBrowser's /api and /login.
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readdir } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as auth from './auth.mjs';
import * as swipe from './swipe.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5180);
const FB = new URL(process.env.FILEBROWSER_URL || 'http://127.0.0.1:8085');
const DB = process.env.MOONDUMP_DB || join(root, 'data', 'moondump.db');
const OLD_HOSTS = new Set(String(process.env.OLD_HOSTS || '').toLowerCase().split(',').map((h) => h.trim()).filter(Boolean));
const USER_H = 'x-moondump-user', ROLE_H = 'x-moondump-role';
const HOME_DIR = process.env.MD_HOME_DIR || '/srv/moondump/home';
auth.openDb(DB);

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
swipe.init(DB, log);
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml' };
function send(res, code, body, headers = {}) {
  const json = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}
async function readJson(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e6) throw Object.assign(new Error('too big'), { status: 413 }); }
  try { return s ? JSON.parse(s) : {}; } catch { throw Object.assign(new Error('bad JSON'), { status: 400 }); }
}
function serveFile(req, res, path, cache = 'no-cache') {
  return stat(path).then((st) => {
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': cache });
    if (req.method === 'HEAD') return res.end();
    createReadStream(path).pipe(res);
  }, () => send(res, 404, 'not found'));
}

// FileBrowser hands out its own sign-in token (cookie filebrowser_quantum_jwt), and that token WINS over the
// proxy header: a browser still holding person A's token would act as A after person B signs in. So the
// gateway is the only judge of who someone is: FileBrowser's token never reaches the browser, and anything
// that looks like one is removed from requests. FileBrowser then decides from the X-Moondump-User header alone.
const FB_COOKIE = /^(filebrowser_quantum_jwt|auth|moondump)$/;
const clearFb = ['filebrowser_quantum_jwt=; Path=/; Max-Age=0', 'auth=; Path=/; Max-Age=0'];
function upstreamHeaders(req, who) {
  const h = { ...req.headers };
  delete h[USER_H]; delete h[ROLE_H]; delete h.authorization; delete h['x-auth']; // never trust these from outside
  if (h.cookie) {
    const kept = h.cookie.split(/;\s*/).filter((c) => !FB_COOKIE.test(c.split('=')[0].trim()));
    if (kept.length) h.cookie = kept.join('; '); else delete h.cookie;
  }
  if (who) { h[USER_H] = who.name; h[ROLE_H] = who.admin ? 'admin' : 'user'; }
  // the visitor's Host is kept: FileBrowser builds share links from it
  return h;
}
const cleanUrl = (raw) => { // drop ?auth=<token> too
  const u = new URL(raw, 'http://x');
  if (!u.searchParams.has('auth')) return raw;
  u.searchParams.delete('auth');
  return u.pathname + u.search;
};
function responseHeaders(h) {
  const out = { ...h };
  if (out['set-cookie']) {
    out['set-cookie'] = out['set-cookie'].filter((c) => !FB_COOKIE.test(c.split('=')[0].trim()));
    if (!out['set-cookie'].length) delete out['set-cookie'];
  }
  return out;
}

// Pass a request on to FileBrowser. who = { name, admin } or null (public share pages only).
// FileBrowser's HTML pages get Moondump's script (moondump/moondump.js: File actions button in the header).
// The script's address carries its file time (?v=...): Cloudflare and phones cache .js files for hours no matter
// what the gateway says, so a new version must have a new address to arrive at once.
let injectCache = { at: 0, tag: '' };
async function injectTag() {
  if (Date.now() - injectCache.at < 5000) return injectCache.tag;
  const v = await stat(join(root, '..', 'theme', 'moondump.js')).then((st) => Math.floor(st.mtimeMs).toString(36), () => '0');
  injectCache = { at: Date.now(), tag: `<script src="/_md/moondump.js?v=${v}" defer></script>` };
  return injectCache.tag;
}
// Uploads and failures are logged (path without the query, which holds file names) to debug uploads.
function track(req, res, who) {
  const t0 = Date.now(), p = req.url.split('?')[0], up = req.method !== 'GET' && req.method !== 'HEAD';
  let bytes = 0;
  if (up) req.on('data', (c) => (bytes += c.length));
  const line = (what) => `${who?.name || 'anon'} ${req.method} ${p} ${what} in=${(bytes / 1048576).toFixed(1)}MB ${((Date.now() - t0) / 1000).toFixed(1)}s` +
    (req.headers['x-file-total-size'] ? ` total=${(req.headers['x-file-total-size'] / 1048576).toFixed(1)}MB chunkAt=${req.headers['x-file-chunk-offset'] ?? '-'}` : '');
  res.on('finish', () => { if (res.statusCode >= 400 || (up && p.startsWith('/api/resources'))) log(line(`-> ${res.statusCode}`)); });
  res.on('close', () => { if (!res.writableFinished) log(line('-> connection closed early')); });
}
function proxy(req, res, who) {
  track(req, res, who);
  const headers = upstreamHeaders(req, who);
  const page = req.method === 'GET' && /text\/html/.test(req.headers.accept || '');
  if (page) headers['accept-encoding'] = 'identity'; // so the HTML can be edited
  const up = http.request({ host: FB.hostname, port: FB.port, method: req.method, path: cleanUrl(req.url), headers }, (r) => {
    const out = responseHeaders(r.headers);
    if (page && /text\/html/.test(r.headers['content-type'] || '') && !r.headers['content-encoding']) {
      const parts = [];
      r.on('data', (c) => parts.push(c));
      r.on('end', async () => {
        const INJECT = await injectTag();
        let html = Buffer.concat(parts).toString('utf8');
        html = html.includes('</body>') ? html.replace('</body>', INJECT + '</body>') : html + INJECT;
        delete out['content-length'];
        res.writeHead(r.statusCode, { ...out, 'content-length': Buffer.byteLength(html) });
        res.end(html);
      });
      r.on('error', () => res.destroy());
      return;
    }
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('error', (e) => { log(`FileBrowser unreachable: ${e.message}`); if (!res.headersSent) send(res, 502, 'Moondump files are restarting. Try again in a moment.'); else res.destroy(); });
  req.pipe(up);
}

// A small request to FileBrowser as someone (for the admin set-up below).
function fbCall(who, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: FB.hostname, port: FB.port, method, path, headers: {
      [USER_H]: who.name, [ROLE_H]: who.admin ? 'admin' : 'user', host: FB.host,
      ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => {
        if (res.statusCode >= 300) return reject(new Error(`FileBrowser ${method} ${path}: ${res.statusCode} ${s.slice(0, 200)}`));
        try { resolve(s ? JSON.parse(s) : null); } catch { resolve(s); }
      });
    });
    r.on('error', reject);
    r.end(data);
  });
}
// FileBrowser makes an admin from the role header, but the admin also needs Home at "/" (all folders)
// and share links: make sure once per start.
const ADMIN_SOURCES = (process.env.ADMIN_SOURCES || 'Home').split(',');
const adminReady = new Set();
async function ensureAdmin(who) {
  if (!who.admin || adminReady.has(who.name)) return;
  const me = await fbCall(who, 'GET', `/api/users?username=${encodeURIComponent(who.name)}`); // also creates the user
  const have = new Set((me.scopes || []).map((s) => s.name));
  if (ADMIN_SOURCES.every((s) => have.has(s)) && have.size === ADMIN_SOURCES.length && me.permissions?.share) { adminReady.add(who.name); return; }
  const all = { view: true, download: true, modify: true, delete: true, create: true };
  await fbCall(who, 'PATCH', `/api/users?username=${encodeURIComponent(who.name)}`, { which: ['scopes', 'permissions'], data: {
    permissions: { ...me.permissions, admin: true, share: true },
    scopes: ADMIN_SOURCES.map((name) => ({ name, scope: '/', permissions: all })) } });
  log(`FileBrowser: gave admin ${who.name} the sources ${ADMIN_SOURCES.join(', ')} and share links`);
  adminReady.add(who.name);
}

// Things anyone may open: the sign-in page's icons, and FileBrowser's public share links + the static
// files those pages need. Share links only exist when the admin makes one.
const PUBLIC_FB = /^\/public\/(static|share|api)\//;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'bad path'); }
  try {
    // an old address of the site (OLD_HOSTS, comma separated) forwards to PUBLIC_URL, same path
    if (OLD_HOSTS.has(String(req.headers.host || '').toLowerCase()) && auth.PUBLIC_URL) {
      res.writeHead(301, { Location: auth.PUBLIC_URL + req.url, 'Cache-Control': 'no-store' }).end(); return;
    }
    // through the Cloudflare tunnel, only https
    if (auth.viaTunnel(req) && req.headers['cf-connecting-ip'] && !auth.isHttps(req)) {
      res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` }).end(); return;
    }
    if (/^\/_md\/(icon\.svg|icon\.png|favicon\.png|moondump\.css|moondump\.js)$/.test(path)) return serveFile(req, res, join(root, '..', 'theme', path.slice(5)), path.endsWith('.js') ? (url.searchParams.get('v') ? 'public, max-age=31536000, immutable' : 'no-cache') : 'max-age=86400');
    if (/^\/apple-touch-icon(-precomposed)?\.png$/.test(path)) return serveFile(req, res, join(root, '..', 'theme', 'icon.png'), 'max-age=86400');

    // signing in and invite links (auth.mjs limits wrong guesses); its routes are /api/... so strip /_md
    if (path.startsWith('/_md/api/')) {
      const p = path.slice(4);
      if (p === '/api/auth/login' || p === '/api/auth/invite') res.setHeader('Set-Cookie', clearFb);
      let rj = readJson;
      // A new account gets the Home folder with its name. If a folder with that name already exists (one of the
      // admin's own folders, or a removed person's), refuse the name, or the newcomer would get that folder.
      if (p === '/api/auth/invite' && req.method === 'POST') {
        const b = await readJson(req).catch(() => ({}));
        const want = String(b.name || '').trim().toLowerCase();
        if (want) {
          const taken = await readdir(HOME_DIR).then((l) => l.some((n) => n.toLowerCase() === want), () => false);
          if (taken) return send(res, 409, { error: 'That username is taken. Pick another.' });
        }
        rj = async () => b;
      }
      if (await auth.publicRoutes(req, res, p, { send, readJson: rj, log })) return;
    }
    if (path === '/login' || path === '/_md/login') return serveFile(req, res, join(root, 'login.html'));
    if (path === '/_md/logout') {
      auth.endSession(req);
      res.writeHead(302, { Location: '/login', 'Set-Cookie': ['moondump=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict', ...clearFb], 'Cache-Control': 'no-store' }).end();
      return;
    }

    const ctx = auth.contextOf(req, false);
    if (!ctx) {
      if (PUBLIC_FB.test(path)) return proxy(req, res, null);
      if (path.startsWith('/api/') || path.startsWith('/_md/api/')) return log(`401 signed-out ${req.method} ${path} cookie=${auth.tokenOf(req) ? 'stale' : 'none'}`), send(res, 401, { error: 'Signed out. Reload the page to sign in again.' });
      return send(res, 302, '', { Location: '/login' });
    }
    // a cross-site page must not be able to change anything here
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin) {
      let oh = null; try { oh = new URL(req.headers.origin).host; } catch {}
      if (oh !== req.headers.host) { log(`refused cross-site ${req.method} ${path} origin=${req.headers.origin} host=${req.headers.host}`); return send(res, 403, { error: 'forbidden' }); }
    }
    // swipe clean (swipe.mjs): its page, the photo/video files and /_md/api/swipe/...
    if (path === '/_md/swipe') return serveFile(req, res, join(root, 'swipe.html'));
    if (await swipe.routes(req, res, path, url, ctx, { send, readJson })) return;
    if (path.startsWith('/_md/api/')) {
      if (await auth.accountRoutes(req, res, path.slice(4), ctx, { send, readJson, log })) return;
      return send(res, 404, { error: 'not found' });
    }
    if (path === '/_md/people') return serveFile(req, res, join(root, 'people.html'));
    // FileBrowser's own "Sign out" button: end the Moondump session, then go to the sign-in page
    if (path === '/api/auth/logout') {
      auth.endSession(req);
      return send(res, 200, { logoutUrl: '/login' }, { 'Set-Cookie': ['moondump=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict', ...clearFb] });
    }
    // the site (and the home-screen app, start_url "/") opens on Swipe; Files is at /files/
    if (path === '/' && req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) return send(res, 302, '', { Location: '/_md/swipe' });
    const who = { name: ctx.user.name, admin: ctx.user.admin };
    await ensureAdmin(who).catch((e) => log(`admin set-up: ${e.message}`));
    return proxy(req, res, who);
  } catch (e) {
    if (!res.headersSent) send(res, !e.status ? 500 : e.status < 500 ? e.status : 502, { error: e.message });
    else res.destroy();
    if (!e.status || e.status >= 500) log(`${req.method} ${path}: ${e.message}`);
  }
});

// FileBrowser may use websockets for live updates: pass those through too, signed-in only.
server.on('upgrade', (req, sock, head) => {
  const ctx = auth.contextOf(req, false);
  if (!ctx) return sock.destroy();
  const headers = upstreamHeaders(req, { name: ctx.user.name, admin: ctx.user.admin });
  const up = http.request({ host: FB.hostname, port: FB.port, method: req.method, path: cleanUrl(req.url), headers });
  up.on('upgrade', (r, upSock, upHead) => {
    sock.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
    if (upHead?.length) sock.write(upHead);
    if (head?.length) upSock.write(head);
    upSock.pipe(sock).pipe(upSock);
    upSock.on('error', () => sock.destroy()); sock.on('error', () => upSock.destroy());
  });
  up.on('response', () => sock.destroy());
  up.on('error', () => sock.destroy());
  up.end();
});

server.listen(PORT, '127.0.0.1', () => {
  log(`Moondump gateway on http://127.0.0.1:${PORT}/ -> FileBrowser ${FB.href}`);
  log(`accounts: ${DB} (${auth.userCount()} people)`);
  const setup = auth.setupLink();
  if (setup) log(`No accounts yet. Make the admin account: ${auth.PUBLIC_URL || 'http://127.0.0.1:' + PORT}/login?invite=${setup}`);
});
