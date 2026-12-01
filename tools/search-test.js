/*
 * A03 测试：全库检索
 * 1) search-core 纯函数断言
 * 2) 端到端：拉起真实服务器（自动恢复 data/session.json 的 75917 条），打 /api/search 验收线
 * 运行：node tools/search-test.js
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const SearchCore = require(path.join(__dirname, '..', 'public', 'search-core.js'));

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n       ' + detail : '')); }
}

/* ---------- 1. 纯函数 ---------- */
console.log('=== search-core 纯函数 ===');
const fake = [
  { id: 'a1', sender: '小林', kind: 'message', ts: Date.parse('2026-11-12T09:30:00+08:00'), text: '列表页做好了吗？' },
  { id: 'a2', sender: '阿杰', kind: 'message', ts: Date.parse('2026-11-13T14:00:00+08:00'), text: '看这个 https://example.com/x 很重要' },
  { id: 'a3', sender: '阿杰', kind: 'message', ts: Date.parse('2026-11-13T15:00:00+08:00'), text: '截图在这里', elements: [{ type: 'image' }] },
  { id: 'a4', sender: '机器人', kind: 'system', ts: Date.parse('2026-11-13T16:00:00+08:00'), text: 'xxx 加入群聊' }
];
const r1 = SearchCore.searchMessages(fake, { q: '做好' });
check('关键词命中 1 条', r1.total === 1);
check('片段含命中位置', r1.hits[0].snippet.hitStart >= 0 && r1.hits[0].snippet.hitLen === 2, JSON.stringify(r1.hits[0].snippet));
const r2 = SearchCore.searchMessages(fake, { type: 'image' });
check('类型筛选：图片 1 条', r2.total === 1 && r2.hits[0].id === 'a3');
const r3 = SearchCore.searchMessages(fake, { dateFrom: '2026-11-13', dateTo: '2026-11-13' });
check('单日筛选：13 日 2 条（all 排除系统消息）', r3.total === 2);
const r4 = SearchCore.searchMessages(fake, { type: 'all' });
check('all 不含系统消息', r4.total === 3);
const r5 = SearchCore.searchMessages(fake, { type: 'system' });
check('system 类型可搜', r5.total === 1 && r5.hits[0].type === 'system');
const r6 = SearchCore.searchMessages(fake, { type: 'link' });
check('链接消息归 link', r6.total === 1 && r6.hits[0].id === 'a2');
const r7 = SearchCore.searchMessages(fake, { sender: '小林', q: '做好' });
check('发送人组合筛选', r7.total === 1 && r7.hits[0].id === 'a1');
const sc = SearchCore.senderCounts(fake);
check('发送人统计排序', sc[0].sender === '阿杰' && sc[0].count === 2);

/* ---------- 2. 端到端 ---------- */
const PORT = 4187;
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function main() {
  console.log('\n=== 端到端：/api/search（真实 75917 条会话） ===');
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(PORT)], { stdio: 'pipe' });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => console.log('  [server]', String(d).trim()));

  // 等就绪
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try { const st = await get('/api/status'); up = !!(st.ok && st.session); } catch { /* 还没起 */ }
  }
  if (!up) { console.log('  FAIL 服务器没起来'); server.kill(); process.exit(1); }

  const st = await get('/api/status');
  const total = st.session.total;
  console.log('  会话：' + st.session.title + '，' + total + ' 条');
  check('恢复会话超过 4 万条', total > 40000, '实际 ' + total);

  // 深页关键词：从深处拿一条真实普通消息（非系统）的正文片段当关键词
  const deep = await get('/api/messages?offset=' + Math.max(0, total - 200) + '&limit=200');
  const seed = deep.messages.find((m) => m.kind === 'message' && m.text && m.text.length >= 4);
  check('取得深页种子消息', !!seed, '样本：' + (seed ? seed.id : '无（尾部全是系统消息）'));
  if (!seed) { server.kill(); console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败'); process.exit(1); }
  const keyword = seed.text.trim().slice(0, 12);
  const s1 = await get('/api/search?q=' + encodeURIComponent(keyword) + '&limit=20');
  check('深页关键词能搜到（未加载进页面的消息）', s1.total >= 1 && s1.hits.some((h) => h.id === seed.id),
    '关键词「' + keyword + '」命中 ' + s1.total + ' 条');
  check('搜索接口耗时 < 2000ms', s1.elapsedMs < 2000, '实际 ' + s1.elapsedMs + 'ms');

  // 双向定位
  const loc = await get('/api/locate?id=' + encodeURIComponent(seed.id));
  check('locate 返回索引与命中一致', loc.index === s1.hits.find((h) => h.id === seed.id).index);

  // 单日图片
  const one = await get('/api/messages?offset=0&limit=400');
  const imgMsg = one.messages.find((m) => (m.elements || []).some((e) => e.type === 'image') && m.ts);
  if (imgMsg) {
    const day = new Date(imgMsg.ts);
    const key = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
    const s2 = await get('/api/search?type=image&dateFrom=' + key + '&dateTo=' + key + '&limit=200');
    check('单日图片筛选非空', s2.total > 0, key + ' 命中 ' + s2.total);
    check('单日图片全部落在这天', s2.hits.every((h) => h.type === 'image' && SearchCore.dayKeyOfMsg({ ts: h.ts, timestamp: h.timestamp }) === key));
  } else {
    console.log('  SKIP 前 400 条没有图片消息，单日用例跳过');
  }

  // 发送人组合
  const senders = await get('/api/senders');
  check('发送人列表非空', senders.senders.length > 10, '实际 ' + senders.senders.length);
  const top = senders.senders[0].sender;
  const s3 = await get('/api/search?sender=' + encodeURIComponent(top) + '&limit=50');
  check('按发送人筛选全部正确', s3.total > 0 && s3.hits.every((h) => h.sender === top),
    top + ' 共 ' + s3.total + ' 条');

  // 无结果组合
  const s4 = await get('/api/search?q=' + encodeURIComponent('ZZZZZZZZ不存在的词QQQ'));
  check('无结果返回 0 且不报错', s4.ok && s4.total === 0);

  // 组合：关键词 + 类型 + 日期同时给
  if (imgMsg) {
    const day = new Date(imgMsg.ts);
    const key = day.getFullYear() + '-' + String(day.getMonth() + 1).padStart(2, '0') + '-' + String(day.getDate()).padStart(2, '0');
    const s5 = await get('/api/search?type=image&dateFrom=' + key + '&dateTo=' + key + '&q=' + encodeURIComponent('http'));
    check('三条件组合不报错', s5.ok);
  }

  console.log('\n=== 端到端：/api/day-messages（按天浏览流） ===');
  {
    const d0 = await get('/api/day-messages?idx=0&limit=50');
    check('idx=0 反查所属天', d0.ok && d0.day && d0.dayStart === 0);
    check('idx 模式返回天元数据', d0.total > 0 && typeof d0.prevDay === 'object' || typeof d0.prevDay === 'string' || d0.prevDay === null);
    const d1 = await get('/api/day-messages?day=' + d0.day + '&offset=0&limit=50');
    check('按 day 取当天第一页', d1.ok && (d1.messages || []).length === 50);
    check('当天总数一致', d1.total === d0.total);
    check('首页带出下一天指针', d1.nextDay && d1.nextDay !== d0.day, 'nextDay=' + d1.nextDay);
    // 拉到当天末尾：nextDay 应给出下一天
    const tail = await get('/api/day-messages?day=' + d0.day + '&offset=' + (d0.total - 30) + '&limit=300');
    check('尾段 nextDay 与首页一致', tail.nextDay && tail.nextDay === d1.nextDay);
    // 下一天也能取
    const d2 = await get('/api/day-messages?day=' + tail.nextDay + '&offset=0&limit=50');
    check('下一天可取且 prev 指回', d2.ok && d2.prevDay === d0.day, 'prevDay=' + d2.prevDay);
    // 不存在的天给 prevDay 提示（未来日期之前一定有消息天）
    const nf = await get('/api/day-messages?day=2030-01-01&limit=10');
    check('不存在的天 notFound + prevDay', nf.ok && nf.notFound && !!nf.prevDay);
    const nf2 = await get('/api/day-messages?day=1999-01-01&limit=10');
    check('早于所有消息的天 prevDay 为空', nf2.ok && nf2.notFound && nf2.prevDay === null);
    // idx 模式深页定位：取全库中段某条
    const d3 = await get('/api/day-messages?idx=31735&limit=330');
    check('idx 深页定位返回上下文窗口', d3.ok && (d3.messages || []).length > 0 && d3.messages.length <= 330);
    check('idx 落在返回窗口内', d3.dayStart + d3.offset <= 31735 && 31735 < d3.dayStart + d3.offset + d3.messages.length);
  }

  server.kill();
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：', e); process.exit(1); });
