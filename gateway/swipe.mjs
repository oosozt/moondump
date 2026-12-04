// Swipe clean: random photos/videos from the signed-in person's own files; swipe left = move to Trash,
// right = keep (never shown again). Trash is a normal "Trash" folder in each person's space, emptied
// automatically 30 days after something lands in it. Works on the disk directly, so it checks every path
// itself: a person only ever reaches their own Home/<name> folder; the admin reaches Cloud and all of Home.
import { DatabaseSync } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { readdir, stat, lstat, rename, mkdir, rm, realpath, access, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, extname, dirname, basename, sep, resolve } from 'node:path';

const BASES = {
  Home: resolve(process.env.MD_HOME_DIR || '/srv/moondump/home'),
  // optional second, admin-only source (FileBrowser source named "Cloud")
  ...(process.env.MD_CLOUD_DIR ? { Cloud: resolve(process.env.MD_CLOUD_DIR) } : {}),
};
const TRASH = 'Trash';
const TRASH_DAYS = Number(process.env.MD_TRASH_DAYS || 30);
const DAY = 86400e3;
const IMG = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif', '.bmp']);
const VID = new Set(['.mov', '.mp4', '.m4v', '.webm', '.mkv', '.3gp', '.avi']);
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif', '.bmp': 'image/bmp',
  // .mov/.m4v as mp4: Chrome/Edge then play the (H.264/HEVC) iPhone videos; Safari plays them either way
  '.mov': 'video/mp4', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp', '.avi': 'video/x-msvideo' };
const kindOf = (name) => { const e = extname(name).toLowerCase(); return IMG.has(e) ? 'photo' : VID.has(e) ? 'video' : null; };

let db, log = console.log;
const one = (q, ...a) => db.prepare(q).get(...a), all = (q, ...a) => db.prepare(q).all(...a), run = (q, ...a) => db.prepare(q).run(...a);
export function init(file, logger) {
  if (logger) log = logger;
  db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS swipe_keep (user_id INTEGER NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, id));
    CREATE TABLE IF NOT EXISTS swipe_trash (tid INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, orig TEXT NOT NULL,
      tpath TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, kind TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS swipe_fav (user_id INTEGER NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, id));
    -- the folders a person made with "+" in Swipe: only these show in the folder row
    CREATE TABLE IF NOT EXISTS swipe_folders (user_id INTEGER NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, id));`);
  // folders are known by a hidden ID file inside them (uid), so renaming one in Files keeps it
  if (!all('PRAGMA table_info(swipe_folders)').some((c) => c.name === 'uid')) db.exec('ALTER TABLE swipe_folders ADD COLUMN uid TEXT');
  sweep().catch((e) => log(`trash sweep: ${e.message}`));
  setInterval(() => sweep().catch((e) => log(`trash sweep: ${e.message}`)), 3600e3).unref();
}

/* ---------- ids, spaces and who may touch what ----------
   id = "<Source>/<relative path>", e.g. "Cloud/Trips/a.mov" or "Home/friend/b.jpg".
   space = where a file's Trash lives: "Cloud", "Home/<name>" (or "Home" for files right at Home's root). */
const userHome = (ctx) => `Home/${ctx.user.name}`;
function allowed(ctx, id) {
  if (ctx.user.admin) return id.startsWith('Cloud/') || id.startsWith('Home/');
  return id.startsWith(userHome(ctx) + '/');
}
// Invited people's folders are Home/<their name>; everything else in Home (the admin's own folders like
// e.g. "Phone Photos", files at the top) belongs to the admin, whose Trash is Home/Trash.
const people = () => all('SELECT name FROM users WHERE admin = 0').map((r) => r.name);
function personDir(first) { const f = String(first).toLowerCase(); return people().find((n) => n.toLowerCase() === f) || null; }
function spaceOf(id) {
  const [src, first, ...rest] = id.split('/');
  if (src === 'Cloud') return 'Cloud';
  return rest.length && personDir(first) ? `Home/${first}` : 'Home';
}
function absOf(id) { // "Home/x/y.jpg" -> absolute path inside its base, or null
  const i = id.indexOf('/'); if (i < 1) return null;
  const base = BASES[id.slice(0, i)]; if (!base) return null;
  const rel = id.slice(i + 1);
  if (!rel || rel.split('/').some((s) => !s || s === '.' || s === '..') || rel.includes('\0') || rel.includes('\\')) return null;
  const abs = resolve(base, rel);
  return abs.startsWith(base + sep) ? abs : null;
}
const absSpace = (space) => space === 'Cloud' ? (BASES.Cloud || '/nonexistent') : space === 'Home' ? BASES.Home : join(BASES.Home, space.slice(5));
const inTrash = (id) => { const s = spaceOf(id); return id.startsWith(s + '/' + TRASH + '/'); };
// symlinks must not lead outside the base
async function realInside(abs, id) {
  const base = BASES[id.split('/')[0]];
  try { const r = await realpath(abs); return r === base || r.startsWith(base + sep) ? r : null; } catch { return null; }
}
async function check(ctx, id) {
  if (typeof id !== 'string' || !allowed(ctx, id)) throw Object.assign(new Error('Not yours'), { status: 403 });
  const abs = absOf(id);
  if (!abs || !(await realInside(abs, id))) throw Object.assign(new Error('Not found'), { status: 404 });
  return abs;
}

/* ---------- finding the photos and videos ---------- */
const cache = new Map(); // user id -> { at, files: [{id, size, mtime, kind}] }
async function walk(base, src, relDir, depth, out, skipTrashAt) {
  if (depth > 25 || out.length > 200000) return;
  let ents; try { ents = await readdir(join(base, relDir), { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.')) continue;
    const rel = relDir ? `${relDir}/${e.name}` : e.name;
    if (e.isDirectory()) { if (skipTrashAt.has(rel)) continue; await walk(base, src, rel, depth + 1, out, skipTrashAt); continue; }
    if (!e.isFile()) continue; // symlinks and others are skipped
    const kind = kindOf(e.name); if (!kind) continue;
    try { const st = await stat(join(base, rel)); out.push({ id: `${src}/${rel}`, size: st.size, mtime: st.mtimeMs, kind }); } catch {}
  }
}
async function filesOf(ctx, fresh) {
  const c = cache.get(ctx.user.id);
  if (c && !fresh && Date.now() - c.at < 60e3) return c.files;
  const out = [];
  if (ctx.user.admin) {
    if (BASES.Cloud) await walk(BASES.Cloud, 'Cloud', '', 0, out, new Set([TRASH]));
    let homes = []; try { homes = (await readdir(BASES.Home, { withFileTypes: true })).filter((d) => d.isDirectory() && personDir(d.name)).map((d) => `${d.name}/${TRASH}`); } catch {}
    await walk(BASES.Home, 'Home', '', 0, out, new Set([TRASH, ...homes]));
  } else {
    const me = ctx.user.name;
    await walk(BASES.Home, 'Home', me, 1, out, new Set([`${me}/${TRASH}`]));
  }
  cache.set(ctx.user.id, { at: Date.now(), files: out });
  return out;
}
const forget = (ctx) => cache.delete(ctx.user.id);

/* ---------- moving to and from Trash ---------- */
async function freeName(dir, name) {
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 10000; n++) {
    const cand = n === 1 ? name : `${stem} (${n})${ext}`;
    try { await access(join(dir, cand)); } catch { return cand; }
  }
  throw new Error('Too many files with that name');
}
async function toTrash(ctx, id) {
  const abs = await check(ctx, id);
  if (inTrash(id)) throw Object.assign(new Error('Already in Trash'), { status: 400 });
  const st = await lstat(abs);
  if (!st.isFile()) throw Object.assign(new Error('Not a file'), { status: 400 });
  const space = spaceOf(id), tdir = join(absSpace(space), TRASH);
  await mkdir(tdir, { recursive: true });
  const name = await freeName(tdir, basename(abs));
  await rename(abs, join(tdir, name));
  const tpath = `${space}/${TRASH}/${name}`;
  renamed(id, tpath);
  const tid = Number(run('INSERT INTO swipe_trash (user_id, orig, tpath, size, kind, at) VALUES (?, ?, ?, ?, ?, ?)', ctx.user.id, id, tpath, st.size, kindOf(name), Date.now()).lastInsertRowid);
  forget(ctx);
  return { tid, size: st.size };
}
async function restore(ctx, tid) {
  const r = one('SELECT * FROM swipe_trash WHERE tid = ?', Number(tid));
  if (!r || !allowed(ctx, r.tpath)) throw Object.assign(new Error('Not in Trash any more'), { status: 404 });
  const from = await check(ctx, r.tpath);
  const to = absOf(r.orig);
  if (!to || !allowed(ctx, r.orig)) throw Object.assign(new Error('Cannot restore there'), { status: 400 });
  await mkdir(dirname(to), { recursive: true });
  if (!(await realInside(dirname(to), r.orig))) throw Object.assign(new Error('Cannot restore there'), { status: 400 });
  const name = await freeName(dirname(to), basename(to));
  await rename(from, join(dirname(to), name));
  run('DELETE FROM swipe_trash WHERE tid = ?', r.tid);
  forget(ctx);
  const back = `${r.orig.slice(0, r.orig.lastIndexOf('/'))}/${name}`;
  renamed(r.tpath, back);
  return { id: back };
}
// The Trash folders this person owns: the admin's include Cloud's and everyone's in Home.
async function trashSpaces(ctx) {
  if (!ctx.user.admin) return [userHome(ctx)];
  const s = BASES.Cloud ? ['Cloud', 'Home'] : ['Home'];
  try { for (const d of await readdir(BASES.Home, { withFileTypes: true })) if (d.isDirectory() && personDir(d.name)) s.push(`Home/${d.name}`); } catch {}
  return s;
}
// What is in those Trash folders, swiped or put there by hand (then the time it moved in: its ctime).
async function trashList(ctx) {
  const out = [];
  for (const space of await trashSpaces(ctx)) {
    const tdir = join(absSpace(space), TRASH);
    let ents; try { ents = await readdir(tdir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const tpath = `${space}/${TRASH}/${e.name}`;
      let st; try { st = await lstat(join(tdir, e.name)); } catch { continue; }
      const r = one('SELECT tid, orig, at FROM swipe_trash WHERE tpath = ?', tpath);
      const at = r?.at || st.ctimeMs;
      out.push({ tid: r?.tid || null, id: tpath, name: e.name, from: r?.orig || null, size: st.isFile() ? st.size : 0, dir: e.isDirectory(),
        kind: kindOf(e.name), at, deletesAt: at + TRASH_DAYS * DAY });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}
async function emptyTrash(ctx, olderThan = 0) {
  let n = 0, bytes = 0;
  for (const t of await trashList(ctx)) {
    if (olderThan && t.at > olderThan) continue;
    const abs = absOf(t.id);
    // the Trash folder itself must really be inside the base; rm never follows symlinks, so a link in Trash
    // only removes the link, not what it points to
    if (!abs || !(await realInside(dirname(abs), t.id))) continue;
    await rm(abs, { recursive: true, force: true });
    run('DELETE FROM swipe_trash WHERE tpath = ?', t.id);
    n++; bytes += t.size;
  }
  if (n) forget(ctx);
  return { n, bytes };
}
// Hourly: empty everything that has been in a Trash folder for 30 days (an admin view covers every space).
async function sweep() {
  const r = await emptyTrash({ user: { id: -1, name: '', admin: true } }, Date.now() - TRASH_DAYS * DAY);
  for (const x of all('SELECT tid, tpath FROM swipe_trash')) { const a = absOf(x.tpath); if (!a || !(await lstat(a).catch(() => null))) run('DELETE FROM swipe_trash WHERE tid = ?', x.tid); }
  if (r.n) log(`Trash: deleted ${r.n} item(s) older than ${TRASH_DAYS} days (${(r.bytes / 1073741824).toFixed(2)} GB)`);
}

// a file moved: its star and "keep" follow it (every person's, since the admin can move others' files)
function renamed(from, to) {
  run('UPDATE OR REPLACE swipe_fav SET id = ? WHERE id = ?', to, from);
  run('UPDATE OR REPLACE swipe_keep SET id = ? WHERE id = ?', to, from);
}

/* ---------- folders to sort into: the ones the person made with "+" in Swipe ----------
   They live at the top of the person's space (admin: top of Home; invited person: Home/<name>). Other folders
   are left out of the row; a folder renamed or deleted in Files drops out too. */
const myRoot = (ctx) => ctx.user.admin ? 'Home' : userHome(ctx);
const MARK = '.moondump-folder'; // hidden file in each Swipe folder: {"uid": "..."}; it travels with the folder
const readMark = (absDir) => readFile(join(absDir, MARK), 'utf8').then((t) => JSON.parse(t).uid || null, () => null);
const writeMark = (absDir, uid) => writeFile(join(absDir, MARK), JSON.stringify({ uid, note: 'Moondump Swipe folder ID: keep this file so the folder stays in Swipe after a rename' }));
// a path prefix changed (folder renamed): everything remembered under it follows (stars, keeps, Trash restore spots)
function prefixMoved(from, to) {
  const n = from.length + 1, f = from + '/';
  for (const t of ['swipe_keep', 'swipe_fav'])
    run(`UPDATE OR REPLACE ${t} SET id = ? || substr(id, ?) WHERE substr(id, 1, ?) = ?`, to + '/', n + 1, n, f);
  run('UPDATE swipe_trash SET orig = ? || substr(orig, ?) WHERE substr(orig, 1, ?) = ?', to + '/', n + 1, n, f);
}
// Match the person's Swipe folders to what is on disk now, by uid; follow renames. Returns [{ id, abs }].
async function syncFolders(ctx) {
  const root = myRoot(ctx), rootAbs = absSpace(root);
  const rows = all('SELECT id, uid FROM swipe_folders WHERE user_id = ?', ctx.user.id);
  if (!rows.length) return [];
  let ents = []; try { ents = await readdir(rootAbs, { withFileTypes: true }); } catch { return []; }
  const onDisk = new Map(); // uid -> id
  const names = new Set();
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === TRASH) continue;
    names.add(e.name);
    const uid = await readMark(join(rootAbs, e.name));
    if (uid && !onDisk.has(uid)) onDisk.set(uid, `${root}/${e.name}`);
  }
  const out = [];
  for (const r of rows) {
    let uid = r.uid, id = r.id;
    if (!uid) { // made before folder IDs existed: give it one if it is still there under its name
      if (!names.has(id.slice(root.length + 1))) continue;
      uid = randomUUID();
      try { await writeMark(join(rootAbs, id.slice(root.length + 1)), uid); } catch { continue; }
      run('UPDATE swipe_folders SET uid = ? WHERE user_id = ? AND id = ?', uid, ctx.user.id, id);
      onDisk.set(uid, id);
    }
    const now = onDisk.get(uid);
    if (!now) continue; // deleted (or its ID file was removed)
    if (now !== id) {
      prefixMoved(id, now);
      run('UPDATE OR REPLACE swipe_folders SET id = ? WHERE user_id = ? AND uid = ?', now, ctx.user.id, uid);
      log(`Swipe folder renamed: ${id} -> ${now}`);
      forget(ctx);
    }
    out.push({ id: now, abs: join(rootAbs, now.slice(root.length + 1)) });
  }
  return out;
}
async function places(ctx) {
  const root = myRoot(ctx), abs = absOf(root + '/x') ? dirname(absOf(root + '/x')) : null;
  if (!abs) return [];
  await mkdir(abs, { recursive: true }).catch(() => {});
  let ents = []; try { ents = await readdir(abs, { withFileTypes: true }); } catch {}
  const mine = new Set((await syncFolders(ctx)).map((f) => f.id));
  const files = await filesOf(ctx);
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === TRASH) continue;
    if (ctx.user.admin && personDir(e.name)) continue;
    const id = `${root}/${e.name}`;
    if (!mine.has(id)) continue;
    let st; try { st = await stat(join(abs, e.name)); } catch { continue; }
    const inside = files.filter((f) => f.id.startsWith(id + '/'));
    const cover = inside.filter((f) => f.kind === 'photo').sort((a, b) => b.mtime - a.mtime)[0] || inside.sort((a, b) => b.mtime - a.mtime)[0];
    out.push({ id, name: e.name, n: inside.length, cover: cover ? { id: cover.id, kind: cover.kind } : null, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime); // last used first: moving a file in updates the folder's time
}
function cleanFolderName(n) {
  n = String(n || '').normalize('NFC').replace(/[\u0000-\u001f]/g, '').trim();
  if (!n || n.length > 60 || /[\\/:*?"<>|]/.test(n) || n === '.' || n === '..' || n.startsWith('.') || n.toLowerCase() === TRASH.toLowerCase())
    throw Object.assign(new Error('Use a name up to 60 characters, without / \\ : * ? " < > |'), { status: 400 });
  return n;
}
async function makeFolder(ctx, name) {
  name = cleanFolderName(name);
  const id = `${myRoot(ctx)}/${name}`;
  const abs = absOf(id);
  if (!abs || !allowed(ctx, id + '/x')) throw Object.assign(new Error('Not allowed'), { status: 403 });
  const taken = await readdir(dirname(abs)).then((l) => l.some((x) => x.toLowerCase() === name.toLowerCase()), () => false);
  if (taken) throw Object.assign(new Error('A folder with that name already exists'), { status: 409 });
  await mkdir(abs, { recursive: true });
  if (!(await realInside(abs, id))) throw Object.assign(new Error('Not allowed'), { status: 403 });
  const uid = randomUUID();
  await writeMark(abs, uid);
  run('INSERT OR REPLACE INTO swipe_folders (user_id, id, at, uid) VALUES (?, ?, ?, ?)', ctx.user.id, id, Date.now(), uid);
  return { id, name };
}
async function moveTo(ctx, id, dir) {
  const abs = await check(ctx, id);
  if (typeof dir !== 'string' || !allowed(ctx, dir + '/x')) throw Object.assign(new Error('Not yours'), { status: 403 });
  if (dir.split('/').includes(TRASH) && dir === `${spaceOf(dir + '/x')}/${TRASH}`) throw Object.assign(new Error('Use swipe left for Trash'), { status: 400 });
  const to = absOf(dir + '/x'); if (!to) throw Object.assign(new Error('Not found'), { status: 404 });
  const tdir = dirname(to);
  const real = await realInside(tdir, dir + '/x');
  if (!real || !(await stat(tdir)).isDirectory()) throw Object.assign(new Error('That folder is gone'), { status: 404 });
  if (dirname(abs) === tdir) return { id, same: true };
  const name = await freeName(tdir, basename(abs));
  await rename(abs, join(tdir, name));
  const nid = `${dir}/${name}`;
  renamed(id, nid);
  forget(ctx);
  return { id: nid };
}

/* ---------- the file itself, with Range for video seeking ---------- */
async function serveMedia(req, res, ctx, id) {
  const abs = await check(ctx, id);
  const st = await stat(abs);
  if (!st.isFile()) throw Object.assign(new Error('Not found'), { status: 404 });
  const type = TYPES[extname(abs).toLowerCase()] || 'application/octet-stream';
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'Last-Modified': st.mtime.toUTCString() };
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2])), end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end(); return; }
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    createReadStream(abs, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...h, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    createReadStream(abs).pipe(res);
  }
}

/* ---------- routes (all need a signed-in ctx) ---------- */
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const out = (f) => { const i = f.id.lastIndexOf('/'); return { id: f.id, name: f.id.slice(i + 1), dir: f.id.slice(0, i), size: f.size, mtime: f.mtime, kind: f.kind }; };

export async function routes(req, res, path, url, ctx, { send, readJson }) {
  if (path === '/_md/media') { await serveMedia(req, res, ctx, url.searchParams.get('id') || ''); return true; }
  if (!path.startsWith('/_md/api/swipe/')) return false;
  const p = path.slice('/_md/api/swipe/'.length), m = req.method;

  if (p === 'batch' && m === 'GET') {
    const q = url.searchParams, type = q.get('type'), order = q.get('order') || 'random', folder = q.get('folder') || '';
    const skip = new Set((q.get('skip') || '').split('|').filter(Boolean));
    await syncFolders(ctx).catch(() => {});
    const kept = new Set(all('SELECT id FROM swipe_keep WHERE user_id = ?', ctx.user.id).map((r) => r.id));
    const favs = new Set(all('SELECT id FROM swipe_fav WHERE user_id = ?', ctx.user.id).map((r) => r.id));
    // ★ shows favorites, kept or not; the other views hide what was already kept
    let files = (await filesOf(ctx, q.get('fresh') === '1')).filter((f) => (type === 'fav' ? favs.has(f.id) : !kept.has(f.id))
      && (type !== 'photo' || f.kind === 'photo') && (type !== 'video' || f.kind === 'video')
      && (!folder || f.id.startsWith(folder + '/')));
    const remaining = files.length, remainingBytes = files.reduce((s, f) => s + f.size, 0);
    files = files.filter((f) => !skip.has(f.id));
    if (order === 'big') files = [...files].sort((a, b) => b.size - a.size);
    else if (order === 'old') files = [...files].sort((a, b) => a.mtime - b.mtime);
    else if (order === 'new') files = [...files].sort((a, b) => b.mtime - a.mtime);
    else files = shuffle([...files]);
    const n = Math.min(Math.max(Number(q.get('n')) || 4, 1), 20);
    const tr = await trashList(ctx);
    return send(res, 200, { items: files.slice(0, n).map((f) => ({ ...out(f), fav: favs.has(f.id) })), favs: favs.size, remaining, remainingBytes, kept: kept.size,
      trash: { n: tr.length, bytes: tr.reduce((s, t) => s + t.size, 0) }, trashDays: TRASH_DAYS }), true;
  }
  if (p === 'folders' && m === 'GET') {
    const counts = new Map();
    for (const f of await filesOf(ctx)) {
      const parts = f.id.split('/').slice(0, -1);
      for (let d = 1; d <= Math.min(parts.length, ctx.user.admin ? 3 : 4); d++) { const k = parts.slice(0, d).join('/'); counts.set(k, (counts.get(k) || 0) + 1); }
    }
    return send(res, 200, { folders: [...counts].map(([id, n]) => ({ id, n })).sort((a, b) => a.id.localeCompare(b.id)), home: ctx.user.admin ? null : userHome(ctx) }), true;
  }
  if (p === 'keep' && m === 'POST') {
    const { id } = await readJson(req); await check(ctx, id);
    run('INSERT OR REPLACE INTO swipe_keep (user_id, id, at) VALUES (?, ?, ?)', ctx.user.id, id, Date.now());
    return send(res, 200, { ok: true }), true;
  }
  if (p === 'unkeep' && m === 'POST') {
    const { id } = await readJson(req);
    run('DELETE FROM swipe_keep WHERE user_id = ? AND id = ?', ctx.user.id, String(id));
    return send(res, 200, { ok: true }), true;
  }
  if (p === 'reset-kept' && m === 'POST') {
    run('DELETE FROM swipe_keep WHERE user_id = ?', ctx.user.id);
    return send(res, 200, { ok: true }), true;
  }
  if (p === 'fav' && m === 'POST') {
    const { id, on } = await readJson(req); await check(ctx, id);
    if (on) run('INSERT OR REPLACE INTO swipe_fav (user_id, id, at) VALUES (?, ?, ?)', ctx.user.id, id, Date.now());
    else run('DELETE FROM swipe_fav WHERE user_id = ? AND id = ?', ctx.user.id, id);
    return send(res, 200, { ok: true, on: !!on }), true;
  }
  if (p === 'places' && m === 'GET') return send(res, 200, { folders: await places(ctx) }), true;
  if (p === 'mkdir' && m === 'POST') { const { name } = await readJson(req); return send(res, 200, await makeFolder(ctx, name)), true; }
  if (p === 'move' && m === 'POST') {
    const { id, dir, back } = await readJson(req);
    const r = await moveTo(ctx, id, dir);
    // sorted into a folder = done with it: it won't come back in the swipe list (undo moves it back and forgets that)
    if (!r.same) { if (back) run('DELETE FROM swipe_keep WHERE user_id = ? AND id = ?', ctx.user.id, r.id); else run('INSERT OR REPLACE INTO swipe_keep (user_id, id, at) VALUES (?, ?, ?)', ctx.user.id, r.id, Date.now()); }
    return send(res, 200, r), true;
  }
  if (p === 'trash' && m === 'POST') { const { id } = await readJson(req); return send(res, 200, await toTrash(ctx, id)), true; }
  if (p === 'restore' && m === 'POST') { const { tid } = await readJson(req); return send(res, 200, await restore(ctx, tid)), true; }
  if (p === 'trash' && m === 'GET') return send(res, 200, { items: await trashList(ctx), days: TRASH_DAYS }), true;
  if (p === 'empty' && m === 'POST') return send(res, 200, await emptyTrash(ctx)), true;
  return send(res, 404, { error: 'not found' }), true;
}
