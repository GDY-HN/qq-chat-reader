/*
 * QQ Chat Exporter 导出格式 → 群聊阅读器消息模型
 *
 * 支持两种输入：
 *   1. QCE 原生 chunked JSONL（每条一行 JSON）+ manifest.json
 *   2. 聚合后的单文件 JSON（{ chatInfo, statistics, messages: [] }）
 *
 * 浏览器与 Node 共用这一份：Node 里 module.exports，浏览器里 window.QceImporter。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QceImporter = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 通用小工具 ---------------- */

  function toMs(v) {
    if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
    if (typeof v === 'string') {
      var t = Date.parse(v);
      return isNaN(t) ? 0 : t;
    }
    return 0;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function dayKey(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function hhmm(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /** 头像文件名：昵称_uin.jpg */
  function avatarKey(uin, name) {
    if (!uin) return '';
    return uin + '.jpg';
  }

  /* ---------------- 正文与媒体拆分 ---------------- */

  /**
   * QCE 的 content.elements 是有序数组，正文、@、表情、媒体、引用都在里面。
   * 这里拆成：纯文字（含 @ 与表情占位）、媒体数组、引用对象。
   */
  function splitElements(elements) {
    var textParts = [];
    var media = [];
    var reply = null;

    (elements || []).forEach(function (e) {
      var d = (e && e.data) || {};
      switch (e && e.type) {
        case 'text':
          textParts.push(d.text || '');
          break;
        case 'at':
          textParts.push('@' + (d.name || '某人'));
          break;
        case 'face':
          // QQ 内置表情：/点赞 → [点赞]
          textParts.push('[' + String(d.name || '表情').replace(/^\//, '') + ']');
          break;
        case 'market_face':
          textParts.push(d.name || '[表情]');
          break;
        case 'reply':
          reply = {
            id: d.referencedMessageId || d.messageId || '',
            sender: d.senderName || '',
            summary: String(d.content || '').slice(0, 80)
          };
          break;
        case 'image':
          media.push({
            type: 'image',
            name: d.filename || '',
            md5: String(d.md5 || '').toLowerCase(),
            width: d.width || 0,
            height: d.height || 0,
            size: d.size || 0,
            sticker: d.subType === 'sticker',
            src: null
          });
          break;
        case 'video':
          media.push({
            type: 'video',
            name: d.filename || '',
            size: d.size || 0,
            duration: d.duration || 0,
            src: null
          });
          break;
        case 'file':
          media.push({ type: 'file', name: d.filename || '', size: d.size || 0, src: null });
          break;
        case 'forward':
          media.push({
            type: 'forward',
            title: d.title || '转发的聊天记录',
            count: d.messageCount || (Array.isArray(d.preview) ? d.preview.length : 0),
            summary: d.summary || '',
            preview: (Array.isArray(d.preview) ? d.preview : []).slice(0, 6).map(function (p) {
              return typeof p === 'string' ? p : (p && (p.text || p.summary)) || '';
            })
          });
          break;
        case 'json':
          media.push({
            type: 'card',
            title: d.title || d.summary || '卡片消息',
            desc: d.description || ''
          });
          break;
        case 'system':
          break;
        default:
          break;
      }
    });

    return { text: textParts.join('').trim(), media: media, reply: reply };
  }

  /* ---------------- QCE 原生格式 ---------------- */

  function mapQceMessage(m, idx, selfUid) {
    var s = m.sender || {};
    var name = s.groupCard || s.name || s.nickname || '未知成员';
    var ts = toMs(m.timestamp != null ? m.timestamp : m.time);
    var content = m.content || {};
    var parts = splitElements(content.elements);

    var isSystem = !!m.system;
    var kind = isSystem ? 'system' : (m.recalled ? 'recall' : 'message');

    // 系统消息（撤回提示、入群提示等）直接用 content.text
    var text = isSystem ? String(content.text || '').trim() : parts.text;
    // 有些条目 text 为空但 content.text 有内容（极少见），兜底
    if (!text && !parts.media.length && content.text) text = String(content.text).trim();

    // 纯文本消息没有 elements 时（部分导出器版本），从 content.text 里剥掉媒体标记
    if (!parts.media.length && !isSystem) {
      var stripped = stripMediaTags(content.text || '');
      if (stripped) text = stripped;
    }

    return {
      id: m.id || ('qce-' + idx),
      source: 'qce',
      sourceOrder: idx,
      sender: name,
      senderUin: String(s.uin || ''),
      senderTitle: s.title || '',
      isSelf: !!(selfUid && s.uid === selfUid),
      kind: kind,
      ts: ts,
      text: text,
      elements: parts.media,
      replyTo: parts.reply
    };
  }

  /** 从纯文本里剥掉 [图片:xxx]、[文件:xxx] 这类标记 */
  function stripMediaTags(text) {
    return String(text || '')
      .replace(/\[(图片|文件|视频|语音)[:：][^\]]*\]/g, '')
      .replace(/\[回复消息\]/g, '')
      .replace(/\[JSON消息\]/g, '')
      .trim();
  }

  /**
   * 解析 QCE 原生 chunked JSONL。
   * files: [{ name, text }]，manifest: manifest.json 的内容（可选）
   */
  function parseQceChunks(files, manifest) {
    var selfUid = (manifest && manifest.chatInfo && manifest.chatInfo.selfUid) || '';
    var messages = [];
    var badLines = 0;
    var typeCount = {};

    files.forEach(function (f) {
      var lines = String(f.text || '').split('\n');
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (!line.trim()) continue;
        var m;
        try {
          m = JSON.parse(line);
        } catch (e) {
          badLines++;
          continue;
        }
        typeCount[m.type || 'unknown'] = (typeCount[m.type || 'unknown'] || 0) + 1;
        messages.push(mapQceMessage(m, messages.length, selfUid));
      }
    });

    return finalize(messages, {
      title: (manifest && manifest.chatInfo && manifest.chatInfo.name) || '导入的群聊',
      groupUin: (manifest && manifest.chatInfo && manifest.chatInfo.peerUid) || '',
      selfName: (manifest && manifest.chatInfo && manifest.chatInfo.selfName) || '',
      source: 'qce',
      badLines: badLines,
      typeCount: typeCount,
      avatarAvailable: true
    });
  }

  /* ---------------- 聚合 JSON 格式 ---------------- */

  function mapAggregateMessage(m, idx, selfUid) {
    var s = m.sender || {};
    var name = s.card || s.name || '未知成员';
    var ts = toMs(m.timestamp);
    var c = m.content || {};
    var text = stripMediaTags(c.text || '');
    var media = [];

    (c.resources || []).forEach(function (r) {
      if (!r || !r.type) return;
      if (r.type === 'image') {
        media.push({ type: 'image', name: r.filename || '', width: 0, height: 0, size: r.size || 0, src: null });
      } else if (r.type === 'video') {
        media.push({ type: 'video', name: r.filename || '', size: r.size || 0, duration: 0, src: null });
      } else if (r.type === 'file') {
        media.push({ type: 'file', name: r.filename || '', size: r.size || 0, src: null });
      }
    });

    return {
      id: m.id || ('agg-' + idx),
      source: 'json',
      sourceOrder: idx,
      sender: name,
      senderUin: String(s.uin || ''),
      senderTitle: '',
      isSelf: !!(selfUid && s.uid === selfUid),
      kind: m.isRecalled ? 'recall' : 'message',
      ts: ts,
      text: text,
      elements: media,
      replyTo: null
    };
  }

  /**
   * 解析聚合单文件 JSON：{ chatInfo, statistics, messages: [] }
   * 也兼容直接给一个消息数组。
   */
  function parseAggregateJson(json, selfUid) {
    var list = Array.isArray(json) ? json : (json && json.messages) || [];
    var title = (json && json.chatInfo && json.chatInfo.name) || '导入的群聊';
    var messages = list.map(function (m, i) { return mapAggregateMessage(m, i, selfUid); });
    return finalize(messages, {
      title: title,
      source: 'json',
      badLines: 0,
      typeCount: {},
      avatarAvailable: false
    });
  }

  /* ---------------- 收尾：排序、去重、统计 ---------------- */

  function finalize(messages, meta) {
    // 稳定排序：时间相同的保持源顺序
    var indexed = messages.map(function (m, i) { return { m: m, i: i }; });
    indexed.sort(function (a, b) {
      if (a.m.ts !== b.m.ts) return a.m.ts - b.m.ts;
      return a.i - b.i;
    });
    messages = indexed.map(function (x) { return x.m; });

    // 重复 ID 去重
    var seen = Object.create(null);
    var dup = 0;
    messages = messages.filter(function (m) {
      if (seen[m.id]) { dup++; return false; }
      seen[m.id] = true;
      return true;
    });

    messages.forEach(function (m, i) { m.sourceOrder = i; });

    // 引用命中统计
    var idSet = Object.create(null);
    messages.forEach(function (m) { idSet[m.id] = true; });
    var replyTotal = 0, replyMiss = 0;
    messages.forEach(function (m) {
      if (m.replyTo) {
        replyTotal++;
        if (!idSet[m.replyTo.id]) replyMiss++;
      }
    });

    // 媒体统计
    var mediaCount = { image: 0, video: 0, file: 0, forward: 0, card: 0 };
    messages.forEach(function (m) {
      (m.elements || []).forEach(function (e) {
        if (mediaCount[e.type] != null) mediaCount[e.type]++;
      });
    });

    var senders = Object.create(null);
    var systemCount = 0;
    messages.forEach(function (m) {
      if (m.kind === 'message') senders[m.sender] = true;
      else systemCount++;
    });

    return {
      conversation: {
        id: 'import-' + (messages.length ? messages[0].id + '-' + messages[messages.length - 1].id : Date.now()),
        title: meta.title,
        source: meta.source,
        total: messages.length,
        messages: messages
      },
      report: {
        total: messages.length,
        badLines: meta.badLines || 0,
        duplicate: dup,
        senders: Object.keys(senders).length,
        systemLines: systemCount,
        replyTotal: replyTotal,
        replyMiss: replyMiss,
        media: mediaCount,
        typeCount: meta.typeCount || {},
        timeRange: messages.length
          ? { start: messages[0].ts, end: messages[messages.length - 1].ts }
          : null,
        avatarAvailable: !!meta.avatarAvailable
      }
    };
  }

  /* ---------------- 现代 HTML 分块格式（qce-modern-html-chunked） ---------------- */

  /**
   * 从 data/chunks/*.js 里取出消息数组。
   * 文件形如：window.__QCE_CHUNK__ && window.__QCE_CHUNK__({id:"c000001",messages:[...]})
   *
   * 注意：里面是 JS 对象字面量（键名不加引号），不是 JSON，不能直接 JSON.parse。
   * 用沙箱跑一下，把传给 __QCE_CHUNK__ 的对象接住。
   */
  function extractChunkMessages(text) {
    var src = String(text || '');
    if (src.indexOf('__QCE_CHUNK__') < 0) return [];

    var captured = null;
    var hook = {
      __QCE_CHUNK__: function (obj) { captured = obj; }
    };

    // Node 里用 vm，浏览器里退回 Function；两边都不给文件系统或网络
    try {
      if (typeof require === 'function') {
        var vm = require('vm');
        var ctx = vm.createContext({ window: hook });
        vm.runInContext(src, ctx, { timeout: 10000 });
      } else {
        /* eslint-disable no-new-func */
        var fn = new Function('window', src);
        fn(hook);
      }
    } catch (e) {
      return [];
    }

    if (!captured || !Array.isArray(captured.messages)) return [];
    return captured.messages;
  }

  function stripTags(html) {
    return String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .trim();
  }

  /** 从消息 html 里抽图片/视频（头像的 http 外链不算） */
  function extractHtmlMedia(html) {
    var out = [];
    var re = /<img\b[^>]*>/gi;
    var m;
    while ((m = re.exec(html)) !== null) {
      var tag = m[0];
      var srcM = /src="([^"]+)"/.exec(tag);
      if (!srcM) continue;
      var src = srcM[1];
      if (!/^resources\//i.test(src)) continue; // 头像等外链跳过
      var altM = /alt="([^"]*)"/.exec(tag);
      var clsM = /class="([^"]*)"/.exec(tag);
      var cls = clsM ? clsM[1] : '';
      if (/reply-content-thumb/.test(cls)) continue; // 引用里的小图不重复算
      var base = src.split('/').pop();
      out.push({
        type: 'image',
        name: altM && altM[1] ? altM[1] : base,
        resource: src,
        md5: (/^([0-9a-f]{32})_/i.exec(base) || [])[1] || '',
        sticker: /sticker/.test(cls),
        width: 0,
        height: 0,
        size: 0,
        src: null
      });
    }
    return out;
  }

  /** 引用块：data-reply-to + 发起人 + 摘要 */
  function extractHtmlReply(html) {
    var m = /data-reply-to="([^"]+)"/.exec(html);
    if (!m) return null;
    var id = m[1];
    var who = /<strong>([^<]*)<\/strong>/.exec(html);
    var txt = /class="reply-content-text"[^>]*>([\s\S]*?)<\/div>/.exec(html);
    var summary = '';
    if (txt) {
      summary = stripTags(txt[1].replace(/<img[^>]*>/gi, '[图片]'));
    }
    return { id: id, sender: who ? who[1] : '', summary: summary.slice(0, 80) };
  }

  function mapModernMessage(m, idx, selfUid) {
    var html = m.html || '';
    var uinM = /nk=(\d+)/.exec(html);
    var media = extractHtmlMedia(html);
    var reply = extractHtmlReply(html);
    var isSystem = /class="message system"|class="system-message"/.test(html);
    // text 里会带 [图片:xxx] 这类占位，媒体已单独渲染，这里要剔掉
    var text = stripMediaTags(String(m.text || '')).trim();

    return {
      id: m.id || ('modern-' + idx),
      source: 'qce-html',
      sourceOrder: idx,
      sender: m.name || '',
      senderUin: uinM ? uinM[1] : '',
      senderTitle: '',
      isSelf: !!(selfUid && m.uid === selfUid),
      kind: isSystem ? 'system' : (/撤回了一条消息/.test(text) ? 'recall' : 'message'),
      ts: toMs(m.ts),
      text: text,
      elements: media,
      replyTo: reply
    };
  }

  /**
   * 解析现代 HTML 分块导出。
   * files: [{ name, text }]，manifest: data/manifest.json 的内容
   */
  function parseModernChunks(files, manifest) {
    var selfUid = (manifest && manifest.chat && manifest.chat.selfUid) || '';
    var title = (manifest && manifest.chat && manifest.chat.name) || '导入的群聊';
    var messages = [];
    var badFiles = 0;

    files.forEach(function (f) {
      var arr = extractChunkMessages(String(f.text || ''));
      if (!arr.length) { badFiles++; return; }
      arr.forEach(function (m) {
        messages.push(mapModernMessage(m, messages.length, selfUid));
      });
    });

    return finalize(messages, {
      title: title,
      source: 'qce-html',
      badLines: badFiles,
      typeCount: {},
      avatarAvailable: true,
      selfName: (manifest && manifest.chat && manifest.chat.selfName) || ''
    });
  }

  return {
    parseQceChunks: parseQceChunks,
    parseAggregateJson: parseAggregateJson,
    parseModernChunks: parseModernChunks,
    mapQceMessage: mapQceMessage,
    mapModernMessage: mapModernMessage,
    splitElements: splitElements,
    stripMediaTags: stripMediaTags,
    toMs: toMs,
    dayKey: dayKey,
    hhmm: hhmm,
    avatarKey: avatarKey
  };
});
