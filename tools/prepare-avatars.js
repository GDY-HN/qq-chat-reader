/*
 * 把 QCE 导出的头像 zip 拆成 data/avatars/<uin>.jpg
 *
 * 平时不用单独跑：双击「启动.bat」时服务器会自己检查头像目录，
 * 空着就自动解包。这个脚本用于手动补一次或换了导出包之后重跑。
 *
 * 用法：node tools/prepare-avatars.js [zip 路径]
 *      不给路径时，自动在 Documents\QQChatExporter\exports\avatars 里找第一个 zip
 */
'use strict';

const path = require('path');
const { findDefaultZip, unpackAvatars } = require('../lib/avatar-unpack.js');

const DEST = path.join(__dirname, '..', 'data', 'avatars');

(function main() {
  const zipPath = process.argv[2] ? path.resolve(process.argv[2]) : findDefaultZip();
  if (!zipPath) {
    console.error('没找到头像 zip。把路径作为参数传进来：node tools/prepare-avatars.js <zip>');
    process.exit(1);
  }
  console.log('读取：' + zipPath);
  const r = unpackAvatars(zipPath, DEST);
  console.log('写入 ' + r.written + ' 个头像，跳过 ' + r.skipped + ' 个（共 ' + r.total + ' 个条目）');
  console.log('目录：' + DEST);
})();
