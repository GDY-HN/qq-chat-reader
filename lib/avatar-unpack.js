/*
 * 拆 QCE 导出的头像 zip
 *
 * zip 里的文件名是「昵称_QQ号.jpg」，昵称可能是 GBK 编码的中文，
 * 系统 tar / 资源管理器都可能解不开，所以这里直接读 zip 结构、
 * 按 QQ 号重命名后落盘。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const DEFAULT_ZIP_DIRS = [
  path.join(os.homedir(), 'Documents', 'QQChatExporter', 'exports', 'avatars'),
  path.join(os.homedir(), 'Documents', 'QQChatExporter', 'Exports', 'avatars')
];

/** 在默认位置找第一个头像 zip */
function findDefaultZip() {
  for (const dir of DEFAULT_ZIP_DIRS) {
    if (!fs.existsSync(dir)) continue;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const f = names.find((x) => /\.zip$/i.test(x));
    if (f) return path.join(dir, f);
  }
  return null;
}

let gbk = null;
function decodeName(buf, isUtf8) {
  if (isUtf8) return buf.toString('utf8');
  try {
    if (!gbk) gbk = new TextDecoder('gbk');
    return gbk.decode(buf);
  } catch {
    return buf.toString('latin1');
  }
}

function readCentralDirectory(buf) {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip：找不到中央目录');

  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOffset;

  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const nameBuf = buf.slice(p + 46, p + 46 + nameLen);
    entries.push({
      name: decodeName(nameBuf, !!(flags & 0x800)),
      method,
      compSize,
      localOffset
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractEntry(buf, entry) {
  const p = entry.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new Error('本地头损坏：' + entry.name);
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const data = buf.slice(start, start + entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return zlib.inflateRawSync(data);
  throw new Error('不支持的压缩方式 ' + entry.method + '：' + entry.name);
}

/**
 * 把 zip 里的头像按 QQ 号写成 <destDir>/<uin>.jpg
 * 返回 { written, skipped, total }
 */
function unpackAvatars(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  const entries = readCentralDirectory(buf);
  fs.mkdirSync(destDir, { recursive: true });

  let written = 0, skipped = 0;
  for (const e of entries) {
    if (e.name.endsWith('/')) continue;
    const m = /_(\d+)\.(jpg|jpeg|png|webp|gif)$/i.exec(e.name);
    if (!m) { skipped++; continue; }
    const out = path.join(destDir, m[1] + '.' + m[2].toLowerCase());
    if (fs.existsSync(out)) { skipped++; continue; }
    try {
      fs.writeFileSync(out, extractEntry(buf, e));
      written++;
    } catch {
      skipped++;
    }
  }
  return { written, skipped, total: entries.length };
}

/** 头像目录里已有多少个 */
function countAvatars(destDir) {
  try {
    return fs.readdirSync(destDir).length;
  } catch {
    return 0;
  }
}

module.exports = { findDefaultZip, unpackAvatars, countAvatars };
