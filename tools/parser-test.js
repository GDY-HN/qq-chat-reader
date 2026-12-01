/*
 * 解析器自测：node tools/parser-test.js
 * 覆盖几种常见的群聊复制粘贴形态，打印解析结果，人工核对。
 */
'use strict';

const path = require('path');
const Parser = require(path.join(__dirname, '..', 'public', 'parser.js'));

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ok   ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (detail ? '\n       ' + detail : ''));
  }
}

function show(title, raw) {
  console.log('\n=== ' + title + ' ===');
  const { messages, report } = Parser.parseChatText(raw);
  console.log(JSON.stringify(report));
  messages.forEach((m) => {
    console.log(`  #${m.sourceOrder} [${m.timestamp || '-'}] ${m.sender}: ${JSON.stringify(m.text)}`);
  });
  return { messages, report };
}

/* 1. 任务书里的样例：时间 + 昵称 + 两空格 + 内容 */
const a = show('A 行内完整', `10:20 阿杰  列表页做好了吗？
10:21 小林  先用模拟数据，明天再联调。
10:22 阿杰  好，我先把页面做好。`);
check('A 三条消息', a.messages.length === 3);
check('A 消息 1 发送者', a.messages[0] && a.messages[0].sender === '阿杰');
check('A 消息 1 时间', a.messages[0] && a.messages[0].timestamp === '10:20');
check('A 消息 1 正文', a.messages[0] && a.messages[0].text === '列表页做好了吗？');
check('A 消息 2 正文', a.messages[1] && a.messages[1].text === '先用模拟数据，明天再联调。');
check('A 顺序正确', a.messages.map((m) => m.sender).join(',') === '阿杰,小林,阿杰');

/* 2. 时间 + 昵称 独立一行，正文在下一行 */
const b = show('B 双行头', `10:20 阿杰
列表页做好了吗？
10:21 小林
先用模拟数据。`);
check('B 两条消息', b.messages.length === 2);
check('B 第一条正文挂到下一行', b.messages[0] && b.messages[0].text === '列表页做好了吗？');
check('B 第二条正文', b.messages[1] && b.messages[1].text === '先用模拟数据。');

/* 3. 多行正文续接 */
const c = show('C 多行正文', `21:06 老周
我这边测试用例已经写完了。
这几个是主流程。`);
check('C 一条消息', c.messages.length === 1);
check('C 保留换行', c.messages[0] && c.messages[0].text.split('\n').length === 2);

/* 4. 昵称：内容 冒号式，无时间 */
const d = show('D 冒号式', `阿杰：列表页做好了吗？
小林：先用模拟数据。`);
check('D 两条消息', d.messages.length === 2);
check('D 冒号切分', d.messages[0] && d.messages[0].sender === '阿杰' && d.messages[0].text === '列表页做好了吗？');
check('D 无时间计入报告', d.report.unknownTime === 2);

/* 5. 完整日期时间 */
const e = show('E 完整日期', `2026-11-20 21:04:12 阿杰  这个版本什么时候能提测？`);
check('E 时间带日期', e.messages[0] && e.messages[0].timestamp === '2026-11-20 21:04:12');

/* 6. 纯文本无任何格式：不能崩，逐行成条 */
const f = show('F 无格式', `今天天气不错
下午开会记得带材料`);
check('F 至少产出消息', f.messages.length >= 1);
check('F 不抛异常', true);

/* 7. 空文本 */
const g = Parser.parseChatText('');
check('G 空文本返回 0 条', g.messages.length === 0);

/* 8. 表情与中文标点原样保留 */
const h = show('H 表情保留', `10:30 小美  收到啦 🎉 明天见!`);
check('H 表情保留', h.messages[0] && h.messages[0].text.includes('🎉'));
check('H 半角感叹号保留', h.messages[0] && h.messages[0].text.includes('!'));

/* 9. 同一份内容指纹稳定 */
const raw1 = '10:20 阿杰  你好';
check('I 指纹稳定', Parser.fingerprint(raw1) === Parser.fingerprint(raw1.replace(/\n$/, '')));
check('I 不同内容指纹不同', Parser.fingerprint(raw1) !== Parser.fingerprint('10:21 阿杰  你好'));

/* 10. ID 唯一 */
const ids = a.messages.map((m) => m.id);
check('J ID 唯一', new Set(ids).size === ids.length);

console.log('\n----- 结果：' + pass + ' 通过 / ' + fail + ' 失败 -----');
process.exit(fail ? 1 : 0);
