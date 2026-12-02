/*
 * 群聊阅读器 · 前端逻辑
 *
 * 两种会话来源：
 *   本地：示例、粘贴/TXT 导入 —— 全量在浏览器里，存 localStorage
 *   远程：QCE 导出 —— 由本地服务器解析，前端分页拉取，不存浏览器
 *
 * 渲染按批追加（默认每批 300 条），滚动到底自动续，7 万条也能翻。
 * 解释来源留了统一出入口 explainFor(msg)，接模型时只改这一个函数。
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'qq-chat-reader:state:v1';
  var STORE_VERSION = 1;
  var PAGE_SIZE = 300;
  var GROUP_GAP_MS = 3 * 60 * 1000;      // 同一人 3 分钟内合并成一组
  var DIVIDER_GAP_MS = 5 * 60 * 1000;    // 间隔 5 分钟以上插时间分割

  var state = {
    conversation: null,
    openIds: Object.create(null),
    speakingId: null,
    speakPhase: '',
    speakError: '',
    rate: 1,
    skin: 'qq',
    imports: [],
    renderCursor: 0,
    viewOffset: 0,   // 窗口起点：远程会话 messages[0] 对应的全局 index（按天跳转/深页定位的基础）
    dayMode: null,   // { day, dayStart, dayTotal, prevDay, nextDay } —— 远程会话的按天浏览游标
    explainCache: Object.create(null), // 模型解读缓存：msgId -> 解释文本（重绘语音区时不丢）
    renderPrev: null,
    loadingMore: false,
    exhausted: false,
    search: { active: false, q: '', type: 'all', sender: '', dateFrom: '', dateTo: '',
              total: 0, offset: 0, limit: 50, hits: [], sendersHit: null, elapsedMs: 0,
              scrollTop: 0, searched: false }
  };

  var dom = {};
  var tts = {
    supported: typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined',
    zhVoices: []
  };

  /* ---------------- 小工具 ---------------- */

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'dataset') Object.keys(v).forEach(function (d) { node.dataset[d] = v[d]; });
        else node.setAttribute(k, v === true ? '' : v);
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  var AVATAR_COLORS = ['#b85a25', '#4a6fa5', '#5f8a5a', '#9c5b8a', '#8a6a35', '#4f7d7d', '#a3543f', '#6a6ba8'];

  function avatarColor(name) {
    var h = 0;
    for (var i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  function avatarLetter(name) {
    var s = (name || '?').trim();
    if (!s) return '?';
    var first = s.charAt(0);
    return /[a-z]/i.test(first) ? first.toUpperCase() : first;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function dayKeyOf(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function clockOf(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** 老格式（HH:MM 字符串）→ 当天的分钟数 */
  function minutesOf(ts) {
    var m = /(\d{1,2}):(\d{2})(?::\d{2})?/.exec(ts || '');
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function formatSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function formatDuration(sec) {
    var s = Math.round(Number(sec) || 0);
    if (s < 60) return s + '″';
    return Math.floor(s / 60) + '′' + pad2(s % 60) + '″';
  }

  /* ---------------- 持久化 ---------------- */

  function isRemote(conv) {
    return !!conv && (conv.source === 'qce' || conv.source === 'qce-html' || conv.source === 'json');
  }

  function save() {
    try {
      var payload = {
        v: STORE_VERSION,
        // 大会话（导出）不写浏览器存储
        conversation: isRemote(state.conversation) ? null : state.conversation,
        rate: state.rate,
        skin: state.skin,
        imports: state.imports
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (e) {
      console.warn('保存本地状态失败：', e && e.message);
    }
  }

  function load() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (!data || data.v !== STORE_VERSION) return;
      if (data.conversation && Array.isArray(data.conversation.messages)) state.conversation = data.conversation;
      if (typeof data.rate === 'number') state.rate = data.rate;
      if (data.skin === 'qq' || data.skin === 'paper') state.skin = data.skin;
      if (Array.isArray(data.imports)) state.imports = data.imports;
    } catch (e) {
      console.warn('读取本地状态失败：', e && e.message);
    }
  }

  /* ---------------- 解释来源（阶段 C 的接缝） ---------------- */

  function explainFor(msg) {
    if (msg.isSample) {
      var hit = window.ChatSample && window.ChatSample.getExplanation(msg.id);
      if (hit) return { text: hit.text, sample: true, placeholder: false };
    }
    return {
      text: msg.source === 'qce' || msg.source === 'json'
        ? '这条消息来自真实导出，但阅读器还没有接上模型，所以现在给不出解释。'
        : '阶段 A 只给示例消息写了手工解释，你导入的聊天还没有接入模型，所以这一条暂时给不出解释。',
      sample: false,
      placeholder: true,
      note: '接入后会发送什么：你在这一条里点选的原话（没划选就整条），加上引用的消息和前后各两条作为上下文，其余消息不发送。界面会在此之前明确提示。'
    };
  }

  /* ---------------- 语音 ---------------- */

  function refreshVoices() {
    if (!tts.supported) return;
    var all = window.speechSynthesis.getVoices() || [];
    tts.zhVoices = all.filter(function (v) {
      var lang = (v.lang || '').toLowerCase();
      return lang.indexOf('zh') === 0 || /chinese|中文|普通话/i.test(v.name || '');
    });
    renderVoiceStatus();
  }

  function pickVoice() {
    if (!tts.zhVoices.length) return null;
    function score(v) {
      var s = 0;
      var name = (v.name || '').toLowerCase();
      var lang = (v.lang || '').toLowerCase();
      if (/zh[-_]cn/.test(lang)) s += 30;
      if (/xiaoxiao/.test(name)) s += 100;
      else if (/yunxi|yunyang|xiaoyi|xiaomo|xiaohan/.test(name)) s += 60;
      if (/natural|online/.test(name)) s += 40;
      if (/huihui|kangkang|yaoyao/.test(name)) s += 10;
      return s;
    }
    return tts.zhVoices.slice().sort(function (a, b) { return score(b) - score(a); })[0];
  }

  function renderVoiceStatus() {
    if (!dom.voiceStatus) return;
    if (!tts.supported) {
      dom.voiceStatus.textContent = '这个浏览器不支持语音合成，朗读功能不可用。建议用 Chrome 或 Edge。';
      return;
    }
    var v = pickVoice();
    dom.voiceStatus.textContent = v
      ? '中文语音：' + v.name + '（' + v.lang + '）'
      : '未检测到中文语音，朗读会给出提示；在 Windows 设置里添加中文语音包后可恢复。';
  }

  function errorHint(code) {
    switch (code) {
      case 'not-allowed': return '浏览器拦了这次播放，通常再点一次就正常（首次播放需要由用户点击触发）';
      case 'audio-busy': return '上一个朗读还没结束，先点停止再试';
      case 'audio-hardware': return '找不到可用的音频输出设备';
      case 'network': return '在线语音需要联网，当前网络不可用';
      case 'synthesis-failed': return '系统语音引擎报错，可以换个语速或重启浏览器';
      case 'language-unavailable':
      case 'voice-unavailable': return '选中的中文语音不可用，去系统设置里换一个';
      default: return code ? String(code) : '未知原因';
    }
  }

  function startSpeak(msgId, text) {
    if (!tts.supported) {
      state.speakError = '这个浏览器不支持语音合成。';
      rerenderExplanation(msgId);
      return;
    }
    var voice = pickVoice();
    if (!voice) {
      state.speakError = '本机没有可用的中文语音。到 Windows「设置 › 时间和语言 › 语言和区域」添加中文语音包，然后刷新页面。';
      rerenderExplanation(msgId);
      return;
    }

    window.speechSynthesis.cancel();
    var u = new SpeechSynthesisUtterance(text);
    u.voice = voice;
    u.lang = voice.lang || 'zh-CN';
    u.rate = state.rate;

    state.speakError = '';
    state.speakingId = msgId;
    state.speakPhase = 'starting';
    rerenderExplanation(msgId);

    u.onstart = function () {
      if (state.speakingId !== msgId) return;
      state.speakPhase = 'speaking';
      rerenderExplanation(msgId);
    };
    u.onend = function () {
      if (state.speakingId !== msgId) return;
      state.speakingId = null;
      state.speakPhase = '';
      rerenderExplanation(msgId);
    };
    u.onerror = function (e) {
      if (state.speakingId !== msgId) return;
      state.speakingId = null;
      state.speakPhase = '';
      if (e && (e.error === 'interrupted' || e.error === 'canceled')) {
        rerenderExplanation(msgId);
        return;
      }
      state.speakError = '朗读失败：' + errorHint(e && e.error) + '。可以再点一次朗读重试。';
      rerenderExplanation(msgId);
    };

    window.speechSynthesis.speak(u);
  }

  function stopSpeak() {
    if (!tts.supported) return;
    var id = state.speakingId;
    window.speechSynthesis.cancel();
    state.speakingId = null;
    state.speakPhase = '';
    if (id) rerenderExplanation(id);
  }

  /* ---------------- 渲染：解释区 ---------------- */

  function buildExplanation(msg, modelText) {
    var data = (modelText || state.explainCache[msg.id])
      ? { text: modelText || state.explainCache[msg.id], sample: false, placeholder: false, model: true }
      : explainFor(msg);
    var box = el('div', { class: 'explain', dataset: { explainFor: msg.id } });
    if (!data) {
      box.appendChild(el('p', { class: 'explain-text', text: '暂时没有拿到解释，可以再点一次「讲讲这句」重试。' }));
      return box;
    }

    box.appendChild(el('div', { class: 'explain-head' }, [
      el('span', { class: 'explain-label', text: '解释' }),
      data.sample ? el('span', { class: 'badge', text: '示例解释 · 非 AI 生成' }) : null,
      data.model ? el('span', { class: 'badge', text: '模型解读' }) : null,
      data.placeholder ? el('span', { class: 'badge badge-quiet', text: '未接入模型' }) : null
    ]));

    box.appendChild(el('p', {
      class: 'explain-text' + (data.placeholder ? ' is-placeholder' : ''),
      text: data.text
    }));

    if (data.note) box.appendChild(el('p', { class: 'explain-placeholder-note', text: data.note }));

    var isSpeaking = state.speakingId === msg.id;
    var actions = el('div', { class: 'explain-actions' });

    var speakBtn = el('button', {
      class: 'btn btn-primary btn-mini',
      type: 'button',
      dataset: { action: 'speak', msgId: msg.id }
    }, [isSpeaking ? '重播' : '朗读解释']);
    if (!tts.supported) speakBtn.disabled = true;
    actions.appendChild(speakBtn);

    var stopBtn = el('button', {
      class: 'btn btn-ghost btn-mini',
      type: 'button',
      dataset: { action: 'stop', msgId: msg.id }
    }, ['停止']);
    stopBtn.disabled = !isSpeaking;
    actions.appendChild(stopBtn);

    actions.appendChild(el('span', { class: 'spacer' }));

    var select = el('select', { class: 'rate-select', 'aria-label': '朗读速度', dataset: { action: 'rate' } });
    [['0.8', '慢一点'], ['1', '正常'], ['1.3', '快一点'], ['1.6', '很快']].forEach(function (pair) {
      var opt = el('option', { value: pair[0], text: pair[1] });
      if (String(state.rate) === pair[0]) opt.selected = true;
      select.appendChild(opt);
    });
    actions.appendChild(el('label', { class: 'rate-label' }, ['语速', select]));

    var statusText = '';
    var statusClass = 'speak-status';
    if (state.speakError) {
      statusText = state.speakError;
      statusClass += ' is-error';
    } else if (isSpeaking) {
      statusText = state.speakPhase === 'starting' ? '正在准备朗读…' : '正在朗读…';
    }
    actions.appendChild(el('span', { class: statusClass, text: statusText }));

    box.appendChild(actions);
    return box;
  }

  function rerenderExplanation(msgId) {
    var host = dom.stream && dom.stream.querySelector('[data-explain-host="' + cssEscape(msgId) + '"]');
    if (!host) return;
    var old = host.querySelector('.explain');
    var msg = findMessage(msgId);
    if (!msg || !state.openIds[msgId]) {
      if (old) old.remove();
      return;
    }
    var fresh = buildExplanation(msg);
    if (old) host.replaceChild(fresh, old);
    else host.appendChild(fresh);
  }

  function cssEscape(s) {
    return String(s).replace(/["\\]/g, '\\$&');
  }

  function findMessage(id) {
    if (!state.conversation) return null;
    var list = state.conversation.messages;
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  /* ---------------- 渲染：分批 ---------------- */

  function resetRender() {
    dom.stream.textContent = '';
    dom.sentinel = null;   // 清空时哨兵也一并没了，需要重建
    dom.topSentinel = null;
    state.renderCursor = 0;
    state.renderPrev = null;
    state.exhausted = false;
  }

  function renderHead() {
    var conv = state.conversation;
    if (!conv || !conv.messages.length) {
      dom.empty.hidden = false;
      dom.stream.hidden = true;
      dom.convMeta.textContent = '还没有载入聊天';
      return;
    }
    dom.empty.hidden = true;
    dom.stream.hidden = false;
    updateMeta();
  }
  function updateMeta() {
    var conv = state.conversation;
    var parts = [conv.title || '未命名会话'];
    if (isRemote(conv)) {
      if (state.dayMode) {
        // 天模式：显示当前天与当天进度，让人知道自己在读哪天
        var ymd = state.dayMode.day; // YYYY-MM-DD
        var label = parseInt(ymd.slice(5, 7), 10) + '月' + parseInt(ymd.slice(8, 10), 10) + '日';
        var inDay = Math.min(state.dayMode.dayTotal, Math.max(0, state.viewOffset + state.renderCursor - state.dayMode.dayStart));
        parts.push(label + ' · 当天 ' + inDay + ' / ' + state.dayMode.dayTotal);
      } else {
        var seen = state.viewOffset + state.renderCursor;
        parts.push(seen + ' / ' + conv.total + ' 条已读');
      }
    } else {
      parts.push(conv.messages.length + ' 条消息');
    }
    dom.convMeta.textContent = parts.join(' · ');
  }

  function buildRange(msgs, from, to, prev) {
    var frag = document.createDocumentFragment();
    var i = from;
    while (i < to) {
      var m = msgs[i];

      if (needsDivider(prev, m)) {
        frag.appendChild(el('div', { class: 'time-divider', text: dividerText(m, prev) }));
      }

      if (m.kind === 'system' || m.kind === 'recall') {
        frag.appendChild(el('div', { class: 'sys-line', text: m.text }));
        prev = m;
        i++;
        continue;
      }

      var group = [m];
      var j = i + 1;
      while (j < to && sameGroup(msgs[j - 1], msgs[j])) {
        group.push(msgs[j]);
        j++;
      }
      frag.appendChild(buildGroup(group));
      prev = msgs[j - 1];
      i = j;
    }
    return { fragment: frag, last: prev };
  }

  function appendNext(n) {
    var conv = state.conversation;
    if (!conv) return;
    var from = state.renderCursor;
    var to = Math.min(conv.messages.length, from + (n || PAGE_SIZE));
    if (to <= from) return;
    var built = buildRange(conv.messages, from, to, state.renderPrev);
    dom.stream.appendChild(built.fragment);
    state.renderPrev = built.last;
    state.renderCursor = to;
    // 哨兵永远保持在流的末尾
    if (dom.sentinel && dom.stream.lastChild !== dom.sentinel) dom.stream.appendChild(dom.sentinel);
    updateMeta();
    checkSentinelSoon();
  }

  function fullRender() {
    if (!state.conversation || !state.conversation.messages.length) {
      renderHead();
      return;
    }
    renderHead();
    resetRender();
    ensureTopSentinel();
    ensureSentinel();
    appendNext(PAGE_SIZE);
  }

  /* ---- 时间与分组判断 ---- */

  function needsDivider(prev, cur) {
    if (cur.ts && prev && prev.ts) {
      if (dayKeyOf(cur.ts) !== dayKeyOf(prev.ts)) return true;
      var d = cur.ts - prev.ts;
      return d >= DIVIDER_GAP_MS || d < 0;
    }
    if (!cur.timestamp) return !prev;
    if (!prev) return true;
    var a = minutesOf(prev.timestamp);
    var b = minutesOf(cur.timestamp);
    if (a === null || b === null) return false;
    return b - a >= 5 || b - a < 0;
  }

  function dividerText(m, prev) {
    if (m.ts) {
      var d = new Date(m.ts);
      var clock = clockOf(m.ts);
      if (!prev || !prev.ts) return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clock;
      if (dayKeyOf(m.ts) !== dayKeyOf(prev.ts)) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + clock;
      return clock;
    }
    if (!m.timestamp) return '';
    var mt = /(\d{4}-\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?)/.exec(m.timestamp);
    return mt ? mt[1] + ' ' + mt[2] : m.timestamp;
  }

  function sameGroup(a, b) {
    if (!a || !b) return false;
    if (b.kind === 'system' || b.kind === 'recall') return false;
    if (a.sender !== b.sender) return false;
    if (!!a.isSelf !== !!b.isSelf) return false;
    if (b.replyTo) return false;
    if (a.ts && b.ts) {
      if (dayKeyOf(a.ts) !== dayKeyOf(b.ts)) return false;
      var d = b.ts - a.ts;
      return d >= 0 && d < GROUP_GAP_MS;
    }
    var x = minutesOf(a.timestamp);
    var y = minutesOf(b.timestamp);
    if (x === null || y === null) return true;
    return y - x < 3 && y >= x;
  }

  /* ---- 头像 ---- */

  function buildAvatar(sender, uin) {
    var color = avatarColor(sender);
    var div = el('div', { class: 'group-avatar', style: 'background:' + color, 'aria-hidden': 'true' });
    div.textContent = avatarLetter(sender);
    if (uin) {
      var img = new Image();
      img.alt = '';
      img.onload = function () {
        div.textContent = '';
        div.style.background = 'transparent';
        div.appendChild(img);
      };
      img.src = '/avatars/' + encodeURIComponent(uin) + '.jpg';
    }
    return div;
  }

  /* ---- 消息组 ---- */

  function buildGroup(group) {
    var first = group[0];
    var self = !!first.isSelf;

    var body = el('div', { class: 'group-body' });

    var meta = el('div', { class: 'group-meta' });
    if (first.role === 'owner') meta.appendChild(el('span', { class: 'role-tag role-owner', text: '群主' }));
    if (first.role === 'admin') meta.appendChild(el('span', { class: 'role-tag role-admin', text: '管理员' }));
    if (first.senderTitle) meta.appendChild(el('span', { class: 'role-tag role-title', text: first.senderTitle }));
    if (first.sender && !self) meta.appendChild(el('span', { class: 'group-name', text: first.sender }));
    if (first.ts) meta.appendChild(el('span', { class: 'group-time', text: clockOf(first.ts) }));
    else if (first.timestamp) meta.appendChild(el('span', { class: 'group-time', text: first.timestamp }));
    body.appendChild(meta);

    group.forEach(function (msg) { body.appendChild(buildItem(msg)); });

    return el('div', {
      class: 'msg-group' + (self ? ' is-self' : ''),
      dataset: { sender: first.sender || '' }
    }, [buildAvatar(first.sender, first.senderUin), body]);
  }

  function buildItem(msg) {
    var wrap = el('div', { class: 'msg-item', dataset: { msgId: msg.id } });
    var bubble = el('div', { class: 'bubble' });
    var hasText = !!msg.text;
    var hasElems = !!(msg.elements && msg.elements.length);
    if (!hasText && hasElems) bubble.classList.add('is-media-only');
    if (hasText && hasElems) bubble.classList.add('is-mixed');

    if (msg.replyTo) bubble.appendChild(buildQuote(msg));
    if (msg.text) bubble.appendChild(el('div', { class: 'bubble-text' }, [renderRichText(msg.text)]));
    (msg.elements || []).forEach(function (elem) { bubble.appendChild(buildElement(elem)); });

    wrap.appendChild(bubble);

    var open = !!state.openIds[msg.id];
    var toggle = el('button', {
      class: 'tool-link',
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      dataset: { action: 'toggle-explain', msgId: msg.id }
    }, [open ? '收起解释' : '讲讲这句']);
    wrap.appendChild(el('div', { class: 'msg-tools' }, [toggle]));

    var host = el('div', { dataset: { explainHost: msg.id } });
    if (open) host.appendChild(buildExplanation(msg));
    wrap.appendChild(host);

    return wrap;
  }

  function buildQuote(msg) {
    var r = msg.replyTo;
    return el('div', {
      class: 'quote',
      role: 'button',
      tabindex: '0',
      title: '定位到这条消息',
      dataset: { action: 'jump', targetId: r.id || '' }
    }, [
      el('span', { class: 'quote-who', text: r.sender || '未知' }),
      el('span', { class: 'quote-text', text: '：' + (r.summary || '原消息不在导出里') })
    ]);
  }

  function renderRichText(text) {
    var frag = document.createDocumentFragment();
    var re = /@[^\s@]{1,20}/g;
    var last = 0;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      frag.appendChild(el('span', { class: 'mention', text: m[0] }));
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  function buildElement(elem) {
    if (!elem || !elem.type) return el('span');

    if (elem.type === 'image') {
      if (elem.src) {
        var box = el('div', { class: 'media-image' });
        var img = el('img', { alt: elem.name || '图片', loading: 'lazy' });
        // 原件没找到时退回占位，而不是一个破图图标
        img.onerror = function () {
          box.classList.add('is-missing');
          box.textContent = '';
          box.appendChild(el('span', { class: 'media-missing-title', text: '图片文件读不到' }));
          box.appendChild(el('span', { class: 'media-missing-sub', text: elem.name || '' }));
        };
        img.src = elem.src;
        box.appendChild(img);
        return box;
      }
      var w = elem.width || 4, h = elem.height || 3;
      var boxW = 170;
      var boxH = Math.round((boxW * h) / w);
      boxH = Math.min(Math.max(boxH, 62), 200);
      return el('div', {
        class: 'media-image is-missing',
        style: 'width:' + boxW + 'px;height:' + boxH + 'px'
      }, [
        el('span', { class: 'media-missing-title', text: '图片未随导出下载' }),
        el('span', { class: 'media-missing-sub', text: (elem.name || '') + (elem.width ? ' · ' + elem.width + '×' + elem.height : '') })
      ]);
    }

    if (elem.type === 'video') {
      return el('div', { class: 'file-card is-video' }, [
        el('span', { class: 'file-badge', text: '视频' }),
        el('span', { class: 'file-meta' }, [
          el('span', { class: 'file-name', text: elem.name || '未命名视频' }),
          el('span', { class: 'file-size', text: [formatSize(elem.size), elem.duration ? formatDuration(elem.duration) : ''].filter(Boolean).join(' · ') })
        ])
      ]);
    }

    if (elem.type === 'file') {
      return el('div', { class: 'file-card' }, [
        el('span', { class: 'file-badge', text: '文件' }),
        el('span', { class: 'file-meta' }, [
          el('span', { class: 'file-name', text: elem.name || '未命名文件' }),
          el('span', { class: 'file-size', text: formatSize(elem.size) })
        ])
      ]);
    }

    if (elem.type === 'forward') {
      var card = el('div', { class: 'forward-card' }, [
        el('div', { class: 'forward-head' }, [
          el('span', { class: 'forward-title', text: elem.title || '转发的聊天记录' }),
          el('span', { class: 'forward-count', text: (elem.count || 0) + ' 条' })
        ])
      ]);
      var lines = el('div', { class: 'forward-lines' });
      (elem.preview || []).forEach(function (p) {
        if (p) lines.appendChild(el('div', { class: 'forward-line', text: p }));
      });
      card.appendChild(lines);
      if ((elem.count || 0) > (elem.preview || []).length) {
        card.appendChild(el('div', { class: 'forward-more', text: '还有 ' + ((elem.count || 0) - elem.preview.length) + ' 条未展开' }));
      }
      return card;
    }

    if (elem.type === 'card') {
      return el('div', { class: 'forward-card is-card' }, [
        el('div', { class: 'forward-head' }, [
          el('span', { class: 'forward-title', text: elem.title || '卡片消息' }),
          el('span', { class: 'forward-count', text: '卡片' })
        ]),
        elem.desc ? el('div', { class: 'forward-line', text: elem.desc }) : null
      ]);
    }

    if (elem.type === 'voice') {
      var dur = Number(elem.duration) || 1;
      return el('div', {
        class: 'voice-bar' + (elem.src ? '' : ' is-missing'),
        style: 'width:' + Math.min(240, 74 + dur * 16) + 'px',
        title: elem.src ? '播放语音' : '这条语音没有随导出带过来'
      }, [
        el('span', { class: 'voice-wave', 'aria-hidden': 'true' }),
        el('span', { class: 'voice-dur', text: dur + '″' })
      ]);
    }

    if (elem.type === 'face') return el('span', { class: 'face', text: elem.text || '[表情]' });

    return el('div', { class: 'media-unknown', text: '不支持的卡片：' + elem.type });
  }

  /* ---------------- 续载 ---------------- */

  var sentinelObserver = null;

  function ensureTopSentinel() {
    if (dom.topSentinel && dom.topSentinel.parentNode) {
      dom.topSentinel.hidden = !state.conversation || !isRemote(state.conversation) || state.viewOffset <= 0;
      return;
    }
    dom.topSentinel = el('button', {
      class: 'load-earlier', type: 'button', text: '↑ 加载更早的消息'
    });
    dom.topSentinel.addEventListener('click', loadEarlier);
    dom.stream.insertBefore(dom.topSentinel, dom.stream.firstChild);
  }

  function ensureSentinel() {
    if (dom.sentinel && dom.sentinel.parentNode) return;
    dom.sentinel = el('div', { class: 'load-sentinel' });
    dom.stream.appendChild(dom.sentinel);
    if ('IntersectionObserver' in window) {
      if (!sentinelObserver) {
        sentinelObserver = new IntersectionObserver(function (entries) {
          if (entries.some(function (e) { return e.isIntersecting; })) ensureMore();
        }, { rootMargin: '700px 0px' });
      }
      sentinelObserver.disconnect();
      sentinelObserver.observe(dom.sentinel);
    }
  }

  function checkSentinelSoon() {
    if (!dom.sentinel) return;
    if (!('IntersectionObserver' in window)) { ensureMore(); return; }
    requestAnimationFrame(function () {
      var r = dom.sentinel.getBoundingClientRect();
      if (r.top < window.innerHeight + 700) ensureMore();
    });
  }

  /* 滚动兜底：IntersectionObserver 在某些环境不触发时，用距离底部判断 */
  var scrollTimer = null;
  function onScroll() {
    if (scrollTimer) return;
    scrollTimer = setTimeout(function () {
      scrollTimer = null;
      var doc = document.documentElement;
      var remain = doc.scrollHeight - (window.scrollY + window.innerHeight);
      if (remain < 900) ensureMore();
    }, 100);
  }

  async function ensureMore() {
    var conv = state.conversation;
    if (!conv || state.loadingMore) return;

    // 还有已加载但没渲染的
    if (state.renderCursor < conv.messages.length) { appendNext(PAGE_SIZE); return; }

    if (isRemote(conv)) {
      if (state.dayMode) {
        // 天模式：读完当天 → 自动接下一天；流永不结束，直到没有下一天
        var windowEnd = state.viewOffset + conv.messages.length;
        var dayEnd = state.dayMode.dayStart + state.dayMode.dayTotal;
        if (windowEnd < dayEnd) {
          // 当天还有：取中段（上限卡在当天末尾）
          state.loadingMore = true;
          try {
            var limit = Math.min(PAGE_SIZE, dayEnd - windowEnd);
            var res = await fetch('/api/messages?offset=' + windowEnd + '&limit=' + limit);
            var data = await res.json();
            if (data && data.messages && data.messages.length) {
              conv.messages.push.apply(conv.messages, data.messages);
              appendNext(PAGE_SIZE);
            } else {
              state.exhausted = true;
            }
          } catch (e) {
            console.warn('续载失败：', e && e.message);
            state.exhausted = true;
          } finally {
            state.loadingMore = false;
          }
          return;
        }
        if (state.dayMode.nextDay) {
          await enterDay(state.dayMode.nextDay, { appendOnly: true });
          return;
        }
        // 真到头了
        if (!state.exhausted) {
          state.exhausted = true;
          dom.sentinel && dom.sentinel.classList.add('is-end');
        }
        return;
      }
      // 非天模式（理论不再发生，保留旧路径兑底）
      if (windowEnd >= conv.total) {
        if (!state.exhausted) {
          state.exhausted = true;
          dom.sentinel && dom.sentinel.classList.add('is-end');
        }
        return;
      }
      state.loadingMore = true;
      try {
        var res2 = await fetch('/api/messages?offset=' + windowEnd + '&limit=' + PAGE_SIZE);
        var data2 = await res2.json();
        if (data2 && data2.messages && data2.messages.length) {
          conv.messages.push.apply(conv.messages, data2.messages);
          appendNext(PAGE_SIZE);
        } else {
          state.exhausted = true;
        }
      } catch (e) {
        console.warn('续载失败：', e && e.message);
        state.exhausted = true;
      } finally {
        state.loadingMore = false;
      }
      return;
    }

    if (!state.exhausted) {
      state.exhausted = true;
      dom.sentinel && dom.sentinel.classList.add('is-end');
    }
  }

  /* 向上加载：天模式下滚到顶点，直接跳进前一天开头（从那天从头读） */
  async function loadEarlier() {
    var conv = state.conversation;
    if (!conv || !isRemote(conv) || state.loadingMore || !state.dayMode) return;
    var prev = state.dayMode.prevDay;
    if (!prev) {
      // 已经是第一天，彻底到头
      if (dom.topSentinel) dom.topSentinel.hidden = true;
      return;
    }
    state.loadingMore = true;
    try {
      await enterDay(prev);
    } finally {
      state.loadingMore = false;
    }
  }

  function syncDayInput(day) {
    if (dom.dayJumpDate && day) dom.dayJumpDate.value = day;
  }

  /*
   * 进入某一天：点日期框 / 读完自动续下一天 / 深页定位都走这里。
   * opts.appendOnly = 把这一天开头追加到现有流尾部（读完当天自动接下一天）
   * opts.offset    = 从当天第几条开始拉（搜索/引用定位用），拉 PAGE_SIZE+30 留上下文
   */
  async function enterDay(day, opts) {
    var conv = state.conversation;
    if (!conv || !isRemote(conv) || !day) return;
    var appendOnly = opts && opts.appendOnly;
    var inDayOffset = opts && opts.offset ? Math.max(0, opts.offset) : 0;
    try {
      var qs = '/api/day-messages?day=' + encodeURIComponent(day)
        + '&offset=' + inDayOffset
        + '&limit=' + (inDayOffset ? (PAGE_SIZE + 30) : PAGE_SIZE);
      var r = await (await fetch(qs)).json();
      if (!r || !r.ok) { showReport({ kind: 'warn', lines: ['按天定位失败。'] }); return; }
      if (r.notFound) {
        var lines = ['这一天没有消息。'];
        if (r.prevDay) lines.push('最近有消息的一天是 ' + r.prevDay + '，选它就能跳过去。');
        showReport({ kind: 'warn', lines: lines });
        return;
      }
      var loc = await (await fetch('/api/locate-day?day=' + encodeURIComponent(day))).json();
      var dayStart = loc && loc.ok && !loc.notFound ? loc.index : 0;
      state.dayMode = {
        day: day,
        dayStart: dayStart,
        dayTotal: r.total,
        prevDay: r.prevDay,
        nextDay: r.nextDay
      };
      state.exhausted = false;
      dom.searchView.hidden = true;
      dom.stream.hidden = false;
      dom.empty.hidden = true;
      dom.report.hidden = true;
      if (appendOnly) {
        conv.messages.push.apply(conv.messages, r.messages);
        appendNext(PAGE_SIZE);
      } else {
        conv.messages = r.messages;
        state.viewOffset = dayStart + inDayOffset;
        window.scrollTo({ top: 0, behavior: 'auto' });
        resetRender();
        ensureTopSentinel();
        appendNext(conv.messages.length);
        ensureSentinel();
        syncDayInput(day);
      }
    } catch (e) {
      showReport({ kind: 'warn', lines: ['按天载入失败：' + (e && e.message)] });
    }
  }

  /* ---------------- 全库搜索（A03） ---------------- */

  var SEARCH_PAGE = 50;

  function searchFilter() {
    return {
      q: dom.searchQ.value.trim(),
      type: dom.searchType.value,
      sender: dom.searchSender.value,
      dateFrom: dom.searchFrom.value,
      dateTo: dom.searchTo.value
    };
  }

  function openSearch(opts) {
    var hasAny = state.conversation && (state.conversation.total > 0 || state.conversation.messages.length > 0);
    if (!hasAny) {
      showReport({ kind: 'warn', lines: ['先导入聊天或载入示例，才有东西可搜。'] });
      return;
    }
    state.search.active = true;
    dom.searchView.hidden = false;
    dom.stream.hidden = true;
    dom.empty.hidden = true;
    dom.btnBackToSearch.hidden = true;
    loadSearchSenders();
    if (state.search.searched) {
      // 恢复上次的结果与滚动位置
      dom.searchQ.value = state.search.q;
      dom.searchType.value = state.search.type;
      dom.searchSender.value = state.search.sender;
      dom.searchFrom.value = state.search.dateFrom;
      dom.searchTo.value = state.search.dateTo;
      renderSearchMeta();
      renderSearchResults();
      dom.searchResults.scrollTop = state.search.scrollTop;
    }
    if (!(opts && opts.keepFocus)) {
      setTimeout(function () { dom.searchQ.focus(); }, 30);
    }
  }

  function closeSearch() {
    state.search.active = false;
    state.search.scrollTop = dom.searchResults.scrollTop;
    dom.searchView.hidden = true;
    dom.btnBackToSearch.hidden = true;
    if (dom.searchInline && dom.searchInline.value.trim()) dom.searchInline.value = '';
    if (dom.searchQ) dom.searchQ.value = '';
    if (state.conversation) {
      dom.stream.hidden = false;
      dom.empty.hidden = true;
    } else {
      renderHead();
    }
  }

  function loadSearchSenders() {
    var sel = dom.searchSender;
    var current = sel.value;
    function fill(list) {
      var top = list.slice(0, 300);
      // 已选的发送人不在前 300 时先插入，避免重建时静默清掉筛选条件（崔巉 S8）
      if (current && current !== 'all' && !top.some(function (s) { return s.sender === current; })) {
        top = [{ sender: current, count: '?' }].concat(top);
      }
      while (sel.options.length > 1) sel.remove(1);
      top.forEach(function (s) {
        sel.appendChild(el('option', { value: s.sender, text: s.sender + '（' + s.count + '）' }));
      });
      sel.value = current;
      if (sel.value !== current) sel.value = '';
    }
    if (isRemote(state.conversation)) {
      fetch('/api/senders').then(function (r) { return r.json(); }).then(function (d) {
        if (d.ok) fill(d.senders || []);
      }).catch(function () { /* 下拉留空，不挡搜索 */ });
    } else if (state.conversation) {
      fill(window.SearchCore.senderCounts(state.conversation.messages));
    }
  }

  async function runSearch(reset) {
    if (!state.conversation) return;
    var f = searchFilter();
    if (reset !== false) { state.search.offset = 0; }
    state.search.q = f.q;
    state.search.type = f.type;
    state.search.sender = f.sender;
    state.search.dateFrom = f.dateFrom;
    state.search.dateTo = f.dateTo;
    state.search.searched = true;
    dom.searchMeta.textContent = '搜索中…';

    var t0 = Date.now();
    try {
      if (isRemote(state.conversation)) {
        var qs = '/api/search?q=' + encodeURIComponent(f.q)
          + '&type=' + encodeURIComponent(f.type)
          + '&sender=' + encodeURIComponent(f.sender)
          + '&dateFrom=' + encodeURIComponent(f.dateFrom)
          + '&dateTo=' + encodeURIComponent(f.dateTo)
          + '&offset=' + state.search.offset + '&limit=' + SEARCH_PAGE;
        var d = await (await fetch(qs)).json();
        if (!d.ok) throw new Error(d.error || '搜索接口出错');
        state.search.total = d.total;
        state.search.elapsedMs = d.elapsedMs;
        state.search.hits = reset === false || state.search.offset > 0
          ? state.search.hits.concat(d.hits || [])
          : (d.hits || []);
      } else {
        var r = window.SearchCore.searchMessages(state.conversation.messages, f);
        state.search.total = r.total;
        state.search.elapsedMs = Date.now() - t0;
        // 与远程分支对齐：翻页时追加，新搜索时替换（崔巉 M3：原先翻页会覆盖第一页且原地踏步）
        var page = r.hits.slice(state.search.offset, state.search.offset + SEARCH_PAGE);
        state.search.hits = (reset === false || state.search.offset > 0)
          ? state.search.hits.concat(page)
          : page;
      }
      renderSearchMeta();
      renderSearchResults();
    } catch (e) {
      dom.searchMeta.textContent = '搜索失败：' + (e && e.message);
    }
  }

  function loadMoreSearch() {
    state.search.offset = state.search.hits.length;
    runSearch(false);
  }

  function renderSearchMeta() {
    var s = state.search;
    if (!s.total) {
      dom.searchMeta.textContent = '没有命中。可以放宽关键词、换类型，或清掉某个筛选再试。';
      return;
    }
    dom.searchMeta.textContent = '命中 ' + s.total + ' 条 · 显示第 1–' + s.hits.length + ' 条 · 用时 ' + s.elapsedMs + 'ms';
  }

  function buildHitRow(hit) {
    var when = hit.ts
      ? dayKeyOf(hit.ts) + ' ' + clockOf(hit.ts)
      : (hit.timestamp || '时间未知');
    var typeLabel = { image: '图片', video: '视频', file: '文件', link: '链接', voice: '语音',
      forward: '转发', card: '卡片', face: '表情', system: '系统', recall: '撤回' }[hit.type] || '';

    var snippet = el('div', { class: 'hit-snippet' });
    var sn = hit.snippet || { text: hit.text.slice(0, 80), hitStart: -1, hitLen: 0 };
    if (sn.hitStart >= 0 && sn.hitLen) {
      if (sn.hitStart > 0) snippet.appendChild(document.createTextNode(sn.text.slice(0, sn.hitStart)));
      snippet.appendChild(el('mark', { text: sn.text.slice(sn.hitStart, sn.hitStart + sn.hitLen) }));
      if (sn.hitStart + sn.hitLen < sn.text.length) {
        snippet.appendChild(document.createTextNode(sn.text.slice(sn.hitStart + sn.hitLen)));
      }
    } else {
      snippet.textContent = sn.text || (typeLabel ? '（' + typeLabel + '）' : '');
    }

    var row = el('div', { class: 'hit-row' + (hit.kind !== 'message' ? ' is-sys' : ''), dataset: { hitId: hit.id } });
    row.appendChild(el('div', { class: 'hit-head' }, [
      el('span', { class: 'hit-avatar', style: 'background:' + avatarColor(hit.sender), text: avatarLetter(hit.sender) }),
      el('span', { class: 'hit-sender', text: hit.sender }),
      el('span', { class: 'hit-time', text: when })
    ].concat(typeLabel ? [el('span', { class: 'hit-type', text: typeLabel })] : [])));
    row.appendChild(snippet);
    row.appendChild(el('div', { class: 'hit-actions' }, [
      el('button', {
        class: 'btn btn-ghost', type: 'button',
        dataset: { action: 'hit-context' }
      }, ['查看上下文'])
    ]));
    row.querySelector('[data-action="hit-context"]').addEventListener('click', function () {
      viewContext(hit);
    });
    return row;
  }

  function renderSearchResults() {
    var s = state.search;
    dom.searchResults.textContent = '';
    if (!s.hits.length) {
      dom.searchResults.appendChild(el('div', { class: 'search-empty', text: '没有命中。' }));
      return;
    }
    s.hits.forEach(function (hit) { dom.searchResults.appendChild(buildHitRow(hit)); });
    if (s.hits.length < s.total) {
      var more = el('button', { class: 'btn btn-ghost search-more', type: 'button', text: '加载更多（还有 ' + (s.total - s.hits.length) + ' 条）' });
      more.addEventListener('click', loadMoreSearch);
      dom.searchResults.appendChild(more);
    }
  }

  async function viewContext(hit) {
    state.search.scrollTop = dom.searchResults.scrollTop;
    dom.searchView.hidden = true;
    dom.stream.hidden = false;
    dom.empty.hidden = true;
    dom.btnBackToSearch.hidden = false;
    await jumpTo({ dataset: { targetId: hit.id } });
  }

  function backToSearch() {
    dom.btnBackToSearch.hidden = true;
    dom.stream.hidden = true;
    dom.searchView.hidden = false;
    dom.searchResults.scrollTop = state.search.scrollTop;
  }

  function clearSearchFilters() {
    dom.searchQ.value = '';
    dom.searchType.value = 'all';
    dom.searchSender.value = '';
    dom.searchFrom.value = '';
    dom.searchTo.value = '';
    state.search.searched = false;
    state.search.hits = [];
    state.search.total = 0;
    dom.searchResults.textContent = '';
    dom.searchMeta.textContent = '输入条件后点搜索。';
    dom.searchQ.focus();
  }

  /* ---------------- 本地导入：文本 ---------------- */

  function applyText(raw, title) {
    if (!raw || !raw.trim()) {
      showReport({ kind: 'warn', lines: ['没有可导入的内容：文本框是空的。'] });
      return false;
    }

    var fp = window.ChatParser.fingerprint(raw);
    if (state.imports.indexOf(fp) >= 0) {
      showReport({
        kind: 'warn',
        lines: [
          '<strong>这份内容和上次导入的完全相同</strong>，没有重复添加。',
          '当前会话仍是原来那份。'
        ]
      });
      return false;
    }

    var parsed = window.ChatParser.parseChatText(raw, { source: 'text' });
    if (!parsed.messages.length) {
      showReport({ kind: 'warn', lines: ['解析出 0 条消息。确认文本里至少有一行内容。'] });
      return false;
    }

    state.imports.push(fp);
    state.conversation = {
      id: 'text-' + fp,
      title: title || '导入的聊天文本',
      source: 'text',
      messages: parsed.messages
    };
    state.viewOffset = 0;
    state.dayMode = null;
    state.explainCache = Object.create(null);
    state.openIds = Object.create(null);
    stopSpeak();
    state.speakError = '';

    var r = parsed.report;
    var lines = ['<strong>导入 ' + r.messageCount + ' 条消息</strong>'];
    var extra = [];
    if (r.unknownSender) extra.push('识别不出昵称 ' + r.unknownSender + ' 条');
    if (r.unknownTime) extra.push('没有时间 ' + r.unknownTime + ' 条');
    if (r.continuationLines) extra.push('并入上一条的续行 ' + r.continuationLines + ' 行');
    if (r.headerOnlyDropped) extra.push('只有昵称没有正文 ' + r.headerOnlyDropped + ' 条（已忽略）');
    if (extra.length) lines.push(extra.join('；') + '。');
    if (r.mode === 'line-per-message') {
      lines.push('这份文本没认出时间或昵称格式，已按每行一条处理，发送者显示为未知成员。');
    }

    showReport({ kind: 'ok', lines: lines });
    ensureSentinel();
    fullRender();
    save();
    return true;
  }

  /* ---------------- 远程导入：QCE 导出 ---------------- */

  async function loadExport(dirPath) {
    showReport({ kind: 'ok', lines: ['正在解析导出目录…（7 万条大约要 1 秒）'] });
    try {
      var res = await fetch('/api/import-export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: dirPath })
      });
      var data = await res.json();
      if (!data.ok) {
        showReport({ kind: 'warn', lines: ['<strong>导入失败</strong>', data.error || '未知错误'] });
        return false;
      }

      // 第一页直接走天模式（从第一天开头读起）
      var page = await (await fetch('/api/day-messages?idx=0&limit=' + PAGE_SIZE)).json();
      state.conversation = {
        id: data.conversation.id,
        title: data.conversation.title,
        source: data.conversation.source,
        total: data.conversation.total,
        messages: (page && page.messages) || []
      };
      state.viewOffset = page && page.dayStart != null ? page.dayStart : 0;
      state.dayMode = page && page.day ? {
        day: page.day,
        dayStart: page.dayStart != null ? page.dayStart : 0,
        dayTotal: page.total,
        prevDay: page.prevDay,
        nextDay: page.nextDay
      } : null;
      state.openIds = Object.create(null);
      state.explainCache = Object.create(null);
      stopSpeak();
      state.speakError = '';

      renderExportReport(data.report, data.elapsedMs);
      ensureSentinel();
      fullRender();
      window.scrollTo({ top: 0, behavior: 'auto' });
      return true;
    } catch (e) {
      showReport({
        kind: 'warn',
        lines: [
          '<strong>连不上本地服务器</strong>',
          '这个导入方式需要通过 node server.js 启动的页面打开。直接双击 index.html 时没有接口可用。',
          '错误：' + (e && e.message)
        ]
      });
      return false;
    }
  }

  function renderExportReport(r, elapsed) {
    var lines = [];
    lines.push('<strong>' + r.total + ' 条消息，' + r.senders + ' 位发言者' + (r.systemLines ? '，' + r.systemLines + ' 条系统提示' : '') + '</strong>');
    if (r.timeRange) {
      var a = new Date(r.timeRange.start);
      var b = new Date(r.timeRange.end);
      lines.push('时间范围 ' + a.getFullYear() + '-' + pad2(a.getMonth() + 1) + '-' + pad2(a.getDate()) +
        ' 到 ' + b.getFullYear() + '-' + pad2(b.getMonth() + 1) + '-' + pad2(b.getDate()) + '。');
    }
    var mediaBits = [];
    if (r.media.image) mediaBits.push('图片 ' + r.media.image);
    if (r.media.video) mediaBits.push('视频 ' + r.media.video);
    if (r.media.file) mediaBits.push('文件 ' + r.media.file);
    if (r.media.forward) mediaBits.push('转发 ' + r.media.forward);
    if (r.media.card) mediaBits.push('卡片 ' + r.media.card);
    if (mediaBits.length) lines.push('媒体：' + mediaBits.join('、') + '。');

    if (r.replyTotal) {
      lines.push('引用 ' + r.replyTotal + ' 条，其中 ' + (r.replyTotal - r.replyMiss) + ' 条能找到原消息' +
        (r.replyMiss ? '，' + r.replyMiss + ' 条目标已消失' : '') + '。');
    }
    if (r.badLines) lines.push('解析失败的行：' + r.badLines + '。');
    if (r.mediaFileCount === 0) {
      lines.push('<strong>这次导出没带图片原件</strong>——JSON 格式只记录“这里有一张图”，图片文件要另外导出 HTML 格式才会附上。');
    } else if (r.mediaHit) {
      lines.push('图片原件已对应 ' + r.mediaHit + ' 个' + (r.mediaMiss ? '，' + r.mediaMiss + ' 个没找到' : '') + '。');
    }
    if (r.duplicate) lines.push('重复消息已去掉：' + r.duplicate + ' 条。');
    lines.push('解析耗时 ' + elapsed + ' 毫秒。');
    showReport({ kind: 'ok', lines: lines });
  }

  /* ---------------- 报告与示例 ---------------- */

  function showReport(opts) {
    var box = dom.report;
    box.hidden = false;
    box.className = 'report' + (opts.kind === 'warn' ? ' is-warn' : '');
    box.innerHTML = '';
    (opts.lines || []).forEach(function (html) {
      var span = el('span', { class: 'report-line' });
      span.innerHTML = html;
      box.appendChild(span);
    });
  }

  function loadSample() {
    stopSpeak();
    state.speakError = '';
    state.openIds = Object.create(null);
    var s = window.ChatSample.conversation;
    state.conversation = {
      id: s.id,
      title: s.title,
      source: s.source,
      members: s.members,
      messages: s.messages.slice()
    };
    state.viewOffset = 0;
    state.dayMode = null;
    state.explainCache = Object.create(null);
    dom.report.hidden = true;
    ensureSentinel();
    fullRender();
    save();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* ---------------- 皮肤 ---------------- */

  function applySkin(skin) {
    state.skin = skin === 'paper' ? 'paper' : 'qq';
    document.body.setAttribute('data-skin', state.skin);
    if (dom.btnSkin) {
      dom.btnSkin.textContent = state.skin === 'qq' ? '素净外观' : 'QQ 外观';
    }
  }

  /* ---------------- 事件 ---------------- */

  function bindEvents() {
    if (dom.dayJumpDate) dom.dayJumpDate.addEventListener('change', function () {
      if (dom.dayJumpDate.value) jumpToDay(dom.dayJumpDate.value);
    });
    if (dom.btnBackToChat) dom.btnBackToChat.addEventListener('click', function () {
      bootFromServer(true).then(function () { dom.btnBackToChat.hidden = true; });
    });
    [dom.btnSample, dom.btnSampleEmpty].forEach(function (b) {
      if (b) b.addEventListener('click', loadSample);
    });
    [dom.btnImport, dom.btnImportEmpty].forEach(function (b) {
      if (b) b.addEventListener('click', openImportSheet);
    });
    if (dom.btnSkin) {
      dom.btnSkin.addEventListener('click', function () {
        applySkin(state.skin === 'qq' ? 'paper' : 'qq');
        save();
      });
    }

    if (dom.btnSearch) dom.btnSearch.addEventListener('click', openSearch);
    if (dom.btnRunSearch) dom.btnRunSearch.addEventListener('click', function () { runSearch(true); });
    if (dom.btnClearSearch) dom.btnClearSearch.addEventListener('click', clearSearchFilters);
    if (dom.btnBackToSearch) dom.btnBackToSearch.addEventListener('click', backToSearch);
    /* ---- 解读设置面板 ---- */
    function openExplainSetup() {
      dom.cfgStatus.textContent = '';
      dom.cfgApiKey.value = '';
      dom.cfgApiKey.placeholder = '加载中…';
      if (dom.explainSheet.showModal) dom.explainSheet.showModal();
      fetch('/api/explain-config').then(function (r) { return r.json(); }).then(function (d) {
        if (!d || !d.ok) { dom.cfgStatus.textContent = '读不到配置（直开文件时不可用）。'; return; }
        dom.cfgBaseUrl.value = d.baseUrl || '';
        dom.cfgModel.value = d.model || '';
        dom.cfgApiKey.placeholder = d.hasKey ? '已保存（尾号 ' + d.keyTail + '），留空不改动' : '还没填 Key，去 Magpie 设置页复制';
      }).catch(function () {
        dom.cfgStatus.textContent = '读不到配置（没有服务器时不可用）。';
      });
    }
    function saveExplainSetup() {
      var payload = {
        baseUrl: dom.cfgBaseUrl.value,
        model: dom.cfgModel.value
      };
      var key = dom.cfgApiKey.value.trim();
      if (key === '-') payload.apiKey = ''; // 显式清除
      else if (key) payload.apiKey = key;
      dom.cfgStatus.textContent = '保存中…';
      fetch('/api/explain-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d && d.ok) {
          dom.cfgStatus.textContent = '已保存。现在可以点「讲讲这句”试试。';
          dom.cfgApiKey.value = '';
          dom.cfgApiKey.placeholder = d.hasKey ? '已保存，留空不改动' : '尚未填 Key';
        } else {
          dom.cfgStatus.textContent = '保存失败：' + ((d && d.error) || '未知错误');
        }
      }).catch(function (e) {
        dom.cfgStatus.textContent = '保存失败：' + ((e && e.message) || '网络错误');
      });
    }
    if (dom.btnExplainSetup) dom.btnExplainSetup.addEventListener('click', openExplainSetup);
    if (dom.btnSaveConfig) dom.btnSaveConfig.addEventListener('click', saveExplainSetup);
    if (dom.btnCloseConfig) dom.btnCloseConfig.addEventListener('click', function () {
      if (dom.explainSheet.close) dom.explainSheet.close();
    });

    /* ---- 热点时间线面板 ---- */
    var hotspotPollTimer = null;
    function hotspotClock(ms) {
      var d = new Date(ms);
      var p = function (n) { return n < 10 ? '0' + n : '' + n; };
      return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function renderHotspotPanel(data) {
      var st = data.state || {};
      var records = data.records || [];
      var lines = [];
      if (!state.conversation) {
        lines.push('还没有导入会话。');
      } else if (st.running) {
        lines.push('正在挖掘当前时段…（几秒到两分钟，看模型速度）');
      } else if (st.finished) {
        lines.push('整份记录已总结完，共 ' + (st.windowsDone || 0) + ' 段（其中 ' + (st.skippedWindows || 0) + ' 段无热点已跳过）。');
      } else {
        lines.push('已总结 ' + (st.windowsDone || 0) + ' 段，其中 ' + (st.skippedWindows || 0) + ' 段无热点跳过。');
        if (st.nextRunAt) lines.push('下次自动挖掘：' + hotspotClock(st.nextRunAt));
      }
      if (st.lastError) lines.push('上次出错：' + st.lastError);
      dom.hotspotStatus.textContent = lines.join(' ');
      dom.btnHotspotRun.disabled = !!st.running;

      dom.hotspotList.textContent = '';
      if (!records.length) {
        dom.hotspotList.appendChild(el('p', { class: 'hotspot-empty', text: st.running ? '挖掘中，稍等片刻…' : '还没有记录。' }));
        return;
      }
      records.forEach(function (rec) {
        if (rec.skipped) {
          dom.hotspotList.appendChild(el('p', { class: 'hotspot-skiprow', text: '· ' + (rec.windowLabel || '') + ' 无热点：' + (rec.reason || '') }));
          return;
        }
        var box = el('div', { class: 'hotspot-window' });
        box.appendChild(el('div', { class: 'hotspot-window-head', text: rec.windowLabel + '（' + rec.messageCount + ' 条消息）' }));
        (rec.hotspots || []).forEach(function (h) {
          var item = el('div', { class: 'hotspot-item' });
          var head = el('div', { class: 'hotspot-item-head' });
          head.appendChild(el('span', { class: 'hotspot-heat heat-' + h.heat, text: '热度 ' + h.heat }));
          head.appendChild(el('span', { class: 'hotspot-title', text: h.title }));
          item.appendChild(head);
          item.appendChild(el('p', { class: 'hotspot-summary', text: h.summary }));
          var foot = el('div', { class: 'hotspot-item-foot' });
          foot.appendChild(el('span', { class: 'hotspot-anchor-time', text: (h.anchorSender ? h.anchorSender + ' · ' : '') + h.anchorTime }));
          var jump = el('button', { class: 'btn btn-ghost btn-small', type: 'button', text: '跳到讨论' });
          jump.addEventListener('click', function () {
            if (dom.hotspotSheet.close) dom.hotspotSheet.close();
            jumpToIndex(h.anchorIdx, h.anchorId).then(function (node) {
              if (node) node.scrollIntoView({ block: 'center' });
            });
          });
          foot.appendChild(jump);
          item.appendChild(foot);
          box.appendChild(item);
        });
        dom.hotspotList.appendChild(box);
      });
    }
    async function refreshHotspotPanel() {
      try {
        var r = await (await fetch('/api/hotspots')).json();
        if (r && r.ok) renderHotspotPanel(r);
      } catch (e) {
        dom.hotspotStatus.textContent = '读不到热点（' + ((e && e.message) || '网络错误') + '）。直开文件时此功能不可用。';
      }
    }
    function openHotspotPanel() {
      if (dom.hotspotSheet.showModal) dom.hotspotSheet.showModal();
      refreshHotspotPanel();
      if (hotspotPollTimer) clearInterval(hotspotPollTimer);
      hotspotPollTimer = setInterval(function () {
        if (!dom.hotspotSheet.open) {
          clearInterval(hotspotPollTimer);
          hotspotPollTimer = null;
          return;
        }
        refreshHotspotPanel();
      }, 4000);
    }
    if (dom.btnHotspots) dom.btnHotspots.addEventListener('click', openHotspotPanel);
    if (dom.btnHotspotRun) dom.btnHotspotRun.addEventListener('click', async function () {
      dom.btnHotspotRun.disabled = true;
      dom.hotspotStatus.textContent = '已提交，挖掘中…';
      try { await fetch('/api/hotspots/run', { method: 'POST' }); } catch (e) { /* 面板轮询会显示错误 */ }
    });
    if (dom.btnCloseHotspots) dom.btnCloseHotspots.addEventListener('click', function () {
      if (dom.hotspotSheet.close) dom.hotspotSheet.close();
    });

    if (dom.searchInline) {
      var inlineTimer = null;
      dom.searchInline.addEventListener('input', function () {
        var v = dom.searchInline.value;
        if (dom.searchQ) dom.searchQ.value = v;
        if (inlineTimer) clearTimeout(inlineTimer);
        inlineTimer = setTimeout(function () {
          inlineTimer = null;
          if (v.trim()) {
            openSearch({ keepFocus: true });
            runSearch(true);
          } else {
            closeSearch();
          }
        }, 350);
      });
      dom.searchInline.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (inlineTimer) { clearTimeout(inlineTimer); inlineTimer = null; }
          if (dom.searchInline.value.trim()) {
            if (dom.searchQ) dom.searchQ.value = dom.searchInline.value;
            openSearch({ keepFocus: true });
            runSearch(true);
          }
        } else if (e.key === 'Escape') {
          dom.searchInline.value = '';
          if (dom.searchQ) dom.searchQ.value = '';
          closeSearch();
        }
      });
    }
    if (dom.searchQ) {
      dom.searchQ.addEventListener('input', function () {
        if (dom.searchInline) dom.searchInline.value = dom.searchQ.value;
      });
      dom.searchQ.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); runSearch(true); }
      });
    }
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!dom.searchView.hidden) closeSearch();
    });

    dom.stream.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-action]');
      if (!btn) return;
      var action = btn.dataset.action;

      if (action === 'toggle-explain') { toggleExplain(btn.dataset.msgId, btn); return; }
      if (action === 'speak') {
        var msg = findMessage(btn.dataset.msgId);
        if (!msg) return;
        var data = explainFor(msg);
        if (data && data.text) startSpeak(msg.id, data.text);
        return;
      }
      if (action === 'stop') { stopSpeak(); return; }
      if (action === 'jump') { jumpTo(btn); return; }
    });

    dom.stream.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var q = e.target.closest('[data-action="jump"]');
      if (!q) return;
      e.preventDefault();
      jumpTo(q);
    });

    dom.stream.addEventListener('change', function (e) {
      var sel = e.target.closest('[data-action="rate"]');
      if (!sel) return;
      var v = Number(sel.value);
      if (v > 0) { state.rate = v; save(); }
    });

    // 导入面板页签
    dom.sheetTabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        switchTab(tab.dataset.tab);
        if (tab.dataset.tab === 'export') refreshExportList();
      });
    });

    dom.btnCancelImport.addEventListener('click', function () { dom.importSheet.close(); });
    dom.btnCloseExport.addEventListener('click', function () { dom.importSheet.close(); });
    dom.btnRefreshExports.addEventListener('click', refreshExportList);

    dom.btnPickFile.addEventListener('click', function () { dom.fileInput.click(); });
    dom.fileInput.addEventListener('change', function () {
      var f = dom.fileInput.files && dom.fileInput.files[0];
      dom.fileName.textContent = f ? f.name : '未选择文件';
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        dom.pasteArea.value = String(reader.result || '');
        dom.fileName.textContent = f.name + '（已读入文本框，可检查后导入）';
      };
      reader.onerror = function () {
        dom.fileName.textContent = '读文件失败：' + ((reader.error && reader.error.message) || '未知错误');
      };
      reader.readAsText(f, 'utf-8');
    });

    dom.btnDoImport.addEventListener('click', function () {
      var text = dom.pasteArea.value;
      var title = dom.fileInput.files && dom.fileInput.files[0]
        ? dom.fileInput.files[0].name
        : '粘贴的聊天文本';
      if (applyText(text, title)) {
        dom.importSheet.close();
        dom.pasteArea.value = '';
        dom.fileInput.value = '';
        dom.fileName.textContent = '未选择文件';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });

    if (tts.supported) {
      if ('onvoiceschanged' in window.speechSynthesis) {
        window.speechSynthesis.onvoiceschanged = refreshVoices;
      }
      refreshVoices();
      setTimeout(refreshVoices, 400);
    }

    window.addEventListener('beforeunload', function () {
      if (tts.supported) window.speechSynthesis.cancel();
    });

    window.addEventListener('scroll', onScroll, { passive: true });

    // 兜底轮询：IntersectionObserver 与 scroll 在某些环境（包括无头浏览器）不触发，
    // 每 400ms 看一次距离底部，没干活就立即返回，开销可忽略。
    setInterval(function () {
      var conv = state.conversation;
      if (!conv || state.loadingMore || state.exhausted) return;
      if (state.renderCursor < conv.messages.length) { ensureMore(); return; }
      if (!isRemote(conv)) return;
      var doc = document.documentElement;
      if (doc.scrollHeight - (window.scrollY + window.innerHeight) < 900) ensureMore();
    }, 400);
  }

  function switchTab(name) {
    dom.sheetTabs.forEach(function (t) {
      var on = t.dataset.tab === name;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    dom.tabPanels.forEach(function (p) {
      p.hidden = p.dataset.panel !== name;
    });
  }

  async function refreshExportList() {
    var box = dom.exportList;
    box.textContent = '';
    box.appendChild(el('span', { class: 'export-empty', text: '正在扫描导出目录…' }));
    try {
      var data = await (await fetch('/api/scan-exports')).json();
      box.textContent = '';
      if (!data.dirs || !data.dirs.length) {
        box.appendChild(el('div', { class: 'export-empty' }, [
          el('div', { text: '没在默认位置找到 QCE 导出目录。' }),
          el('div', { class: 'export-hint', text: '默认找：文档 › QQChatExporter › exports' }),
          data.roots && data.roots.length ? el('div', { class: 'export-hint', text: '实际存在的根目录：' + data.roots.join('；') }) : null
        ]));
        return;
      }
      data.dirs.forEach(function (d) {
        var item = el('button', { class: 'export-item', type: 'button' }, [
          el('span', { class: 'export-name', text: d.chatName || d.name }),
          el('span', { class: 'export-meta', text: [d.totalMessages ? d.totalMessages + ' 条' : '条数未知', d.hasManifest ? '含 manifest' : '无 manifest'].join(' · ') }),
          el('span', { class: 'export-path', text: d.path })
        ]);
        item.addEventListener('click', async function () {
          item.classList.add('is-busy');
          item.disabled = true;
          var ok = await loadExport(d.path);
          item.classList.remove('is-busy');
          item.disabled = false;
          if (ok) dom.importSheet.close();
        });
        box.appendChild(item);
      });
    } catch (e) {
      box.textContent = '';
      box.appendChild(el('div', { class: 'export-empty' }, [
        el('div', { text: '连不上本地服务器。' }),
        el('div', { class: 'export-hint', text: '这个功能要用 node server.js 启动的页面。直接双击 index.html 时没有接口可用，可以先用「粘贴文本 / TXT」。' })
      ]));
    }
  }

  async function jumpTo(node) {
    var id = node.dataset.targetId;
    if (!id) return;

    // 已渲染的直接滚
    var target = dom.stream.querySelector('[data-msg-id="' + cssEscape(id) + '"]');
    if (!target && state.conversation) {
      // 在已加载但未渲染的范围里
      var idx = -1;
      for (var i = 0; i < state.conversation.messages.length; i++) {
        if (state.conversation.messages[i].id === id) { idx = i; break; }
      }
      // 远程会话：向服务器问位置
      if (idx < 0 && isRemote(state.conversation)) {
        try {
          var r = await (await fetch('/api/locate?id=' + encodeURIComponent(id))).json();
          if (r && r.index >= 0) idx = r.index;
        } catch { /* 忽略 */ }
      }
      if (idx < 0) {
        showReport({ kind: 'warn', lines: ['被引用的原消息不在这次导出里，只能看到引用摘要。'] });
        return;
      }
      await jumpToIndex(idx, id);
    }

    var target2 = dom.stream.querySelector('[data-msg-id="' + cssEscape(id) + '"]');
    if (!target2) {
      showReport({ kind: 'warn', lines: ['被引用的原消息不在这次导出里，只能看到引用摘要。'] });
      return;
    }
    target2.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target2.classList.remove('is-flash');
    void target2.offsetWidth;
    target2.classList.add('is-flash');
  }

  /*
   * 深页定位：统一走「进目标所在那天 + 定位到当天内偏移 + 高亮」。
   * 一次 day-messages?idx= 请求同时拿到天元数据与上下文窗口，不再需要独立窗口摆位。
   */
  async function jumpToIndex(idx, highlightId) {
    var conv = state.conversation;
    if (!conv || idx < 0) return null;

    if (!isRemote(conv)) {
      // 本地会话：数据全在内存，直接渲染到位
      while (state.renderCursor <= idx) appendNext(PAGE_SIZE);
      return dom.stream.querySelector('[data-msg-id="' + cssEscape(highlightId) + '"]');
    }

    var inWindow = idx >= state.viewOffset && idx < state.viewOffset + conv.messages.length;
    if (!inWindow) {
      var r = await (await fetch('/api/day-messages?idx=' + idx + '&limit=' + (PAGE_SIZE + 30))).json();
      if (!r || !r.ok || r.notFound || !r.messages || !r.messages.length) {
        showReport({ kind: 'warn', lines: ['定位失败：服务器没返回那个位置的消息。'] });
        return null;
      }
      conv.messages = r.messages;
      state.viewOffset = r.dayStart + r.offset;
      state.dayMode = {
        day: r.day,
        dayStart: r.dayStart,
        dayTotal: r.total,
        prevDay: r.prevDay,
        nextDay: r.nextDay
      };
      state.exhausted = false;
      dom.searchView.hidden = true;
      dom.stream.hidden = false;
      dom.empty.hidden = true;
      dom.report.hidden = true;
      resetRender();
      ensureTopSentinel();
      appendNext(conv.messages.length);
      ensureSentinel();
      syncDayInput(r.day);
    }
    var local = idx - state.viewOffset;
    while (state.renderCursor <= local) appendNext(PAGE_SIZE);
    var wantId = highlightId || (conv.messages[local] ? conv.messages[local].id : null);
    if (wantId) {
      return dom.stream.querySelector('[data-msg-id="' + cssEscape(wantId) + '"]');
    }
    return null;
  }

  /* 按天回溯：选日期 → 进入那天，从那天第一条读起 */
  async function jumpToDay(day) {
    var conv = state.conversation;
    if (!conv || !day) return;
    if (!isRemote(conv)) {
      // 本地会话：在内存里找该天第一条
      var idx = -1;
      for (var i = 0; i < conv.messages.length; i++) {
        if (window.SearchCore.dayKeyOfMsg(conv.messages[i]) === day) { idx = i; break; }
      }
      if (idx < 0) { showReport({ kind: 'warn', lines: ['这一天没有消息。'] }); return; }
      dom.searchView.hidden = true;
      dom.stream.hidden = false;
      resetRender();
      appendNext(Math.min(idx + PAGE_SIZE, conv.messages.length));
      window.scrollTo({ top: 0, behavior: 'auto' });
      return;
    }
    await enterDay(day);
    showReport({ kind: 'info', lines: ['已到 ' + day + '。往下滚继续读，翻完这天自动接下一天；滚到顶点回看前一天。'] });
  }

  async function toggleExplain(msgId, btn) {
    if (state.openIds[msgId]) {
      delete state.openIds[msgId];
      if (state.speakingId === msgId) stopSpeak();
      btn.setAttribute('aria-expanded', 'false');
      btn.textContent = '讲讲这句';
      var host = btn.closest('.msg-item').querySelector('[data-explain-host]');
      if (host) host.textContent = '';
      return;
    }
    state.openIds[msgId] = true;
    btn.setAttribute('aria-expanded', 'true');
    btn.textContent = '收起解释';
    var msg = findMessage(msgId);
    var hostEl = btn.closest('.msg-item').querySelector('[data-explain-host]');
    if (hostEl && msg) {
      hostEl.textContent = '';
      // 示例消息：手工解释，同步渲染
      if (msg.isSample && window.ChatSample && window.ChatSample.getExplanation(msg.id)) {
        hostEl.appendChild(buildExplanation(msg));
        return;
      }
      // 其余：真模型异步解释
      hostEl.appendChild(buildExplanationLoading());
      var r;
      try {
        var payload = { msgId: msgId };
        if (!isRemote(state.conversation)) {
          // 本地会话：直接传文本与上下文
          var conv = state.conversation;
          var idx = -1;
          for (var i = 0; i < conv.messages.length; i++) { if (conv.messages[i].id === msgId) { idx = i; break; } }
          payload = { text: msg.text || '', sender: msg.sender || '', context: [] };
          if (idx >= 0) {
            for (var j = Math.max(0, idx - 2); j <= Math.min(conv.messages.length - 1, idx + 2); j++) {
              if (j === idx) continue;
              var c = conv.messages[j];
              if (c && c.text) payload.context.push((c.sender || '') + ': ' + c.text.slice(0, 160));
            }
          }
        }
        r = await (await fetch('/api/explain', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })).json();
      } catch (e) {
        r = { ok: false, error: (e && e.message) || '网络错误' };
      }
      // 展开状态可能已被用户收起
      if (!state.openIds[msgId]) return;
      hostEl.textContent = '';
      if (r && r.ok) {
        state.explainCache[msgId] = r.text;
        hostEl.appendChild(buildExplanation({ id: msgId }, r.text));
      } else {
        hostEl.appendChild(buildExplanationError(r, msgId));
      }
    }
  }

  function buildExplanationLoading() {
    var box = el('div', { class: 'explain is-loading' });
    box.appendChild(el('div', { class: 'explain-head' }, [
      el('span', { class: 'explain-label', text: '解释' }),
      el('span', { class: 'badge badge-quiet', text: '模型解读中…' })
    ]));
    box.appendChild(el('p', { class: 'explain-text is-placeholder', text: '正在把这句话发给模型，等它回话…' }));
    return box;
  }

  function buildExplanationError(r, msgId) {
    var box = el('div', { class: 'explain is-error-box' });
    var lines = ['没拿到解释：' + ((r && r.error) || '未知原因')];
    if (r && r.needConfig) {
      lines.push('点顶栏「解读设置」填一次模型网关的 Key 就能用。');
    } else {
      lines.push('可以再点一次「讲讲这句」重试。');
    }
    box.appendChild(el('div', { class: 'explain-head' }, [el('span', { class: 'explain-label', text: '解释' }), el('span', { class: 'badge badge-quiet', text: '失败' })]));
    box.appendChild(el('p', { class: 'explain-text is-placeholder', text: lines.join(' ')}));
    return box;
  }

  /**
   * 启动时先看服务器上有没有上次导入的会话。
   * 有就直接打开——双击启动或重新刷新，看到的都是群聊，不用再导一次。
   */
  async function bootFromServer(force) {
    // 本地文本/示例会话 = 最后查看的会话，刷新后应回到它；服务器有群聊时给显式出口按钮
    if (state.conversation && !isRemote(state.conversation) && !force) {
      try {
        var st0 = await (await fetch('/api/status')).json();
        if (st0 && st0.session && st0.session.total) dom.btnBackToChat.hidden = false;
      } catch { /* 无服务器就无所谓切回 */ }
      return false;
    }
    var st;
    try {
      st = await (await fetch('/api/status')).json();
    } catch (e) {
      return false; // 没有服务器（file:// 直接打开）就看本地
    }
    if (!st || !st.session || !st.session.total) return false;
    if (state.conversation && state.conversation.id === st.session.id) return true;

    try {
      var page = await (await fetch('/api/day-messages?idx=0&limit=' + PAGE_SIZE)).json();
      state.conversation = {
        id: st.session.id,
        title: st.session.title,
        source: st.session.source,
        total: st.session.total,
        messages: (page && page.messages) || []
      };
      state.viewOffset = page && page.dayStart != null ? page.dayStart : 0;
      state.dayMode = page && page.day ? {
        day: page.day,
        dayStart: page.dayStart != null ? page.dayStart : 0,
        dayTotal: page.total,
        prevDay: page.prevDay,
        nextDay: page.nextDay
      } : null;
      state.openIds = Object.create(null);
      state.explainCache = Object.create(null);
      stopSpeak();
      state.speakError = '';
      dom.report.hidden = true;
      dom.btnBackToChat.hidden = true;
      ensureSentinel();
      fullRender();
      return true;
    } catch (e) {
      return false;
    }
  }

  function openImportSheet() {
    dom.fileName.textContent = '未选择文件';
    switchTab('text');
    if (typeof dom.importSheet.showModal === 'function') dom.importSheet.showModal();
    else dom.importSheet.setAttribute('open', '');
    setTimeout(function () { dom.pasteArea.focus(); }, 30);
  }

  /* ---------------- 启动 ---------------- */

  /**
   * 本地文件（file://）打开时顶部挂一条醒目提示。
   * 这是最常见的走错门：双击了 index.html，而真实群聊必须在服务器页面里看。
   */
  function showProtocolBanner() {
    if (location.protocol !== 'file:') return;
    var bar = el('div', { class: 'proto-bar' }, [
      el('strong', { text: '现在看的是文件，不是软件页面。' }),
      el('span', {
        text: ' 真实群聊要在 http://127.0.0.1:4173/ 打开——双击项目文件夹里的「启动」会自动跳过去。这里只能看示例和粘贴文本。'
      })
    ]);
    document.body.insertBefore(bar, document.body.firstChild);
  }

  function init() {
    dom.stream = document.getElementById('stream');
    dom.empty = document.getElementById('emptyState');
    dom.report = document.getElementById('report');
    dom.convMeta = document.getElementById('convMeta');
    dom.voiceStatus = document.getElementById('voiceStatus');
    dom.btnSample = document.getElementById('btnSample');
    dom.btnSampleEmpty = document.getElementById('btnSampleEmpty');
    dom.btnImport = document.getElementById('btnImport');
    dom.btnImportEmpty = document.getElementById('btnImportEmpty');
    dom.btnSkin = document.getElementById('btnSkin');
    dom.importSheet = document.getElementById('importSheet');
    dom.pasteArea = document.getElementById('pasteArea');
    dom.fileInput = document.getElementById('fileInput');
    dom.fileName = document.getElementById('fileName');
    dom.btnPickFile = document.getElementById('btnPickFile');
    dom.btnCancelImport = document.getElementById('btnCancelImport');
    dom.btnDoImport = document.getElementById('btnDoImport');
    dom.sheetTabs = Array.prototype.slice.call(document.querySelectorAll('.sheet-tabs .tab'));
    dom.tabPanels = Array.prototype.slice.call(document.querySelectorAll('.tab-panel'));
    dom.exportList = document.getElementById('exportList');
    dom.btnRefreshExports = document.getElementById('btnRefreshExports');
    dom.btnCloseExport = document.getElementById('btnCloseExport');
    dom.btnBackToChat = document.getElementById('btnBackToChat');
    dom.dayJumpDate = document.getElementById('dayJumpDate');
    dom.searchInline = document.getElementById('searchInline');
    dom.btnSearch = document.getElementById('btnSearch');
    dom.btnExplainSetup = document.getElementById('btnExplainSetup');
    dom.explainSheet = document.getElementById('explainSheet');
    dom.cfgBaseUrl = document.getElementById('cfgBaseUrl');
    dom.cfgModel = document.getElementById('cfgModel');
    dom.cfgApiKey = document.getElementById('cfgApiKey');
    dom.cfgStatus = document.getElementById('cfgStatus');
    dom.btnSaveConfig = document.getElementById('btnSaveConfig');
    dom.btnCloseConfig = document.getElementById('btnCloseConfig');
    dom.btnHotspots = document.getElementById('btnHotspots');
    dom.hotspotSheet = document.getElementById('hotspotSheet');
    dom.hotspotStatus = document.getElementById('hotspotStatus');
    dom.hotspotList = document.getElementById('hotspotList');
    dom.btnHotspotRun = document.getElementById('btnHotspotRun');
    dom.btnCloseHotspots = document.getElementById('btnCloseHotspots');
    dom.searchView = document.getElementById('searchView');
    dom.searchQ = document.getElementById('searchQ');
    dom.searchType = document.getElementById('searchType');
    dom.searchSender = document.getElementById('searchSender');
    dom.searchFrom = document.getElementById('searchFrom');
    dom.searchTo = document.getElementById('searchTo');
    dom.btnRunSearch = document.getElementById('btnRunSearch');
    dom.btnClearSearch = document.getElementById('btnClearSearch');
    dom.searchMeta = document.getElementById('searchMeta');
    dom.searchResults = document.getElementById('searchResults');
    dom.btnBackToSearch = document.getElementById('btnBackToSearch');

    load();
    applySkin(state.skin);
    showProtocolBanner();
    bindEvents();
    ensureSentinel();
    fullRender();
    renderVoiceStatus();
    bootFromServer();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // 调试钩子：排障和自动化测试用
  window.__qqcr = {
    ensureMore: ensureMore,
    getState: function () {
      return {
        renderCursor: state.renderCursor,
        loaded: state.conversation ? state.conversation.messages.length : 0,
        total: state.conversation ? state.conversation.total : 0,
        source: state.conversation ? state.conversation.source : null,
        loading: state.loadingMore,
        exhausted: state.exhausted,
        viewOffset: state.viewOffset,
        dayMode: state.dayMode
      };
    }
  };
})();
