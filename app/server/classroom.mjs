import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const code = n => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join('');
const secret = () => randomBytes(32).toString('base64url');
const MB = 1024 * 1024;
function check(ok, status = 400, message = 'Données incomplètes ou incorrectes.') {
  if (!ok) throw Object.assign(new Error(message), { status });
}
const string = (s, max = 200) => typeof s === 'string' && s.trim().length && s.length <= max;
const denied = 'Accès refusé. Vérifie le lien de la classe et le code du projet.';

// The first line is JSON. Only the new audio bytes follow, in manifest order.
// No base64 overhead and no second, partially committed upload to recover.
async function read(req, limit) {
  check(Number(req.headers['content-length'] ?? 0) <= limit, 413, 'Projet trop volumineux.');
  const buffers = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    check(length <= limit, 413, 'Projet trop volumineux.');
    buffers.push(chunk);
  }
  const data = Buffer.concat(buffers);
  const end = data.indexOf(10);
  check(end > 0 && end < 4 * MB);
  const input = JSON.parse(data.toString('utf8', 0, end));
  check(input && typeof input === 'object');
  return { input, bytes: data.subarray(end + 1) };
}

function validate(doc, stages) {
  check(string(doc?.title, 1000) && typeof doc.author === 'string' && doc.author.length <= 1000);
  check(!doc.participants || (Array.isArray(doc.participants) && doc.participants.length <= 5 && doc.participants.every(name => typeof name === 'string' && name.length <= 100)));
  for (const list of [doc.blocks, doc.sections, doc.assets]) {
    check(Array.isArray(list) && list.length <= 2000 && list.every(item => string(item?.id) && !item.id.includes('\0')));
    check(new Set(list.map(item => item.id)).size === list.length);
  }
  check(Array.isArray(stages) && stages.length === doc.sections.length && stages.every(v => Number.isFinite(v) && v >= -1));
  const ids = new Set(doc.assets.map(asset => asset.id));
  const sound = id => check(!id || ids.has(id), 400, 'Un son du montage est manquant.');
  for (const asset of doc.assets) {
    check(typeof asset.name === 'string' && typeof asset.mimeType === 'string' && Number.isFinite(asset.duration) && asset.duration > 0);
  }
  for (const section of doc.sections) {
    check(typeof section.title === 'string' && Array.isArray(section.audioLayers ?? []));
    for (const layer of section.audioLayers ?? []) {
      check(layer?.start && layer.assetId);
      sound(layer.assetId);
    }
  }
  for (const block of doc.blocks) {
    check(['voice','music','sfx','jingle','transition','silence'].includes(block.type) && typeof block.title === 'string');
    const j = block.jingle;
    check(typeof block.sectionId === 'string' && Number.isFinite(block.duration) && block.duration >= 0);
    if (j) {
      check(typeof j === 'object' && (!j.production || typeof j.production === 'string'));
      check(Object.values(j.scripts ?? {}).every(text => typeof text === 'string'));
      check(Object.values(j.speakers ?? {}).every(v => typeof v === 'string'));
    }
    check(!block.speaker || typeof block.speaker === 'string');
    check(Array.isArray(block.voiceCues ?? []) && (!block.script || typeof block.script === 'string'));
    [block.assetId, block.background?.assetId, j?.musicAssetId, j?.voiceAssetId, j?.openingAssetId, j?.closingAssetId, j?.ending?.assetId,
      ...(block.voiceCues ?? []).map(cue => cue.assetId), ...(block.voiceTakes ?? []).map(take => take.assetId), ...Object.values(j?.takeHistory ?? {}).flatMap(takes => (takes ?? []).map(take => take.assetId)), ...Object.values(j?.takes ?? {}).map(take => take?.assetId)].forEach(sound);
  }
}

export function createClassroom(directory = process.env.PODCAST_DATA || fileURLToPath(new URL('../../.podcast-data/', import.meta.url))) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(directory, 'classes.sqlite'));
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS rooms (
      room TEXT PRIMARY KEY, name TEXT NOT NULL, manager TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, room TEXT REFERENCES rooms ON DELETE CASCADE,
      code TEXT NOT NULL, access TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
      modified INTEGER, document TEXT, summary TEXT, teacher_read INTEGER DEFAULT 0,
      team_read INTEGER DEFAULT 0, last_save TEXT, UNIQUE(room,code)
    );
    CREATE TABLE IF NOT EXISTS sounds (
      project TEXT REFERENCES projects ON DELETE CASCADE, id TEXT NOT NULL,
      content BLOB NOT NULL, PRIMARY KEY(project,id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT REFERENCES projects ON DELETE CASCADE,
      role TEXT NOT NULL, body TEXT NOT NULL, stage TEXT, label TEXT, sent INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS thread ON messages(project, id);
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const buckets = new Map();
  function limit(key, max) {
    const now = Date.now();
    for (const [key, entry] of buckets) if (entry.expires <= now) buckets.delete(key);
    const entry = buckets.get(key) ?? { count: 0, expires: now + 600000 };
    check(entry.count < max, 429, 'Trop de tentatives. Réessaie dans quelques minutes.');
    entry.count++;
    buckets.set(key, entry);
  }
  function projectCode(room) {
    let next;
    do next = code(4); while (one('SELECT id FROM projects WHERE room=? AND code=?', room, next));
    return next;
  }
  function commit(project, input, bytes) {
    const { document: doc, stages, sizes, revision, saveId } = input;
    check(string(saveId));
    if (project.last_save === saveId) return { revision: project.revision };
    check(project.revision === revision, 409, 'Une version plus récente existe dans la classe. Ton montage reste ouvert.');
    validate(doc, stages);
    check(Array.isArray(sizes) && sizes.length === doc.assets.length);
    const previous = new Map(all('SELECT id,length(content) AS size FROM sounds WHERE project=?', project.id).map(a => [a.id, a.size]));
    let offset = 0, total = 0;
    doc.assets.forEach((asset, i) => {
      const length = sizes[i];
      check(Number.isInteger(length) && length >= 0 && length <= 50 * MB && offset + length <= bytes.length);
      if (length) {
        run('INSERT OR REPLACE INTO sounds VALUES(?,?,?)', project.id, asset.id, bytes.subarray(offset, offset + length));
        offset += length;
      } else check(previous.has(asset.id), 400, 'Un fichier audio doit être renvoyé.');
      total += length || previous.get(asset.id);
      previous.delete(asset.id);
    });
    check(offset === bytes.length);
    check(total <= 250 * MB, 413, 'La limite de 250 Mo par projet de classe est atteinte.');
    for (const id of previous.keys()) run('DELETE FROM sounds WHERE project=? AND id=?', project.id, id);
    const summary = { title: doc.title, author: doc.author, participants: doc.participants,
      stages: doc.sections.map((s,i) => ({ title: s.title, duration: stages[i] })) };
    run('UPDATE projects SET revision=revision+1, modified=?, document=?, summary=?, last_save=? WHERE id=?',
      Date.now(), JSON.stringify(doc), JSON.stringify(summary), saveId, project.id);
    return { revision: revision + 1 };
  }
  function action(route, input, bytes, ip) {
    const { token, id } = input;
    const room = typeof input.room === 'string' ? input.room.trim().toUpperCase() : input.room;
    if (route === 'create-class') {
      limit('new:' + ip, 20);
      check(string(input.name, 100));
      const manager = secret();
      let key;
      if (input.room !== undefined) {
        check(typeof input.room === 'string', 400);
        key = input.room.trim().toUpperCase();
        check(/^[A-Z0-9]{2,12}$/.test(key), 400, 'Choisissez un code de classe de 2 à 12 lettres ou chiffres.');
        check(!one('SELECT room FROM rooms WHERE room=?', key), 409, 'Ce code de classe est déjà utilisé. Choisissez-en un autre.');
      } else {
        do key = code(8); while (one('SELECT room FROM rooms WHERE room=?', key));
      }
      run('INSERT INTO rooms VALUES(?,?,?)', key, input.name.trim(), manager);
      return { room: key, name: input.name.trim(), token: manager };
    }
    const classroom = string(room) && one('SELECT * FROM rooms WHERE room=?', room);
    const teacher = Boolean(classroom && classroom.manager === token);
    if (route === 'join') {
      const project = classroom && string(input.code, 4) && one('SELECT id,access FROM projects WHERE room=? AND code=?', room, input.code.toUpperCase());
      if (!project) {
        limit('join:' + ip, 30);
        if (classroom) limit('room:' + room, 60);
        check(false, 403, denied);
      }
      return { id: project.id, token: project.access, name: classroom.name };
    }
    check(classroom, 403, denied);
    if (route === 'dashboard' || route === 'delete-class') {
      check(teacher, 403, denied);
      if (route === 'delete-class') {
        run('DELETE FROM rooms WHERE room=?', room);
        return {};
      }
      const projects = all(`SELECT p.id, p.code, p.modified, p.summary,
        (SELECT count(*) FROM messages WHERE project=p.id AND role='team' AND id>p.teacher_read) AS unread
        FROM projects p WHERE room=? ORDER BY p.rowid DESC`, room);
      return { name: classroom.name, projects: projects.map(({summary,...item}) => ({ ...item, ...JSON.parse(summary) })) };
    }
    if (route === 'create-project') {
      check(!token || teacher, 403, denied);
      limit('create:' + ip, 120);
      check(one('SELECT count(*) n FROM projects WHERE room=?', room).n < 100, 409, 'Cette classe contient déjà 100 projets.');
      const project = { id: randomUUID(), revision: 0 };
      const short = projectCode(room), access = secret();
      run('INSERT INTO projects(id,room,code,access) VALUES (?,?,?,?)', project.id, room, short, access);
      return { ...commit(project, input, bytes), name: classroom.name, id: project.id, token: teacher ? token : access, code: short };
    }
    const project = string(id) && one('SELECT id,access,code,revision,last_save FROM projects WHERE id=? AND room=?', id, room);
    check(project && (teacher || token === project.access), 403, denied);
    const role = teacher ? 'teacher' : 'team';
    if (route === 'delete-project' || route === 'rotate') {
      check(teacher, 403, denied);
      if (route === 'delete-project') run('DELETE FROM projects WHERE id=?', id);
      else run('UPDATE projects SET code=?,access=? WHERE id=?', projectCode(room), secret(), id);
      return {};
    }
    if (route === 'save') return commit(project, input, bytes);
    if (route === 'open') return { revision: project.revision, code: project.code, name: classroom.name,
      document: JSON.parse(one('SELECT document FROM projects WHERE id=?', id).document) };
    if (route === 'audio') {
      check(string(input.assetId));
      check(input.revision === project.revision, 409, 'Le projet a changé pendant le chargement. Rouvre-le.');
      const asset = one('SELECT content FROM sounds WHERE project=? AND id=?', id, input.assetId);
      check(asset, 404, 'Ce son a changé. Rouvre le projet.');
      return asset.content;
    }
    if (route === 'send') {
      limit('message:' + id, 200);
      check(string(input.body, 2000) && (!input.stage || (string(input.stage, 500) && string(input.label, 1200))));
      run('INSERT INTO messages(project,role,body,stage,label,sent) VALUES (?,?,?,?,?,?)', id, role,
        input.body.trim(), input.stage || null, input.label || null, Date.now());
      return {};
    }
    const cursor = teacher ? 'teacher_read' : 'team_read';
    if (route === 'read') {
      check(Number.isSafeInteger(input.through) && one('SELECT id FROM messages WHERE project=? AND id=?', id, input.through));
      run('UPDATE projects SET ' + cursor + '=max(' + cursor + ',?) WHERE id=?', input.through, id);
      return {};
    }
    if (route === 'updates') {
      const { unread } = one('SELECT count(*) unread FROM messages JOIN projects p ON p.id=project WHERE project=? AND role<>? AND messages.id>p.' + cursor, id, role);
      const messages = all('SELECT id,role,body,stage,label,sent FROM messages WHERE project=? AND id>? ORDER BY id', id, Number(input.after) || 0);
      return { messages, unread, revision: project.revision };
    }
    check(false, 404);
  }
  async function handle(req, res, next) {
    if (!req.url?.startsWith('/api/classe/')) return next ? next() : res.writeHead(404).end();
    const route = req.url.slice('/api/classe/'.length);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', 'application/json');
    try {
      const origin = req.headers.origin;
      if (origin) {
        check(process.env.PODCAST_ORIGIN ? origin === process.env.PODCAST_ORIGIN : new URL(origin).host === req.headers.host, 403, denied);
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'POST');
      }
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      check(req.method === 'POST' && req.headers['content-type'] === 'application/octet-stream');
      const { input, bytes } = await read(req, ['save','create-project'].includes(route) ? 254 * MB : 16384);
      // Authorization, optimistic revision check, asset replacement and manifest
      // update are synchronous and atomic, even when two clients save together.
      const write = ['save','create-project','create-class','rotate','delete-project','delete-class','send','read'].includes(route);
      if (write) db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = action(route, input, bytes, req.socket.remoteAddress);
        if (write) db.exec('COMMIT');
      } catch (error) {
        if (write) db.exec('ROLLBACK');
        throw error;
      }
      if (result instanceof Uint8Array) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(result);
      } else res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = error.status ?? (error instanceof SyntaxError || error instanceof TypeError ? 400 : 500);
      res.end(JSON.stringify({ error: error.status ? error.message : 'Impossible de traiter cette demande.' }));
    }
  }
  return { handle, close: () => db.close() };
}

export function classroomPlugin() {
  function install(server) {
    const api = createClassroom();
    server.middlewares.use(api.handle);
    server.httpServer?.once('close', api.close);
  }
  return { name: 'podcast-classe', configureServer: install, configurePreviewServer: install };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = createClassroom();
  createServer(api.handle).listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1');
}
