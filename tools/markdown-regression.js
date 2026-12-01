/*
 * A02 回归：Markdown 聊天导出导入
 * 样本：chat-export-2026-11-13.md（花导出的对话记录，44 段发言）
 * 验收线（项目书 A02）：郭与花各 22 段，段内换行保留，二次导入不翻倍。
 * 运行：node tools/markdown-regression.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Parser = require(path.join(__dirname, '..', 'public', 'parser.js'));

const SAMPLE = process.argv[2];
if (!SAMPLE) {
  console.log('用法：node tools\\markdown-regression.js <Markdown 聊天导出文件>');
  console.log('（样本含真实聊天内容，不入公开仓库，放在本机任意路径传入即可）');
  process.exit(0);
}

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n       ' + detail : '')); }
}

if (!fs.existsSync(SAMPLE)) {
  console.log('样本不存在：' + SAMPLE);
  process.exit(1);
}
const raw = fs.readFileSync(SAMPLE, 'utf8');

/* 1. 主样本解析 */
const r1 = Parser.parseChatText(raw, { source: 'text' });
const msgs = r1.messages;
const report = r1.report;

console.log('=== A02 · Markdown 导出导入 ===');
console.log('  report.mode = ' + report.mode);
console.log('  消息数 = ' + report.messageCount);
console.log('  说话人分布 = ' + JSON.stringify(report.speakers || {}));

check('进入 markdown 解析模式', report.mode === 'markdown');
check('解析出 44 条消息（44 段发言）', msgs.length === 44, '实际 ' + msgs.length);
check('郭 22 段', (report.speakers['郭'] || 0) === 22, '实际 ' + (report.speakers['郭'] || 0));
check('花 22 段', (report.speakers['花'] || 0) === 22, '实际 ' + (report.speakers['花'] || 0));
check('说话人全部识别（无未知成员）', msgs.every((m) => m.senderKnown && (m.sender === '郭' || m.sender === '花')));
check('第 1 条是郭', msgs[0] && msgs[0].sender === '郭');
check('第 2 条是花', msgs[1] && msgs[1].sender === '花');
check('顺序交替无连续同人（合并后）', (() => {
  for (let i = 1; i < msgs.length; i++) {
    if (msgs[i].sender === msgs[i - 1].sender) return false;
  }
  return true;
})());

/* 2. 段内换行保留：花的长回复含列表与空行 */
const longMsg = msgs.reduce((a, b) => (b.text.length > (a ? a.text.length : 0) ? b : a), null);
check('存在含换行的长消息', longMsg && longMsg.text.indexOf('\n') >= 0);
if (longMsg) {
  console.log('  最长消息：' + longMsg.sender + '，' + longMsg.text.length + ' 字符，'
    + longMsg.text.split('\n').length + ' 行');
}

/* 3. 正文保真：抽查首条与末条原文 */
check('首条含 skill 路径原文', msgs[0] && msgs[0].text.indexOf('cjk-text-format') >= 0,
  JSON.stringify((msgs[0] || {}).text || '').slice(0, 120));
check('末条不是分隔线残留', msgs[msgs.length - 1] && !/^-{3,}$/.test(msgs[msgs.length - 1].text));
check('无消息正文含「**郭：」头残留', msgs.every((m) => !/^\*\*[^*]+：\*\*\s*$/.test(m.text)));

/* 4. 二次导入不翻倍：同一文件的指纹相同，前端按指纹拦截 */
const fp1 = Parser.fingerprint(raw);
const fp2 = Parser.fingerprint(raw);
check('同一文件指纹一致', fp1 === fp2);

/* 5. 小样本：带内容头、代码块、标题引用剥离 */
const small = Parser.parseChatText([
  '# 对话记录',
  '> 说明文字',
  '',
  '---',
  '',
  '**阿杰：**',
  '',
  '第一段话。',
  '',
  '---',
  '',
  '**小林：**',
  '',
  '看这段代码：',
  '```',
  '**这不是说话人**',
  '--- 也不是分隔线',
  '```',
  '完事。',
  '',
  '---'
].join('\n'), { source: 'text' });
check('小样本 2 条消息', small.messages.length === 2, '实际 ' + small.messages.length);
check('小样本说话人正确', small.messages[0].sender === '阿杰' && small.messages[1].sender === '小林');
check('标题与引用不进正文', small.messages[0].text === '第一段话。',
  JSON.stringify(small.messages[0].text));
check('代码块内容保留且不被切割', small.messages[1].text.indexOf('**这不是说话人**') >= 0
  && small.messages[1].text.indexOf('--- 也不是分隔线') >= 0,
  JSON.stringify(small.messages[1].text));

/* 6. 回归：旧文本格式不受影响（解析器仍认「10:20 阿杰  内容」） */
const legacy = Parser.parseChatText('10:20 阿杰  列表页做好了吗？\n10:21 小林  先用模拟数据。\n', { source: 'text' });
check('旧格式仍 2 条', legacy.messages.length === 2);
check('旧格式说话人不变', legacy.messages[0].sender === '阿杰');

console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
process.exit(fail ? 1 : 0);
