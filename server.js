#!/usr/bin/env node
/*
 * 群聊阅读器 · 本地服务器
 *
 * 零依赖，只用 Node 内置模块。
 *   静态：public/
 *   头像：data/avatars/<任意>_<uin>.jpg  →  /avatars/<uin>.jpg
 *   接口：
 *     GET  /api/status          当前会话摘要 + 头像可用性
 *     GET  /api/scan-exports    扫描本机 QQChatExporter 导出目录
 *     POST /api/import-export   { path } 导入一个导出目录
 *     GET  /api/messages        分页取消息 ?offset=0&limit=300
 *     GET  /api/locate          按消息 id 找位置 ?id=xxx
 *
 * 用法：node server.js [--port 4173]
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QceImporter = require('./lib/qce-importer.js');
const SearchCore = require('./public/search-core.js');
const { findDefaultZip, unpackAvatars, countAvatars } = require('./lib/avatar-unpack.js');

const PUBLIC = path.join(__dirname, 'public');
// data 目录可隔离：--data-dir <path> 用于回归测试等场景，避免污染真实数据
const DATA = (() => {
  const i = process.argv.indexOf('--data-dir');
  return i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : path.join(__dirname, 'data');
})();
const AVATARS = path.join(DATA, 'avatars');
const DEFAULT_PORT = 4173;
const MAX_PORT_TRIES = 20;

const EXPORT_ROOTS = [
  path.join(os.homedir(), 'Documents', 'QQChatExporter', 'exports'),
  path.join(os.homedir(), 'Documents', 'QQChatExporter', 'Exports')
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

/* ---------------- 会话状态（内存 + 磁盘缓存） ---------------- */

const SESSION_FILE = path.join(DATA, 'session.json');
const SESSION_VERSION = 1;

let session = null; // { conversation, report, indexById, importedAt, path }

/** 天索引：{ map: { day -> {start,count,prev,next} }, list: [day...] }，惰性构建一次 */
function buildDayIndex() {
  if (session.dayIndex) return session.dayIndex;
  const SearchCore = require('./public/search-core.js');
  const all = session.conversation.messages;
  const keys = SearchCore.dayKeysOf(all);
  const list = []; // 有序天列表
  const map = Object.create(null);
  for (let i = 0; i < all.length; i++) {
    const k = keys[i];
    if (!k) continue;
    if (map[k]) { map[k].count++; continue; }
    map[k] = { day: k, start: i, count: 1 };
    list.push(k);
  }
  // 邻接天指针：连续没有消息的日子自动跳过
  for (let i = 0; i < list.length; i++) {
    if (i > 0) map[list[i]].prev = list[i - 1];
    if (i < list.length - 1) map[list[i]].next = list[i + 1];
  }
  session.dayIndex = { list, map };
  return session.dayIndex;
}

/** 把当前会话写到 data/session.json，下次启动直接读回来 */
function persistSession() {
  if (!session) return;
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const payload = {
      v: SESSION_VERSION,
      importedAt: session.importedAt,
      path: session.path,
      report: session.report,
      conversation: session.conversation
    };
    fs.writeFileSync(SESSION_FILE, JSON.stringify(payload));
  } catch (e) {
    console.warn('  缓存会话失败（不影响本次使用）：' + e.message);
  }
}

/** 启动时恢复上次导入的会话 */
function restoreSession() {
  if (!fs.existsSync(SESSION_FILE)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    if (!data || data.v !== SESSION_VERSION) return false;
    if (!data.conversation || !Array.isArray(data.conversation.messages)) return false;
    const indexById = Object.create(null);
    data.conversation.messages.forEach((m, i) => { indexById[m.id] = i; });
    session = {
      conversation: data.conversation,
      report: data.report,
      indexById,
      importedAt: data.importedAt,
      path: data.path
    };
    // 恢复媒体索引：session.json 里的 src 指向 /media/*，索引不重建会全部 404
    if (session.path) {
      try {
        const m = buildMediaIndex(session.path);
        mediaIndex = m.index;
        mediaRoot = m.root;
      } catch { /* 媒体目录缺失时保留占位 */ }
    }
    return true;
  } catch {
    return false;
  }
}

/* ---------------- 头像 ---------------- */

let avatarMap = null;

function scanAvatars() {
  const map = Object.create(null);
  if (!fs.existsSync(AVATARS)) return map;
  for (const f of fs.readdirSync(AVATARS)) {
    const m = /_(\d+)\.(jpg|jpeg|png|webp|gif)$/i.exec(f);
    if (m) map[m[1]] = f;
  }
  return map;
}

/* ---------------- 导出目录扫描 ---------------- */

function looksLikeExportDir(dir) {
  try {
    if (fs.existsSync(path.join(dir, 'data', 'chunks'))) return true; // 现代 HTML 分块导出
    const entries = fs.readdirSync(dir);
    if (entries.indexOf('manifest.json') >= 0) return true;
    if (entries.indexOf('chunks') >= 0) return true;
    return entries.some((f) => /\.jsonl$/i.test(f));
  } catch {
    return false;
  }
}

function scanExports() {
  const found = [];
  const seenDirs = new Set();
  for (const root of EXPORT_ROOTS) {
    if (!fs.existsSync(root)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      const key = dir.toLowerCase();
      if (seenDirs.has(key)) continue;
      if (!looksLikeExportDir(dir)) continue;
      seenDirs.add(key);
      let manifest = null;
      try {
        manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      } catch { /* 没有 manifest 的目录也列出来 */ }
      found.push({
        path: dir,
        name: e.name,
        hasManifest: !!manifest,
        totalMessages: manifest && manifest.statistics ? manifest.statistics.totalMessages : null,
        timeRange: manifest && manifest.statistics ? manifest.statistics.timeRange : null,
        chatName: manifest && manifest.chatInfo ? manifest.chatInfo.name : null
      });
    }
  }
  return found;
}

/* ---------------- 导入 ---------------- */

function readExportDir(dir) {
  // 只接受扫描得到的目录，挡住任意路径读取
  const allowed = scanExports().map((x) => x.path);
  if (allowed.indexOf(dir) < 0) {
    throw new Error('这个目录不在已扫描到的导出列表里，为安全起见拒绝读取');
  }

  // 优先：现代 HTML 分块格式（自带图片路径，data/manifest.json + data/chunks/*.js）
  const modernManifest = path.join(dir, 'data', 'manifest.json');
  const modernChunksDir = path.join(dir, 'data', 'chunks');
  if (fs.existsSync(modernManifest) && fs.existsSync(modernChunksDir)) {
    let modernMeta;
    try {
      modernMeta = JSON.parse(fs.readFileSync(modernManifest, 'utf8'));
    } catch (e) {
      throw new Error('data/manifest.json 解析失败：' + e.message);
    }
    const chunkFiles = fs.readdirSync(modernChunksDir)
      .filter((f) => /\.js$/i.test(f))
      .sort()
      .map((f) => ({ name: f, text: fs.readFileSync(path.join(modernChunksDir, f), 'utf8') }));
    if (!chunkFiles.length) throw new Error('data/chunks 里没有分块文件');
    const parsed = QceImporter.parseModernChunks(chunkFiles, modernMeta);
    parsed.report.format = 'qce-modern-html-chunked';
    return parsed;
  }

  let manifest = null;
  const manifestPath = path.join(dir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      throw new Error('manifest.json 解析失败：' + e.message);
    }
  }

  // 收集数据文件：优先 chunks/*.jsonl，其次根目录 *.jsonl，最后单个 *.json
  const files = [];
  const chunksDir = path.join(dir, 'chunks');
  const pick = (d) => {
    if (!fs.existsSync(d)) return [];
    return fs.readdirSync(d)
      .filter((f) => /\.(jsonl|json)$/i.test(f))
      .sort()
      .map((f) => path.join(d, f));
  };

  let sources = pick(chunksDir);
  if (!sources.length) sources = pick(dir).filter((p) => path.basename(p) !== 'manifest.json');

  const jsonlSources = sources.filter((p) => /\.jsonl$/i.test(p));
  const jsonSources = sources.filter((p) => /\.json$/i.test(p));

  if (jsonlSources.length) {
    const texts = jsonlSources.map((p) => ({ name: path.basename(p), text: fs.readFileSync(p, 'utf8') }));
    return QceImporter.parseQceChunks(texts, manifest);
  }

  if (jsonSources.length) {
    const raw = fs.readFileSync(jsonSources[0], 'utf8');
    let json;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      throw new Error('JSON 解析失败：' + e.message);
    }
    const selfUid = manifest && manifest.chatInfo ? manifest.chatInfo.selfUid : '';
    return QceImporter.parseAggregateJson(json, selfUid);
  }

  throw new Error('这个目录里没找到 .jsonl 或 .json 数据文件');
}

/**
 * 头像目录空着就自动从默认位置找 zip 解一次。
 * 失败不阻止服务器启动。
 */
function ensureAvatars() {
  const have = countAvatars(AVATARS);
  if (have > 0) return have;
  const zip = findDefaultZip();
  if (!zip) return 0;
  try {
    console.log('  第一次运行，正在准备群头像……');
    const r = unpackAvatars(zip, AVATARS);
    console.log('  已准备 ' + r.written + ' 个头像');
    return r.written;
  } catch (e) {
    console.log('  头像准备失败（不影响使用）：' + e.message);
    return 0;
  }
}

/* ---------------- 媒体资源（图片/视频原件） ---------------- */

// 导入时构建：文件名 → 绝对路径
let mediaIndex = null;
let mediaRoot = null;

const MEDIA_DIR_NAMES = ['resources', 'media', 'images', 'files', 'Resources'];

function walkFiles(dir, out, depth) {
  if (depth > 4) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out, depth + 1);
    else out.push(p);
  }
}

/**
 * 在导出目录里找媒体文件夹，建「文件名 → 路径」索引。
 * 优先当前导出目录，其次导出根目录（HTML 导出与 JSONL 分开存放时）。
 */
function buildMediaIndex(exportDir) {
  const index = Object.create(null);
  const roots = [];

  function pushIfExists(base) {
    for (const name of MEDIA_DIR_NAMES) {
      const d = path.join(base, name);
      if (fs.existsSync(d)) roots.push(d);
    }
  }

  // 1) 当前导入目录下
  pushIfExists(exportDir);

  // 2) 导出根目录下，以及它的一级子目录里（HTML 导出通常单独一个文件夹）
  for (const root of EXPORT_ROOTS) {
    if (!fs.existsSync(root)) continue;
    pushIfExists(root);
    let subs = [];
    try {
      subs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of subs) {
      if (s.isDirectory()) pushIfExists(path.join(root, s.name));
    }
  }

  if (!roots.length) return { index: null, root: null, count: 0 };

  const seenDirs = new Set();
  const files = [];
  roots.forEach((r) => {
    const key = r.toLowerCase();
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    walkFiles(r, files, 0);
  });

  for (const f of files) {
    const base = path.basename(f).toLowerCase();
    if (!index[base]) index[base] = f;
    // 去扩展名的形式，方便 md5 命名匹配
    const stem = base.replace(/\.[^.]+$/, '');
    if (stem && !index['#' + stem]) index['#' + stem] = f;
    // QCE 的 HTML 资源命名：<md5小写>_<MD5大写>.<ext>，取前面的 32 位 hex
    const md5m = /^([0-9a-f]{32})(?:_|$)/.exec(stem);
    if (md5m && !index['m:' + md5m[1]]) index['m:' + md5m[1]] = f;
  }
  return { index, root: roots[0], count: seenDirs.size };
}

/** 给图片/视频元素挂上可访问地址，命中不到就保留占位 */
function attachMedia(conversation, index) {
  const stat = { hit: 0, miss: 0 };
  if (!index) {
    conversation.messages.forEach((m) => {
      (m.elements || []).forEach((e) => {
        if (e.type === 'image' || e.type === 'video') stat.miss++;
      });
    });
    return stat;
  }

  conversation.messages.forEach((m) => {
    (m.elements || []).forEach((e) => {
      if (e.type !== 'image' && e.type !== 'video') return;
      const name = String(e.name || '').toLowerCase();
      const stem = name.replace(/\.[^.]+$/, '');
      const md5 = String(e.md5 || '').toLowerCase();
      const resource = String(e.resource || '');
      const resBase = resource ? resource.split('/').pop().toLowerCase() : '';
      let file = null;
      if (md5) file = index['m:' + md5] || null;
      if (!file && resBase) file = index[resBase] || null;
      if (!file) file = index[name] || (stem ? index['#' + stem] : null);
      if (file) {
        e.src = '/media/' + encodeURIComponent(path.basename(file));
        stat.hit++;
      } else {
        stat.miss++;
      }
    });
  });
  return stat;
}

/* ---------------- HTTP 工具 ---------------- */

function send(res, status, body, headers) {
  res.writeHead(status, Object.assign({ 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > (limitBytes || 1024 * 1024)) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function resolveInside(base, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const clean = decoded.split('?')[0].split('#')[0].replace(/\\/g, '/');
  const rel = clean.replace(/^\/+/, '');
  const abs = path.resolve(base, rel);
  const baseWithSep = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(baseWithSep)) return null;
  return abs;
}

function serveFile(res, abs) {
  fs.stat(abs, (err, stat) => {
    if (err || !stat.isFile()) {
      send(res, 404, 'Not Found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    // 页面文件每次校验新鲜度（改完代码刷新即生效）；媒体保留长缓存（内容不可变）
    const cache = (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.gif' || ext === '.webp')
      ? 'max-age=86400'
      : 'no-cache';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': cache });
    fs.createReadStream(abs).pipe(res);
  });
}

/* ---------------- 路由 ---------------- */

async function handleApi(req, res, pathname, query) {
  if (req.method === 'GET' && pathname === '/api/status') {
    sendJson(res, 200, {
      ok: true,
      avatarCount: avatarMap ? Object.keys(avatarMap).length : 0,
      exportRoots: EXPORT_ROOTS.filter((p) => fs.existsSync(p)),
      session: session
        ? {
            id: session.conversation.id,
            title: session.conversation.title,
            total: session.conversation.total,
            source: session.conversation.source,
            importedAt: session.importedAt,
            path: session.path,
            report: session.report
          }
        : null
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/scan-exports') {
    if (!avatarMap) avatarMap = scanAvatars();
    sendJson(res, 200, { ok: true, dirs: scanExports(), roots: EXPORT_ROOTS });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/import-export') {
    let body;
    try {
      body = JSON.parse(await readBody(req, 1024 * 1024));
    } catch (e) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON：' + e.message });
      return true;
    }
    const dir = body && body.path;
    if (!dir) {
      sendJson(res, 400, { ok: false, error: '缺少 path 参数' });
      return true;
    }

    const started = Date.now();
    let result;
    try {
      result = readExportDir(dir);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
      return true;
    }

    const indexById = Object.create(null);
    result.conversation.messages.forEach((m, i) => { indexById[m.id] = i; });

    // 媒体：找图片/视频原件并挂上地址
    const media = buildMediaIndex(dir);
    mediaIndex = media.index;
    mediaRoot = media.root;
    const mediaStat = attachMedia(result.conversation, media.index);
    result.report.mediaFileCount = media.count;
    result.report.mediaHit = mediaStat.hit;
    result.report.mediaMiss = mediaStat.miss;

    session = {
      conversation: result.conversation,
      report: result.report,
      indexById: indexById,
      importedAt: new Date().toISOString(),
      path: dir
    };
    persistSession();

    // 新会话：热点记录与游标一起归零，重新调度。
    // 只清游标会留下旧会话的记录，锚点 anchorIdx 指向旧消息，点「跳到讨论」会跳错位置。
    hotspotState = loadHotspotState();
    hotspotState.cursorIdx = 0;
    hotspotState.finished = false;
    hotspotState.windowsDone = 0;
    hotspotState.skippedWindows = 0;
    hotspotState.lastError = '';
    hotspotState.lastRunAt = null;
    saveHotspotState();
    saveHotspots([]);
    scheduleNextHotspotRun();

    const elapsed = Date.now() - started;
    sendJson(res, 200, {
      ok: true,
      elapsedMs: elapsed,
      conversation: {
        id: result.conversation.id,
        title: result.conversation.title,
        source: result.conversation.source,
        total: result.conversation.total
      },
      report: result.report
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/messages') {
    if (!session) {
      sendJson(res, 200, { ok: true, session: null, messages: [], total: 0, offset: 0 });
      return true;
    }
    const offset = Math.max(0, parseInt(query.get('offset') || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(query.get('limit') || '300', 10) || 300));
    const all = session.conversation.messages;
    sendJson(res, 200, {
      ok: true,
      total: all.length,
      offset: offset,
      messages: all.slice(offset, offset + limit)
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/locate') {
    if (!session) {
      sendJson(res, 200, { ok: true, index: -1 });
      return true;
    }
    const id = query.get('id') || '';
    const index = session.indexById[id];
    // 顺便给出所属日期：深页定位统一走「进目标那天 + 高亮」
    let day = null;
    if (index != null && index >= 0) {
      const di = buildDayIndex();
      for (const k of di.list) {
        const d = di.map[k];
        if (index >= d.start && index < d.start + d.count) { day = k; break; }
      }
    }
    sendJson(res, 200, { ok: true, index: index == null ? -1 : index, day });
    return true;
  }

  // 按天定位：返回某天第一条消息的全局 index 与当天条数；无消息的天给出最近的有消息的日子
  if (req.method === 'GET' && pathname === '/api/locate-day') {
    if (!session) {
      sendJson(res, 200, { ok: true, notFound: true });
      return true;
    }
    const day = (query.get('day') || '').trim();
    const di = buildDayIndex();
    const hit = di.map[day];
    if (!hit) {
      // 找 day 之前最近的天
      let prevDay = null;
      for (const k of di.list) { if (k < day) prevDay = k; else break; }
      sendJson(res, 200, { ok: true, day, notFound: true, prevDay });
      return true;
    }
    sendJson(res, 200, { ok: true, day, index: hit.start, count: hit.count });
    return true;
  }

  // 按天取消息：day（日期）或 idx（全局下标，自动反查所属天）二选一；只拉当天的一段
  if (req.method === 'GET' && pathname === '/api/day-messages') {
    if (!session) {
      sendJson(res, 200, { ok: true, empty: true });
      return true;
    }
    const limit = Math.min(500, Math.max(1, parseInt(query.get('limit') || '300', 10) || 300));
    const di = buildDayIndex();
    let day = (query.get('day') || '').trim();
    let extraOffset = 0;
    let backCtx = 0; // idx 模式向前多拿的上下文条数
    if (!day) {
      const idx = parseInt(query.get('idx') || '-1', 10);
      if (!(idx >= 0)) {
        sendJson(res, 200, { ok: false, error: '需要 day 或 idx 参数' });
        return true;
      }
      let found = null;
      for (const k of di.list) {
        const d = di.map[k];
        if (idx >= d.start && idx < d.start + d.count) { found = d; break; }
      }
      if (!found) {
        sendJson(res, 200, { ok: true, notFound: true });
        return true;
      }
      day = found.day;
      backCtx = Math.min(15, idx - found.start);
      extraOffset = Math.max(0, idx - found.start - backCtx);
    }
    const offset = Math.max(0, parseInt(query.get('offset') || String(extraOffset), 10) || 0);
    const hit = di.map[day];
    if (!hit) {
      let prevDay = null;
      for (const k of di.list) { if (k < day) prevDay = k; else break; }
      sendJson(res, 200, { ok: true, day, notFound: true, prevDay });
      return true;
    }
    const all = session.conversation.messages;
    const slice = all.slice(hit.start + offset, hit.start + offset + limit);
    // 相邻天与分页位置无关，无条件给出：翻到哪一段都能知道下一天是谁
    sendJson(res, 200, {
      ok: true,
      day,
      dayStart: hit.start,
      offset,
      total: hit.count,
      messages: slice,
      nextDay: hit.next || null,
      prevDay: hit.prev || null
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/senders') {
    if (!session) {
      sendJson(res, 200, { ok: true, senders: [] });
      return true;
    }
    sendJson(res, 200, { ok: true, senders: SearchCore.senderCounts(session.conversation.messages).slice(0, 500) });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/search') {
    if (!session) {
      sendJson(res, 200, { ok: true, total: 0, hits: [], offset: 0, limit: 0 });
      return true;
    }
    const started = Date.now();
    const result = SearchCore.searchMessages(session.conversation.messages, {
      q: query.get('q') || '',
      sender: query.get('sender') || '',
      type: query.get('type') || 'all',
      dateFrom: query.get('dateFrom') || '',
      dateTo: query.get('dateTo') || ''
    });
    const offset = Math.max(0, parseInt(query.get('offset') || '0', 10) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(query.get('limit') || '50', 10) || 50));
    sendJson(res, 200, {
      ok: true,
      total: result.total,
      offset: offset,
      limit: limit,
      hits: result.hits.slice(offset, offset + limit),
      elapsedMs: Date.now() - started
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/clear') {
    session = null;
    try { fs.rmSync(SESSION_FILE, { force: true }); } catch { /* ignore */ }
    sendJson(res, 200, { ok: true });
    return true;
  }

  /* ---------------- 讲讲这句：真模型解释 ---------------- */

  // 设置回显（脱敏）与保存
  if (req.method === 'GET' && pathname === '/api/explain-config') {
    const cfg = loadExplainConfig();
    sendJson(res, 200, {
      ok: true,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      hasKey: !!cfg.apiKey,
      keyTail: cfg.apiKey ? cfg.apiKey.slice(-4) : ''
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/explain-config') {
    const body = JSON.parse(await readBody(req, 64 * 1024));
    const cfg = loadExplainConfig();
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) cfg.baseUrl = body.baseUrl.trim().replace(/\/$/, '');
    if (typeof body.model === 'string' && body.model.trim()) cfg.model = body.model.trim();
    if (typeof body.apiKey === 'string') cfg.apiKey = body.apiKey.trim(); // 允许清空；空串表示不动则前端不传
    if (body.apiKey === null) delete cfg.apiKey;
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(EXPLAIN_CONFIG_FILE, JSON.stringify(cfg, null, 2));
    sendJson(res, 200, { ok: true, hasKey: !!cfg.apiKey });
    return true;
  }

  // 解释：POST { msgId } 或 { text, context:["说话人: 内容",...] }
  if (req.method === 'POST' && pathname === '/api/explain') {
    const body = JSON.parse(await readBody(req, 256 * 1024));
    let targetText = '';
    let targetSender = '';
    const ctx = [];

    if (body.msgId && session) {
      const idx = session.indexById[body.msgId];
      if (idx == null) {
        sendJson(res, 200, { ok: false, error: '这条消息不在当前会话里。' });
        return true;
      }
      const all = session.conversation.messages;
      const m = all[idx];
      targetText = (m.text || '').slice(0, 600);
      targetSender = m.sender || '';
      for (let i = Math.max(0, idx - 2); i < Math.min(all.length, idx + 3); i++) {
        if (i === idx) continue;
        const c = all[i];
        if (!c.text) continue;
        ctx.push((c.sender || '') + ': ' + c.text.slice(0, 160));
      }
      // 引用消息并入上下文
      if (m.replyTo) {
        const rid = typeof m.replyTo === 'string' ? m.replyTo : m.replyTo.id;
        const rIdx = rid != null ? session.indexById[rid] : null;
        if (rIdx != null) {
          const r = all[rIdx];
          if (r && r.text) ctx.unshift('[被引用] ' + (r.sender || '') + ': ' + r.text.slice(0, 200));
        }
      }
    } else if (body.text) {
      targetText = String(body.text).slice(0, 600);
      targetSender = String(body.sender || '');
      if (Array.isArray(body.context)) {
        body.context.slice(0, 6).forEach((c) => ctx.push(String(c).slice(0, 160)));
      }
    } else {
      sendJson(res, 200, { ok: false, error: '缺少 msgId 或 text。' });
      return true;
    }

    if (!targetText.trim()) {
      sendJson(res, 200, { ok: false, error: '这条消息没有文字内容（可能是图片/表情），暂不支持解释。' });
      return true;
    }

    const cfg = loadExplainConfig();

    const sys = '你是群聊助手，擅长解读网络用语、梗和圈内黑话。用户给你一条消息（在[要解释的消息]标记下）和它的上下文，请解释【这条消息本身】：字面意思、有没有梗或典故（有就简要说出处）、说话人想表达什么。用中文口语，2-4 句，不要客套不要复述原文。如果消息很短，结合上下文判断它在回应什么。如果内容平淡无梗，就直说这句话在语境里是什么意思，不要硬找梗。';
    const user = (ctx.length ? '[上下文]\n' + ctx.join('\n') + '\n\n' : '')
      + '[要解释的消息]' + (targetSender ? '(' + targetSender + ')' : '') + '\n' + targetText;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const apiRes = await fetch(cfg.baseUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          cfg.apiKey ? { 'Authorization': 'Bearer ' + cfg.apiKey } : {}
        ),
        body: JSON.stringify({
          model: cfg.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: user }
          ],
          max_tokens: 300,
          temperature: 0.4
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!apiRes.ok) {
        const t = await apiRes.text().catch(() => '');
        sendJson(res, 200, { ok: false, error: '模型返回 ' + apiRes.status + (t ? '：' + t.slice(0, 160) : '') });
        return true;
      }
      const data = await apiRes.json();
      const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!text) {
        sendJson(res, 200, { ok: false, error: '模型没有返回内容。' });
        return true;
      }
      sendJson(res, 200, { ok: true, text: String(text).trim(), model: cfg.model });
    } catch (e) {
      clearTimeout(timer);
      const msg = e.name === 'AbortError' ? '模型响应超时（45 秒）。' : (e.message || '调用失败');
      sendJson(res, 200, { ok: false, error: msg });
    }
    return true;
  }

  /* ---------------- 热点挖掘 ---------------- */

  if (req.method === 'GET' && pathname === '/api/hotspots') {
    // 记录按生成时间倒序（unshift），当前会话刚挖的记录在最前，
    // 数量正好等于 windowsDone（每段一条，含跳过的段）。
    // 只切出这一段：导入新会话前留下的旧记录仍保存在磁盘，但不返回给前端，
    // 否则旧会话的 anchorIdx 会指到当前消息序列里的错误位置。
    const all = loadHotspots();
    const count = Math.max(0, Math.min(all.length, hotspotState.windowsDone || 0));
    sendJson(res, 200, {
      ok: true,
      state: hotspotState,
      records: all.slice(0, count)
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/hotspots/run') {
    if (hotspotState.running) {
      sendJson(res, 200, { ok: false, error: '正在挖掘中，等这一轮结束。' });
      return true;
    }
    triggerHotspotCycle();
    sendJson(res, 200, { ok: true, accepted: true });
    return true;
  }

  return false;
}

/* ---------------- 热点挖掘：每 4 小时游标推进 ---------------- */

const HOTSPOT_STATE_FILE = path.join(DATA, 'hotspot-state.json');
const EXPLAIN_CONFIG_FILE = path.join(DATA, 'explain-config.json');
const EXPLAIN_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:3425/v1',
  model: 'auto/glm-5.3-flash',
  apiKey: ''
};

function loadExplainConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(EXPLAIN_CONFIG_FILE, 'utf8'));
    return Object.assign({}, EXPLAIN_DEFAULTS, raw);
  } catch {
    return Object.assign({}, EXPLAIN_DEFAULTS);
  }
}

const HOTSPOT_FILE = path.join(DATA, 'hotspots.json');
const HOTSPOT_WINDOW_MS = 4 * 60 * 60 * 1000; // 每轮处理 4 小时的消息
const HOTSPOT_MIN_MSGS = 8;                   // 窗口内消息少于此数直接跳过（不调模型）
const HOTSPOT_MAX_FEED = 300;                 // 喂给模型的消息上限（超过均匀抽样）
const HOTSPOT_INTERVAL_MS = 4 * 60 * 60 * 1000;
const HOTSPOT_FIRST_DELAY_MS = 90 * 1000;     // 启动后 90 秒跑第一轮

let hotspotState = null;
let hotspotTimer = null;

function loadHotspotState() {
  const fallback = {
    cursorIdx: 0,        // 已总结到的消息下标（下一个窗口从这里开始）
    running: false,
    finished: false,     // 已到记录末尾
    windowsDone: 0,
    skippedWindows: 0,
    lastRunAt: null,
    lastError: '',
    nextRunAt: null
  };
  try {
    const raw = JSON.parse(fs.readFileSync(HOTSPOT_STATE_FILE, 'utf8'));
    return Object.assign(fallback, raw, { running: false }); // 重启后 running 复位
  } catch {
    return fallback;
  }
}

function saveHotspotState() {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(HOTSPOT_STATE_FILE, JSON.stringify(hotspotState, null, 2));
  } catch (e) {
    console.warn('  热点状态保存失败：' + e.message);
  }
}

function loadHotspots() {
  try {
    const raw = JSON.parse(fs.readFileSync(HOTSPOT_FILE, 'utf8'));
    return Array.isArray(raw.records) ? raw.records : [];
  } catch {
    return [];
  }
}

function saveHotspots(records) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(HOTSPOT_FILE, JSON.stringify({ v: 1, records }, null, 2));
  } catch (e) {
    console.warn('  热点记录保存失败：' + e.message);
  }
}

function clockOf(ms) {
  const d = new Date(ms);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 从模型回复里抠 JSON（容忍 ``` 围栏与前后杂文） */
function extractJson(text) {
  const s = String(text || '');
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fence ? fence[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('回复里没有 JSON');
  return JSON.parse(body.slice(start, end + 1));
}

/** 一轮热点挖掘：取游标后的 4 小时窗口，让模型判定热点，有则生成记录 */
async function runHotspotCycle() {
  hotspotState.running = true;
  hotspotState.lastRunAt = Date.now();
  hotspotState.lastError = '';
  saveHotspotState();

  try {
    if (!session || !session.conversation || !session.conversation.messages.length) {
      hotspotState.lastError = '还没有导入会话，等待导入后自动开始。';
      return;
    }
    if (hotspotState.finished) return;

    const all = session.conversation.messages;
    let start = Math.min(hotspotState.cursorIdx, all.length);
    if (start >= all.length) {
      hotspotState.finished = true;
      hotspotState.nextRunAt = null;
      return;
    }

    const windowStartTs = all[start].ts || 0;
    const windowEndTs = windowStartTs + HOTSPOT_WINDOW_MS;
    let end = start;
    while (end < all.length && (all[end].ts || 0) < windowEndTs) end++;

    // 窗口太冷清：跳过（不调模型，游标照常推进）
    if (end - start < HOTSPOT_MIN_MSGS) {
      hotspotState.cursorIdx = end;
      hotspotState.skippedWindows += 1;
      hotspotState.windowsDone += 1;
      console.log('  [热点] ' + clockOf(windowStartTs) + ' 时段消息不足 ' + HOTSPOT_MIN_MSGS + ' 条，跳过');
      return;
    }

    // 组样本：每条带全局编号（锚点用），超过上限均匀抽样
    const count = end - start;
    let picks = [];
    if (count <= HOTSPOT_MAX_FEED) {
      for (let i = start; i < end; i++) picks.push(i);
    } else {
      for (let i = 0; i < HOTSPOT_MAX_FEED; i++) {
        picks.push(start + Math.floor((i * count) / HOTSPOT_MAX_FEED));
      }
      picks = [...new Set(picks)].sort((a, b) => a - b);
    }
    const lines = picks.map((i) => {
      const m = all[i];
      const d = new Date(m.ts || 0);
      const hm = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
      return '[' + i + '] ' + hm + ' ' + (m.sender || '未知') + ': ' + (m.text || '').replace(/\s+/g, ' ').slice(0, 120);
    }).filter((l) => !/^(\[\d+\] \d\d:\d\d [^:]*: )$/.test(l)); // 去掉无文字的

    if (!lines.length) {
      hotspotState.cursorIdx = end;
      hotspotState.skippedWindows += 1;
      hotspotState.windowsDone += 1;
      return;
    }

    const cfg = loadExplainConfig();
    const sys = '你是群聊热点编辑。用户给你一个时段的群消息（每行 [编号] 时间 发送者: 内容），请判断其中有没有值得记录的热点话题。热点标准：多人参与、有信息量、有争议、或讨论持续超过几轮的话题；日常问好、表情包刷屏、单条闲聊不算。'
      + '有热点就输出 JSON：{"skip":false,"hotspots":[{"title":"短语标题","summary":"2-3 句概括谁说了什么、讨论到什么结论","anchor":<最有代表性的那条消息的编号>,"heat":1到5的整数}]}，每个时段最多 5 个热点。'
      + '没有热点就输出 {"skip":true,"reason":"一句话说明为什么没有"}。只输出 JSON，不要其他文字。';
    const user = '本时段共 ' + count + ' 条消息（' + clockOf(windowStartTs) + ' 到 ' + clockOf(windowEndTs) + '）'
      + (count > picks.length ? '，以下为均匀抽样 ' + picks.length + ' 条：' : '，全部消息如下：') + '\n\n' + lines.join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    let result = null;
    try {
      const apiRes = await fetch(cfg.baseUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST',
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          cfg.apiKey ? { 'Authorization': 'Bearer ' + cfg.apiKey } : {}
        ),
        body: JSON.stringify({
          model: cfg.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: user }
          ],
          max_tokens: 1200,
          temperature: 0.3
        }),
        signal: controller.signal
      });
      if (!apiRes.ok) throw new Error('模型返回 ' + apiRes.status);
      const data = await apiRes.json();
      const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      result = extractJson(text);
    } finally {
      clearTimeout(timer);
    }

    const record = {
      id: 'hs-' + windowStartTs + '-' + start,
      windowStart: windowStartTs,
      windowEnd: windowEndTs,
      windowLabel: clockOf(windowStartTs) + ' ~ ' + clockOf(windowEndTs),
      startIdx: start,
      endIdx: end,
      messageCount: count,
      sampled: picks.length < count,
      generatedAt: Date.now(),
      model: cfg.model
    };

    if (result && result.skip) {
      record.skipped = true;
      record.reason = String(result.reason || '本时段没有值得记录的热点');
      hotspotState.skippedWindows += 1;
      console.log('  [热点] ' + record.windowLabel + ' 无热点（' + record.reason + '）');
    } else if (result && Array.isArray(result.hotspots) && result.hotspots.length) {
      record.hotspots = result.hotspots.slice(0, 5).map((h) => {
        // 锚点校验：必须是窗口范围内的有效编号
        let anchorIdx = Number(h.anchor);
        if (!Number.isInteger(anchorIdx) || anchorIdx < start || anchorIdx >= end) {
          anchorIdx = Math.floor((start + end) / 2);
        }
        const am = all[anchorIdx] || {};
        return {
          title: String(h.title || '热点').slice(0, 60),
          summary: String(h.summary || '').slice(0, 400),
          heat: Math.max(1, Math.min(5, Number(h.heat) || 3)),
          anchorIdx: anchorIdx,
          anchorId: am.id || null,
          anchorTime: clockOf(am.ts || windowStartTs),
          anchorSender: am.sender || '',
          anchorText: (am.text || '').slice(0, 120)
        };
      });
      console.log('  [热点] ' + record.windowLabel + ' 挖到 ' + record.hotspots.length + ' 个热点');
    } else {
      throw new Error('模型回复里没有可用内容');
    }

    const records = loadHotspots();
    records.unshift(record);
    saveHotspots(records.slice(0, 400));
    hotspotState.cursorIdx = end;
    hotspotState.windowsDone += 1;
    if (end >= all.length) {
      hotspotState.finished = true;
      hotspotState.nextRunAt = null;
      console.log('  [热点] 已总结到记录末尾，自动挖掘结束。');
    }
  } catch (e) {
    hotspotState.lastError = e.name === 'AbortError' ? '模型响应超时（120 秒）' : (e.message || '挖掘失败');
    console.warn('  [热点] 本轮失败：' + hotspotState.lastError + '（游标未推进，下轮重试）');
  } finally {
    hotspotState.running = false;
    scheduleNextHotspotRun();
    saveHotspotState();
  }
}

function scheduleNextHotspotRun() {
  if (hotspotTimer) clearTimeout(hotspotTimer);
  hotspotTimer = null;
  if (!session || !session.conversation || !session.conversation.messages.length) return;
  if (hotspotState.finished) return;
  hotspotState.nextRunAt = Date.now() + HOTSPOT_INTERVAL_MS;
  hotspotTimer = setTimeout(() => {
    hotspotTimer = null;
    if (!hotspotState.running) runHotspotCycle();
  }, HOTSPOT_INTERVAL_MS);
}

function triggerHotspotCycle() {
  if (hotspotTimer) { clearTimeout(hotspotTimer); hotspotTimer = null; }
  if (hotspotState.running) return;
  runHotspotCycle();
}

function startHotspotScheduler() {
  hotspotState = loadHotspotState();
  // 启动后稍等片刻跑第一轮（给导入/恢复留时间）；会话未导入时调度器空转
  setTimeout(() => {
    if (!hotspotState.running && !hotspotState.finished) runHotspotCycle();
  }, HOTSPOT_FIRST_DELAY_MS);
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || '/', 'http://localhost');
  const pathname = parsed.pathname;
  const query = parsed.searchParams;

  // 媒体原件（图片 / 视频）
  if (pathname.startsWith('/media/')) {
    let name = '';
    try {
      name = decodeURIComponent(pathname.slice('/media/'.length));
    } catch {
      send(res, 400, 'Bad Request', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    const abs = mediaIndex && mediaIndex[String(name).toLowerCase()];
    if (!abs) {
      send(res, 404, 'media not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    serveFile(res, abs);
    return;
  }

  // 头像
  if (pathname.startsWith('/avatars/')) {
    if (!avatarMap) avatarMap = scanAvatars();
    const file = pathname.slice('/avatars/'.length);
    const uinMatch = /^(\d+)\.(jpg|jpeg|png|webp|gif)$/i.exec(file);
    if (uinMatch) {
      const real = avatarMap[uinMatch[1]];
      if (real) {
        serveFile(res, path.join(AVATARS, real));
        return;
      }
      send(res, 404, 'avatar not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    // 也允许直接按文件名取（限定在 data/avatars 内）
    const abs = resolveInside(AVATARS, file);
    if (!abs) {
      send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    serveFile(res, abs);
    return;
  }

  // 接口
  if (pathname.startsWith('/api/')) {
    try {
      const handled = await handleApi(req, res, pathname, query);
      if (!handled) sendJson(res, 404, { ok: false, error: 'no such api' });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message });
    }
    return;
  }

  // 静态（只允许 GET/HEAD）
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method Not Allowed', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }
  const abs = resolveInside(PUBLIC, pathname === '/' ? 'index.html' : pathname);
  if (!abs) {
    send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }
  serveFile(res, abs);
});

/* ---------------- 启动 ---------------- */

let listenPort = DEFAULT_PORT;
let listenTries = MAX_PORT_TRIES;

function onListening() {
  avatarMap = scanAvatars();
  const n = Object.keys(avatarMap).length;
  const url = 'http://127.0.0.1:' + listenPort + '/';
  console.log('');
  console.log('  群聊阅读器已启动');
  console.log('  地址：' + url);
  console.log('  头像：' + (n ? n + ' 个（data/avatars）' : '未准备，放进 data/avatars 后刷新'));
  const roots = EXPORT_ROOTS.filter((p) => fs.existsSync(p));
  console.log('  导出目录：' + (roots.length ? roots[0] : '未找到 QQChatExporter 导出目录'));
  console.log('  停止：Ctrl + C');
  console.log('');

  // 双击 启动.bat 时自动开浏览器
  if (process.argv.indexOf('--open') >= 0) {
    const cmd = process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
    require('child_process').exec(cmd, () => {});
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && listenTries > 0) {
    console.log(`端口 ${listenPort} 已被占用（EADDRINUSE），换 ${listenPort + 1} 重试…`);
    listenTries--;
    listenPort++;
    server.listen(listenPort, '127.0.0.1');
    return;
  }
  console.error('启动失败：', err.message);
  process.exit(1);
});

server.once('listening', onListening);

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  if (i >= 0) {
    const n = Number(process.argv[i + 1]);
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  }
  return DEFAULT_PORT;
})();

listenPort = argPort;
ensureAvatars();
if (restoreSession()) {
  console.log('  已恢复上次导入：' + session.conversation.title + '（' + session.conversation.total + ' 条）');
}
startHotspotScheduler();
server.listen(listenPort, '127.0.0.1');
