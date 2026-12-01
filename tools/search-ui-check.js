/*
 * A03 UI 专项：搜索视图交互链路
 * 空状态 → 载示例 → 开搜索 → 关键词命中 → 高亮 → 查看上下文（返回按钮出现）→ 返回恢复结果
 * 运行：先起 server（node server.js），再 node tools/search-ui-check.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = 9335;
const SERVER_PORT = 4173;
const BASE = 'http://127.0.0.1:4173/';
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '\n       ' + detail : '')); }
}
function findBrowser() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('找不到 Edge 或 Chrome');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时：' + label);
    await sleep(120);
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.method + ': ' + msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('页面执行出错：' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    }
    return r.result.value;
  }
  async shot(name) {
    const h = await this.eval('Math.min(document.documentElement.scrollHeight, 4000)');
    const width = await this.eval('document.documentElement.clientWidth');
    const r = await this.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height: h, scale: 1 }
    });
    const file = path.join(__dirname, '..', '_shots', name + '.png');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('       截图 → ' + file);
  }
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { stdio: 'ignore' });
  await sleep(3000);

  const exe = findBrowser();
  const profile = path.join(os.tmpdir(), 'qqcr-search-' + Date.now());
  const child = spawn(exe, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + profile,
    '--window-size=1180,980',
    'about:blank'
  ], { stdio: 'ignore' });

  const wsUrl = await waitFor(async () => {
    try {
      const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
      const page = list.find((t) => t.type === 'page');
      return page ? page.webSocketDebuggerUrl : null;
    } catch { return null; }
  }, 15000, 'Edge 调试端口就绪');

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  const cdp = new CDP(ws);
  await cdp.send('Page.enable');

  console.log('\n=== A03 · 搜索视图交互 ===');
  await cdp.send('Page.navigate', { url: BASE });
  await waitFor(() => cdp.eval('document.readyState === "complete"'), 8000, '首屏 load');
  await sleep(350);

  // 载示例（12 条，含「这个版本什么时候能提测？」）
  await cdp.eval('document.getElementById("btnSample").click()');
  await sleep(250);

  // 打开搜索视图：顶栏内联输入框输入 → 防抖自动打开+搜索
  await cdp.eval('const si=document.getElementById("searchInline"); si.value="做好"; si.dispatchEvent(new Event("input"))');
  await sleep(750);
  check('搜索视图打开', (await cdp.eval('!document.getElementById("searchView").hidden')));
  check('聊天流被覆盖', (await cdp.eval('document.getElementById("stream").hidden')));

  // 关键词搜索（示例里「做好」出现 2 次：列表页做好了吗 / 我先把页面做好）
  await cdp.eval('document.getElementById("searchQ").value = "做好"');
  await cdp.eval('document.getElementById("btnRunSearch").click()');
  await sleep(300);
  const meta = await cdp.eval('document.getElementById("searchMeta").textContent');
  check('命中统计显示', /命中\s*2 条/.test(meta), meta);
  const rows = await cdp.eval('document.querySelectorAll(".hit-row").length');
  check('结果行渲染', rows === 2, '实际 ' + rows + ' 行');
  const mark = await cdp.eval('!!document.querySelector(".hit-snippet mark") && document.querySelector(".hit-snippet mark").textContent');
  check('命中词高亮为「做好」', mark === '做好', '实际 ' + JSON.stringify(mark));
  await cdp.shot('13-search-results');

  // 查看上下文：返回按钮出现，消息流恢复，目标消息有高亮
  await cdp.eval('document.querySelector("[data-action=hit-context]").click()');
  await sleep(500);
  check('跳转后返回按钮出现', (await cdp.eval('!document.getElementById("btnBackToSearch").hidden')));
  check('搜索视图隐藏、聊天流恢复', (await cdp.eval('document.getElementById("searchView").hidden && !document.getElementById("stream").hidden')));
  const flashed = await cdp.eval('!!document.querySelector(".is-flash")');
  check('目标消息高亮（is-flash）', flashed);
  await cdp.shot('14-search-context');

  // 返回恢复
  await cdp.eval('document.getElementById("btnBackToSearch").click()');
  await sleep(200);
  check('返回后搜索视图恢复', (await cdp.eval('!document.getElementById("searchView").hidden')));
  check('返回后结果还在', (await cdp.eval('document.querySelectorAll(".hit-row").length')) >= 1);

  // ESC 关闭回到聊天流
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(200);
  check('ESC 关闭搜索视图', (await cdp.eval('document.getElementById("searchView").hidden && !document.getElementById("stream").hidden')));

  // 无结果空态
  await cdp.eval('const si2=document.getElementById("searchInline"); si2.value=""; si2.dispatchEvent(new Event("input"))');
  await sleep(750);
  await cdp.eval('const si3=document.getElementById("searchInline"); si3.value="做好"; si3.dispatchEvent(new Event("input"))');
  await sleep(750);
  // 诊断：从 localStorage 拿真实会话数据，手动跑一次同样的搜索
  const diag = await cdp.eval(`(() => {
    const raw = localStorage.getItem('qq-chat-reader:state:v1');
    const d = raw ? JSON.parse(raw) : null;
    const msgs = (d && d.conversation && d.conversation.messages) || [];
    const sc = window.SearchCore;
    const r = sc ? sc.searchMessages(msgs, { q: '版本', type: 'all' }) : null;
    return JSON.stringify({
      scLoaded: !!sc,
      convSource: d && d.conversation ? d.conversation.source : null,
      msgCount: msgs.length,
      firstText: msgs[0] ? msgs[0].text.slice(0, 30) : null,
      firstKind: msgs[0] ? msgs[0].kind : null,
      firstTs: msgs[0] ? msgs[0].ts : null,
      manualTotal: r ? r.total : 'NO-SC'
    });
  })()`);
  console.log('       诊断：' + diag);
  await cdp.eval('document.getElementById("searchQ").value = "ZZZZ不存在的词"');
  await cdp.eval('document.getElementById("btnRunSearch").click()');
  await sleep(250);
  const emptyMeta = await cdp.eval('document.getElementById("searchMeta").textContent');
  check('无结果给出提示', /没有命中/.test(emptyMeta), emptyMeta);
  check('清空条件可用', (await cdp.eval('document.getElementById("btnClearSearch").click(); document.getElementById("searchQ").value')) === '');

  await cdp.shot('15-search-empty');

  child.kill();
  server.kill();
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e.message); process.exit(1); });
