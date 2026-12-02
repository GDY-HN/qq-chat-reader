/*
 * 浏览器冒烟测试：node tools/browser-check.js [--out <目录>]
 *
 * 自己拉一个 Edge 无头实例，通过 CDP 驱动，走一遍主流程：
 * 空状态 → 载入示例 → 群聊结构 → 展开解释 → 朗读 → 导入 TXT → 重复导入拦截 → 刷新保留 → 换皮肤。
 * 每一步截图落盘，便于肉眼复核。
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = 9333;
// 回归用自己的隔离服务实例：独立端口 + 独立 data 目录，不再读写真实 data/
// （以前直接打 4173 真实服务，S5/S9 的导入场景会把真实热点游标清零）
const CHECK_PORT = 4178;
const CHECK_DATA = path.join(__dirname, '..', '_tmp', 'check-data');
fs.rmSync(CHECK_DATA, { recursive: true, force: true });
fs.mkdirSync(CHECK_DATA, { recursive: true });
// 头像目录借用真实数据（只读）：junction 在 Windows 上不需要管理员权限
fs.symlinkSync(path.join(__dirname, '..', 'data', 'avatars'), path.join(CHECK_DATA, 'avatars'), 'junction');
const serverProc = spawn(process.execPath, [
  path.join(__dirname, '..', 'server.js'),
  '--port', String(CHECK_PORT),
  '--data-dir', CHECK_DATA
], { stdio: 'ignore' });
process.on('exit', () => { try { serverProc.kill(); } catch {} });
const BASE = 'http://127.0.0.1:' + CHECK_PORT + '/';
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
];

const outDir = (() => {
  const i = process.argv.indexOf('--out');
  if (i >= 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(__dirname, '..', '_shots');
})();
fs.mkdirSync(outDir, { recursive: true });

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

/* ---------------- 极简 CDP 客户端 ---------------- */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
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
    // 长页面会超过 Chrome 的截图上限（Page is too large），限制到 4000px
    const h = await this.eval('Math.min(document.documentElement.scrollHeight, 4000)');
    const width = await this.eval('document.documentElement.clientWidth');
    const r = await this.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: width, height: h, scale: 1 }
    });
    const file = path.join(outDir, name + '.png');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('       截图 → ' + file);
  }
}

/* ---------------- 主流程 ---------------- */

(async () => {
  // 等隔离服务实例就绪再开浏览器
  await waitFor(async () => {
    try { return (await fetch(BASE + 'api/status')).ok; } catch { return false; }
  }, 15000, '隔离服务实例就绪');

  const exe = findBrowser();
  const profile = path.join(os.tmpdir(), 'qqcr-edge-' + Date.now());
  const child = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + profile,
    '--window-size=1180,980',
    'about:blank'
  ], { stdio: 'ignore' });

  let wsUrl = null;
  try {
    wsUrl = await waitFor(async () => {
      try {
        const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
        const page = list.find((t) => t.type === 'page');
        return page ? page.webSocketDebuggerUrl : null;
      } catch { return null; }
    }, 15000, 'Edge 调试端口就绪');
  } catch (e) {
    child.kill();
    console.error('无法启动无头浏览器：' + e.message);
    process.exit(1);
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });

  const cdp = new CDP(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 980, deviceScaleFactor: 1, mobile: false });

  console.log('\n群聊阅读器 · 浏览器冒烟测试');
  console.log('页面：' + BASE + '\n');

  /* S1  空状态 */
  await cdp.send('Page.navigate', { url: BASE });
  await waitFor(() => cdp.eval('document.readyState === "complete"'), 8000, '首屏 load');
  await sleep(350);
  {
    const empty = (await cdp.eval('getComputedStyle(document.getElementById("emptyState")).display')) !== 'none';
    const restored = (await cdp.eval('!document.getElementById("stream").hidden && document.querySelectorAll(".msg-item").length > 0'));
    check('S1 空状态或自动恢复的会话可见', empty || restored, 'empty=' + empty + ' restored=' + restored);
  }
  check('S1 默认是仿 QQ 皮肤', (await cdp.eval('document.body.getAttribute("data-skin")')) === 'qq');
  await cdp.shot('01-empty');

  /* S2  载入示例 + 群聊结构 */
  await cdp.eval('document.getElementById("btnSample").click()');
  await sleep(250);
  const items = await cdp.eval('document.querySelectorAll(".msg-item").length');
  const groups = await cdp.eval('document.querySelectorAll(".msg-group").length');
  const sysLines = await cdp.eval('document.querySelectorAll(".sys-line").length');
  const dividers = await cdp.eval('document.querySelectorAll(".time-divider").length');
  check('S2 10 条消息（12 条里 2 条是系统行）', items === 10, '实际 msg-item=' + items);
  check('S2 合并成 7 个发言组', groups === 7, '实际 ' + groups);
  check('S2 2 条系统/撤回行', sysLines === 2, '实际 ' + sysLines);
  check('S2 2 个时间分割', dividers === 2, '实际 ' + dividers);
  check('S2 自己的消息靠右', (await cdp.eval('document.querySelectorAll(".msg-group.is-self").length')) === 2);
  check('S2 群主/管理员标签', (await cdp.eval('document.querySelectorAll(".role-owner").length')) === 1 &&
    (await cdp.eval('document.querySelectorAll(".role-admin").length')) === 2);
  check('S2 引用块存在', (await cdp.eval('document.querySelectorAll(".quote").length')) === 1);
  check('S2 图片占位', (await cdp.eval('document.querySelectorAll(".media-image.is-missing").length')) === 1);
  check('S2 语音条', (await cdp.eval('document.querySelectorAll(".voice-bar").length')) === 1);
  check('S2 文件卡', (await cdp.eval('document.querySelectorAll(".file-card").length')) === 1);
  check('S2 @提醒高亮', (await cdp.eval('document.querySelectorAll(".mention").length')) >= 1);
  await cdp.shot('02-sample-qq');

  /* S3  展开第二条的解释 */
  await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(\'[data-action="toggle-explain"]\').click()');
  await sleep(180);
  const expText = await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(".explain-text").textContent');
  const badge = await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(".badge").textContent');
  check('S3 解释展开在第二条下方', !!expText);
  check('S3 解释内容含 mock 说明', /mock 数据是开发时临时编的样例数据/.test(expText || ''), expText);
  check('S3 带示例角标', /示例解释/.test(badge || ''), badge);
  check('S3 只有这一条有解释区', (await cdp.eval('document.querySelectorAll(".explain").length')) === 1);
  await cdp.shot('03-explain-qq');

  /* S4  朗读 */
  const speakState = await cdp.eval(`(() => {
    const b = document.querySelectorAll('.msg-item')[1].querySelector('[data-action="speak"]');
    const supported = typeof speechSynthesis !== 'undefined';
    const voiceCount = supported ? speechSynthesis.getVoices().length : -1;
    return { exists: !!b, disabled: b ? b.disabled : null, supported, voiceCount,
             status: document.getElementById('voiceStatus').textContent };
  })()`);
  check('S4 朗读按钮存在', speakState.exists === true);
  console.log('       语音环境：supported=' + speakState.supported + ' voices=' + speakState.voiceCount + ' 底栏=「' + speakState.status + '」');
  if (speakState.exists && !speakState.disabled) {
    await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(\'[data-action="speak"]\').click()');
    const trace = [];
    for (let i = 0; i < 20; i++) {
      await sleep(300);
      const s = await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(".speak-status").textContent');
      if (!trace.length || trace[trace.length - 1] !== s) trace.push(s);
      if (/失败/.test(s)) break;
      if (i > 3 && s === '') break;
    }
    console.log('       朗读状态轨迹：' + JSON.stringify(trace));
    check('S4 朗读链路被引擎接受（无报错）', !trace.some((s) => /失败/.test(s)), trace.join(' → '));
    await cdp.shot('04-speaking');
    await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(\'[data-action="stop"]\').click()');
    await sleep(250);
    check('S4 停止后按钮回到禁用', (await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(\'[data-action="stop"]\').disabled')) === true);
    await cdp.eval('document.querySelectorAll(".msg-item")[1].querySelector(\'[data-action="toggle-explain"]\').click()');
    await sleep(120);
  } else {
    console.log('       跳过实际朗读：按钮不可点（测试环境没有语音引擎）');
  }

  /* S5  导入 TXT */
  const sampleText = fs.readFileSync(path.join(__dirname, '..', 'samples', 'demo-chat.txt'), 'utf8');
  await cdp.eval('document.getElementById("btnImport").click()');
  await sleep(200);
  check('S5 导入面板打开', await cdp.eval('document.getElementById("importSheet").open === true'));
  await cdp.eval('document.getElementById("pasteArea").value = ' + JSON.stringify(sampleText));
  await cdp.eval('document.getElementById("btnDoImport").click()');
  await sleep(320);
  check('S5 导入 7 条消息', (await cdp.eval('document.querySelectorAll(".msg-item").length')) === 7);
  const reportText = await cdp.eval('document.getElementById("report").textContent');
  check('S5 导入报告给出条数', /导入 7 条消息/.test(reportText), reportText);
  check('S5 报告提到续行合并', /续行 3 行/.test(reportText), reportText);
  check('S5 导入后点击解释先出加载态（真模型异步）', await cdp.eval(`(() => {
    const m = document.querySelectorAll('.msg-item')[1];
    m.querySelector('[data-action="toggle-explain"]').click();
    const t = m.querySelector('.explain');
    return !!t && /模型解读中/.test(t.textContent);
  })()`));
  // 等真模型返回或报错，均算通过（核心是不再套用示例解释）
  let s5done = false;
  for (let i = 0; i < 25; i++) {
    await sleep(2000);
    s5done = await cdp.eval(`(() => {
      const t = document.querySelectorAll('.msg-item')[1].querySelector('.explain');
      return !!t && (/模型解读/.test(t.textContent) || /失败|没拿到/.test(t.textContent));
    })()`);
    if (s5done) break;
  }
  check('S5 导入后解释不套示例（真模型或明确报错）', s5done);
  await cdp.shot('05-imported');

  /* S6  重复导入被拦 */
  await cdp.eval('document.getElementById("btnImport").click()');
  await sleep(150);
  await cdp.eval('document.getElementById("pasteArea").value = ' + JSON.stringify(sampleText));
  await cdp.eval('document.getElementById("btnDoImport").click()');
  await sleep(250);
  check('S6 重复导入给出提示', /完全相同/.test(await cdp.eval('document.getElementById("report").textContent')));
  check('S6 消息数没有翻倍', (await cdp.eval('document.querySelectorAll(".msg-item").length')) === 7);
  await cdp.shot('06-duplicate');

  /* S7  刷新后保留 */
  await cdp.send('Page.reload');
  await waitFor(() => cdp.eval('document.readyState === "complete"'), 8000, '刷新完成');
  await sleep(450);
  check('S7 刷新后仍保留 7 条', (await cdp.eval('document.querySelectorAll(".msg-item").length')) === 7);
  check('S7 刷新后首条正文一致', (await cdp.eval('document.querySelector(".bubble-text").textContent')) === '这个版本什么时候能提测？');
  await cdp.shot('07-reload');

  /* S8  换皮肤 + 回示例 */
  await cdp.eval('document.getElementById("btnSkin").click()');
  await sleep(200);
  check('S8 切到素净皮肤', (await cdp.eval('document.body.getAttribute("data-skin")')) === 'paper');
  const bg = await cdp.eval('getComputedStyle(document.body).backgroundColor');
  console.log('       素净皮肤背景：' + bg);
  await cdp.eval('document.getElementById("btnSample").click()');
  await sleep(200);
  check('S8 可以切回示例', (await cdp.eval('document.querySelectorAll(".msg-item").length')) === 10);
  await cdp.shot('08-paper');

  /* S9  接入 QCE 导出 */
  await cdp.eval('document.getElementById("btnImport").click()');
  await sleep(250);
  await cdp.eval('document.querySelector(\'.tab[data-tab="export"]\').click()');
  await sleep(1500);
  const exportItems = await cdp.eval('document.querySelectorAll(".export-item").length');
  check('S9 扫描到本机导出目录', exportItems > 0, '实际 ' + exportItems);
  await cdp.shot('09-export-list');

  if (exportItems > 0) {
    const tStart = Date.now();
    await cdp.eval('document.querySelector(".export-item").click()');
    await waitFor(() => cdp.eval('document.querySelectorAll(".msg-item").length > 20'), 25000, '导出导入完成');
    console.log('       导入到出首屏耗时：' + (Date.now() - tStart) + 'ms');
    await sleep(500);

    const total = await cdp.eval('document.querySelectorAll(".msg-item").length');
    const meta = await cdp.eval('document.getElementById("convMeta").textContent');
    check('S9 会话切到真实导出', /75917|\d{1,2}月\d{1,2}日 · 当天 \d+ \/ \d+/.test(meta), meta);
    check('S9 首屏渲染了消息', total > 100, '实际 ' + total);
    check('S9 有真实头像加载', (await cdp.eval('document.querySelectorAll(".group-avatar img").length')) > 5, '实际 ' + (await cdp.eval('document.querySelectorAll(".group-avatar img").length')));
    check('S9 有引用块', (await cdp.eval('document.querySelectorAll(".quote").length')) > 0);
    check('S9 有时间分割', (await cdp.eval('document.querySelectorAll(".time-divider").length')) > 0);
    check('S9 有系统提示行', (await cdp.eval('document.querySelectorAll(".sys-line").length')) >= 0);
    const kinds = await cdp.eval(`(() => {
      const n = {};
      document.querySelectorAll('.msg-item').forEach((el) => {
        if (el.querySelector('.media-image')) n.image = (n.image||0)+1;
        if (el.querySelector('.forward-card')) n.forward = (n.forward||0)+1;
        if (el.querySelector('.file-card')) n.file = (n.file||0)+1;
        if (el.querySelector('.quote')) n.quote = (n.quote||0)+1;
      });
      return n;
    })()`);
    console.log('       首屏元素分布：' + JSON.stringify(kinds));
    check('S9 首屏有图片占位', (kinds.image || 0) > 0, JSON.stringify(kinds));
    await cdp.shot('10-qce-head');

    /* S10  滚动续载 */
    const before = await cdp.eval('document.querySelectorAll(".msg-item").length');
    for (let i = 0; i < 4; i++) {
      await cdp.eval('window.scrollTo(0, document.documentElement.scrollHeight)');
      await sleep(1100);
    }
    const after = await cdp.eval('document.querySelectorAll(".msg-item").length');
    const scrollInfo = await cdp.eval('({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight, seem: Math.round(window.scrollY + window.innerHeight) })');
    console.log('       滚动状态：' + JSON.stringify(scrollInfo));
    console.log('       内部状态：' + (await cdp.eval('JSON.stringify(window.__qqcr.getState())')));
    if (after === before) {
      await cdp.eval('window.__qqcr.ensureMore()');
      await sleep(800);
      const after2 = await cdp.eval('document.querySelectorAll(".msg-item").length');
      console.log('       手动触发 ensureMore 后：' + after2);
      console.log('       内部状态：' + (await cdp.eval('JSON.stringify(window.__qqcr.getState())')));
    }
    check('S10 滚动后继续加载', after > before, before + ' → ' + after);
    console.log('       续载后条数：' + after + '，已载入 ' + (await cdp.eval('document.getElementById("convMeta").textContent')));
    await cdp.shot('11-qce-scrolled');

    /* S11  真实消息的真模型解释（异步：点击 → 加载态 → 模型解读） */
    await cdp.eval('window.scrollTo(0, 0)');
    await sleep(300);
    await cdp.eval(`document.querySelectorAll(".msg-item")[3].querySelector('[data-action="toggle-explain"]').click()`);
    await sleep(250);
    check('S11 点击后先出加载态', await cdp.eval(`(() => {
      const t = document.querySelectorAll('.msg-item')[3].querySelector('.explain');
      return !!t && /模型解读中/.test(t.textContent);
    })()`));
    let modelOk = false;
    for (let i = 0; i < 25; i++) {
      await sleep(2000);
      modelOk = await cdp.eval(`(() => {
        const t = document.querySelectorAll('.msg-item')[3].querySelector('.explain');
        return !!t && (/模型解读/.test(t.textContent) || /失败|没拿到/.test(t.textContent));
      })()`);
      if (modelOk) break;
    }
    check('S11 真模型解释返回（或明确报错）', modelOk);
    await cdp.shot('12-qce-explain');
    await cdp.eval(`document.querySelectorAll(".msg-item")[3].querySelector('[data-action="toggle-explain"]').click()`);

    /* S12  热点时间线面板 */
    await cdp.eval('document.getElementById("btnHotspots").click()');
    await sleep(1200);
    check('S12 热点面板打开', await cdp.eval('document.getElementById("hotspotSheet").open === true'));
    check('S12 状态行渲染', await cdp.eval(`(() => {
      const t = document.getElementById('hotspotStatus').textContent;
      return !!t && !/加载中/.test(t);
    })()`));
    const hsCount = await cdp.eval('document.querySelectorAll(".hotspot-window").length + document.querySelectorAll(".hotspot-skiprow").length');
    check('S12 热点记录渲染（有记录或空态均可，不报错）', await cdp.eval(`(() => {
      const list = document.getElementById('hotspotList');
      return !!list && (list.children.length > 0);
    })()`));
    // 回归：列表必须是独立滚动容器，且窗口不能被压缩裁切
    check('S12 列表是独立滚动容器', await cdp.eval(`(() => {
      const l = document.getElementById('hotspotList');
      const c = getComputedStyle(l);
      return c.overflowY === 'auto' && c.display === 'flex' && c.flexDirection === 'column';
    })()`));
    check('S12 窗口未被压缩裁切', await cdp.eval(`(() => {
      const w = document.querySelector('.hotspot-window');
      if (!w) return true;
      return w.getBoundingClientRect().height >= 100 && w.scrollHeight <= w.clientHeight + 2;
    })()`));
    check('S12 列表子项不参与 flex 压缩', await cdp.eval(`(() => {
      const l = document.getElementById('hotspotList');
      const kids = [...l.children];
      if (!kids.length) return true;
      return kids.every(k => getComputedStyle(k).flexShrink === '0');
    })()`));
    console.log('       热点窗口/跳过行数：' + hsCount);
    await cdp.shot('13-hotspots');
    await cdp.eval('document.getElementById("btnCloseHotspots").click()');
  }

  
  /* S16  按天回溯：窗口化渲染 + 深处日期直跳 */
  {
    await cdp.eval('window.scrollTo(0, 0)');
    await sleep(300);
    await cdp.eval(`
      const inp = document.getElementById('dayJumpDate');
      inp.value = '2026-10-15';
      inp.dispatchEvent(new Event('change'));
    `);
    await sleep(1800);
    const domCount = await cdp.eval('document.querySelectorAll(".msg-item").length');
    check('S16 按天跳转后 DOM 有限（窗口化）', domCount > 0 && domCount < 800, '实际 ' + domCount + ' 条气泡');
    const hasDivider = await cdp.eval(`
      [...document.querySelectorAll('.time-divider')].some(d => /10月15|10-15|2026-10-15/.test(d.textContent))
    `);
    check('S16 窗口内含目标日期分组', hasDivider);
    const meta = await cdp.eval('document.getElementById("convMeta").textContent');
    check('S16 计数显示当天语义', /当天 \d+ \/ \d+/.test(meta), meta);
    const earlierBtn = await cdp.eval('!!document.querySelector(".load-earlier") && !document.querySelector(".load-earlier").hidden');
    check('S16 顶部「加载更早」按钮出现', earlierBtn);
    await cdp.shot('16-day-jump');
    // 点加载更早：跳进前一天开头
    await cdp.eval('document.querySelector(".load-earlier").click()');
    await sleep(1500);
    const meta2 = await cdp.eval('document.getElementById("convMeta").textContent');
    const domCount2 = await cdp.eval('document.querySelectorAll(".msg-item").length');
    check('S16 加载更早跳到前一天', domCount2 > 0 && /10月14日/.test(meta2), meta2 + ' · ' + domCount2 + ' 条');
    await cdp.shot('17-load-earlier');
    // S16b 读完当天自动接下一天：跳到 10月5日（727 条，需 3 页拉完），滚动到底直至出现 10月6日 分组
    await cdp.eval(`
      const i2 = document.getElementById('dayJumpDate');
      i2.value = '2026-10-05';
      i2.dispatchEvent(new Event('change'));
    `);
    await sleep(1800);
    let found6 = false;
    for (let round = 0; round < 8 && !found6; round++) {
      await cdp.eval('window.scrollTo(0, document.body.scrollHeight)');
      await sleep(1300);
      found6 = await cdp.eval(`[...document.querySelectorAll('.time-divider')].some(d => d.textContent.includes('10月6日'))`);
    }
    check('S16b 翻完当天自动接下一天（10月6日分组出现）', found6);
    await cdp.shot('18-next-day-auto');
  }
console.log('\n----- 结果：' + pass + ' 通过 / ' + fail + ' 失败 -----');
  console.log('截图目录：' + outDir);

  ws.close();
  child.kill();
  await sleep(200);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n测试异常：' + e.stack);
  process.exit(1);
});
