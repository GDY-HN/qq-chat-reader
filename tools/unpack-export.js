/*
 * 把 QCE 导出的 streaming zip 解压出来（只取媒体资源，其余不需要）
 *
 * QCE 的"流式导出"会产出一个 zip，里面是：
 *   index.html          它自己的查看页（不需要）
 *   data/               分块数据（不需要）
 *   resources/images/   图片原件（要这个）
 *
 * 用法：
 *   node tools/unpack-export.js                    自动找 exports 下最新的 streaming zip
 *   node tools/unpack-export.js <zip 路径>          指定 zip
 *   node tools/unpack-export.js <zip 路径> --media-only   只要图片，不解网页部分
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const EXPORT_ROOT = path.join(require('os').homedir(), 'Documents', 'QQChatExporter', 'exports');
const ONLY_MEDIA = process.argv.indexOf('--media-only') >= 0;

function findZip() {
  const arg = process.argv[2];
  if (arg && !arg.startsWith('--')) return path.resolve(arg);
  if (!fs.existsSync(EXPORT_ROOT)) return null;
  const zips = fs.readdirSync(EXPORT_ROOT)
    .filter((f) => /\.zip$/i.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(EXPORT_ROOT, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return zips.length ? path.join(EXPORT_ROOT, zips[0].f) : null;
}

let gbk = null;
function decodeName(b, isUtf8) {
  if (isUtf8) return b.toString('utf8');
  try { if (!gbk) gbk = new TextDecoder('gbk'); return gbk.decode(b); } catch { return b.toString('latin1'); }
}

function readCentralDirectory(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip');

  // zip64：条目数 0xffff 时读 zip64 记录
  let total = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) {
    const locPos = buf.readUInt32LE(eocd + 28);
    if (buf.readUInt32LE(locPos) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(locPos + 8));
      if (buf.readUInt32LE(z64) === 0x06064b50) {
        total = Number(buf.readBigUInt64LE(z64 + 32));
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }

  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    let compSize = buf.readUInt32LE(p + 20);
    let uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localOffset = buf.readUInt32LE(p + 42);
    const name = decodeName(buf.slice(p + 46, p + 46 + nameLen), !!(flags & 0x800));

    // zip64 扩展字段
    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOffset === 0xffffffff) {
      let e = p + 46 + nameLen;
      const end = e + extraLen;
      while (e + 4 <= end) {
        const hdrId = buf.readUInt16LE(e);
        const sz = buf.readUInt16LE(e + 2);
        if (hdrId === 0x0001) {
          let q = e + 4;
          if (uncompSize === 0xffffffff) { uncompSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (compSize === 0xffffffff) { compSize = Number(buf.readBigUInt64LE(q)); q += 8; }
          if (localOffset === 0xffffffff) { localOffset = Number(buf.readBigUInt64LE(q)); q += 8; }
          break;
        }
        e += 4 + sz;
      }
    }

    entries.push({ name, method, compSize, uncompSize, localOffset });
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
  throw new Error('不支持的压缩方式 ' + entry.method);
}

(function main() {
  const zipPath = findZip();
  if (!zipPath) {
    console.error('没找到 zip。用法：node tools/unpack-export.js <zip 路径>');
    process.exit(1);
  }

  const outDir = path.join(path.dirname(zipPath), path.basename(zipPath).replace(/\.zip$/i, ''));
  console.log('来源：' + zipPath);
  console.log('解压到：' + outDir);
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length) {
    console.log('目录已存在且非空，跳过。要重来请先手动删掉它。');
    process.exit(0);
  }

  const t0 = Date.now();
  const buf = fs.readFileSync(zipPath);
  console.log('读入 ' + (buf.length / 1024 / 1024).toFixed(0) + 'MB，用时 ' + (Date.now() - t0) + 'ms');

  const entries = readCentralDirectory(buf);
  const targets = entries.filter((e) => !e.name.endsWith('/') && (!ONLY_MEDIA || /^resources\//i.test(e.name)));
  console.log('条目 ' + entries.length + '，需要解压 ' + targets.length + ' 个');

  let done = 0, bytes = 0, failed = 0;
  const t1 = Date.now();
  for (const e of targets) {
    const dest = path.join(outDir, e.name);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, extractEntry(buf, e));
      bytes += e.uncompSize;
      done++;
    } catch (err) {
      failed++;
      if (failed <= 3) console.warn('失败：' + e.name + '（' + err.message + '）');
    }
    if (done % 500 === 0) {
      console.log('  已解压 ' + done + '/' + targets.length + '，' + (bytes / 1024 / 1024).toFixed(0) + 'MB');
    }
  }

  console.log('');
  console.log('完成：' + done + ' 个文件，' + (bytes / 1024 / 1024).toFixed(0) + 'MB，用时 ' + ((Date.now() - t1) / 1000).toFixed(1) + ' 秒');
  if (failed) console.log('失败 ' + failed + ' 个');
  console.log('');
  console.log('现在回阅读器点「导入聊天 → 接入 QCE 导出 → 重新扫描」，再点一次群名即可。');
})();
