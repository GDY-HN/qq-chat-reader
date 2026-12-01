/*
 * 群聊阅读器 · 文本解析器
 * 把「复制粘贴来的群聊文本」拆成有结构的消息数组。
 * 浏览器里挂 window.ChatParser，Node 里 module.exports，同一份代码两边跑，
 * 方便写自测脚本（tools/parser-test.js）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ChatParser = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 时间与行头识别 ---------------- */

  // 可选的日期 + 时间，允许被 [] 【】 包起来
  // 支持：10:20 / 10:20:31 / 2026-11-29 10:20 / 2026/11/29 10:20:31 / [10:20]
  const RE_TIME = /^[\[【]?\s*((?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2})\s+)?(\d{1,2}:\d{2}(?::\d{2})?)\s*[\]】]?/;
  // 「昵称：内容」这种一行式：昵称不含空白与标点，长度 1-12，冒号后允许没有空格
  // 遗留风险：正文里行首的「注意：xxx」这类句子仍可能被当成消息头，见 README 已知限制
  const RE_NAME_COLON = /^([^\s：:，,。.！!？?；;、"'“”‘’()（）\[\]]{1,12})[：:](?!\/)\s*([\s\S]+)$/;

  // Markdown 聊天导出（如「**郭：**」独立行）的识别
  const RE_MD_HEADER_LINE = /^\*\*\s*([^*\n]{1,24}?)\s*：\s*\*\*\s*$/;
  const RE_MD_HEADER_WITH_TEXT = /^\*\*\s*([^*\n]{1,24}?)\s*：\s*\*\*\s+(.+)$/;
  const RE_MD_RULE = /^[-*_=]{3,}\s*$/;
  const RE_MD_HEADING = /^#{1,6}\s/;
  const RE_MD_QUOTE = /^>\s?/;
  const RE_MD_FENCE = /^(```|~~~)/;

  function isSentenceLike(s) {
    // 一行像「正文」而不是像「昵称」：有句读收尾、或够长、或含空白
    return /[。！？!?，,；;…~～]$/.test(s) || s.length > 20 || /\s{2,}/.test(s);
  }

  /**
   * 尝试把一行拆成 { time, name, text }。
   * 返回 null 表示这行不是消息头（应当作上一条的续行）。
   */
  function tryHeader(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;

    // 1) 带时间
    const t = RE_TIME.exec(trimmed);
    if (t) {
      const time = (t[1] ? t[1].trim() + ' ' : '') + t[2];
      let rest = trimmed.slice(t[0].length).trim();

      if (!rest) return { time: time, name: '', text: '' }; // 「时间」单独一行，等下一行当正文

      // 1a) 昵称 + 两空格以上 + 正文
      const two = /^(\S{1,24}?)\s{2,}([\s\S]+)$/.exec(rest);
      if (two && !isSentenceLike(two[1])) {
        return { time: time, name: two[1], text: two[2].trim() };
      }
      // 1b) 昵称：正文
      const colon = RE_NAME_COLON.exec(rest);
      if (colon && !isSentenceLike(colon[1])) {
        return { time: time, name: colon[1], text: colon[2].trim() };
      }
      // 1c) 只有昵称（短、不像句子），正文在下一行
      if (!isSentenceLike(rest) && !/\s/.test(rest)) {
        return { time: time, name: rest, text: '' };
      }
      // 1d) 时间后面直接就是正文，没昵称
      return { time: time, name: '', text: rest };
    }

    // 2) 没有时间，但「昵称：内容」
    const colonOnly = RE_NAME_COLON.exec(trimmed);
    if (colonOnly && !isSentenceLike(colonOnly[1])) {
      return { time: '', name: colonOnly[1], text: colonOnly[2].trim() };
    }

    // 3) 没有时间，「昵称  内容」（两空格）
    const twoOnly = /^(\S{1,24}?)\s{2,}([\s\S]+)$/.exec(trimmed);
    if (twoOnly && !isSentenceLike(twoOnly[1])) {
      return { time: '', name: twoOnly[1], text: twoOnly[2].trim() };
    }

    return null;
  }

  /* ---------------- 主解析 ---------------- */

  function normalize(raw) {
    return String(raw || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n');
  }

  /* ---------------- Markdown 聊天导出模式 ---------------- */

  // 判定：出现 ≥2 处「**昵称：**」说话人行就当 Markdown 导出
  function looksLikeMarkdownChat(lines) {
    let hits = 0;
    for (let i = 0; i < lines.length; i++) {
      if (RE_MD_HEADER_LINE.test(lines[i]) || RE_MD_HEADER_WITH_TEXT.test(lines[i])) hits++;
      if (hits >= 2) return true;
    }
    return false;
  }

  /**
   * 解析「**昵称：** + 正文段落 + --- 分隔线」的 Markdown 聊天导出。
   * - 标题行（# ）、引用说明（> ）、分隔线（---）不进正文；分隔线兼作段落结束
   * - 段内换行与空行原样保留（原文还原标准）
   * - 代码块（```）内的内容一律当正文，不被结构规则切割
   */
  function parseMarkdownChat(lines, source, fallbackName) {
    const messages = [];
    const report = {
      totalLines: lines.length,
      messageCount: 0,
      continuationLines: 0,
      unknownSender: 0,
      unknownTime: 0,
      headerOnlyDropped: 0,
      blankLines: 0,
      mode: 'markdown',
      speakers: {}
    };
    let cur = null; // { sender, lines: [] }
    let fence = false;
    let seenSpeaker = false; // 是否已进入正文（首条说话人行之后，# / > 是内容不再是文档头）

    function flush() {
      if (!cur) return;
      let text = cur.lines.join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
      if (text) {
        messages.push({
          id: '',
          source: source,
          sender: cur.sender,
          senderKnown: true,
          timestamp: '',
          sourceOrder: messages.length,
          text: text,
          elements: [],
          replyTo: null,
          isSample: false
        });
        report.speakers[cur.sender] = (report.speakers[cur.sender] || 0) + 1;
      } else {
        report.headerOnlyDropped++;
      }
      cur = null;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // 代码块开关：块内一律正文，不做任何结构判断
      if (RE_MD_FENCE.test(line.trim())) {
        fence = !fence;
        if (cur) { cur.lines.push(line.trimEnd()); report.continuationLines++; }
        continue;
      }
      // 块内遇到分隔线：导出的段落分隔线不可能出现在代码块里，视为未闭合围栏的复位信号（崔巉 S3）
      if (fence && RE_MD_RULE.test(line.trim())) {
        fence = false;
        flush();
        continue;
      }
      if (fence) {
        if (!cur) { cur = { sender: fallbackName, lines: [] }; report.unknownSender++; }
        cur.lines.push(line.trimEnd());
        report.continuationLines++;
        continue;
      }

      const m1 = RE_MD_HEADER_LINE.exec(line);
      const m2 = m1 ? null : RE_MD_HEADER_WITH_TEXT.exec(line);
      if (m1 || m2) {
        flush();
        cur = { sender: (m1 ? m1[1] : m2[1]).trim(), lines: m2 ? [m2[2].trim()] : [] };
        seenSpeaker = true;
        if (m2) report.continuationLines++;
        continue;
      }

      // 文档头部的标题、引用块不进正文；正文里用 markdown 发的 # / > 是内容，保留（崔巉 S2）
      if (!seenSpeaker && (RE_MD_HEADING.test(line) || RE_MD_QUOTE.test(line))) continue;

      // 分隔线 = 段落结束
      if (RE_MD_RULE.test(line.trim())) { flush(); continue; }

      if (!line.trim()) {
        report.blankLines++;
        if (cur && cur.lines.length) cur.lines.push('');
        continue;
      }

      if (!cur) {
        // 说话人行之前出现的正文行：防御性兜底，不丢内容
        cur = { sender: fallbackName, lines: [] };
        report.unknownSender++;
      }
      cur.lines.push(line.trimEnd());
      report.continuationLines++;
    }
    flush();

    messages.forEach(function (m, idx) {
      m.sourceOrder = idx;
      m.id = source + ':' + idx + ':' + fnv1a(m.sender + '|' + m.timestamp + '|' + m.text);
    });
    report.messageCount = messages.length;
    return { messages: messages, report: report };
  }

  /**
   * parseChatText(raw, options)
   * options.senderFallback  未知发送者显示的名字，默认「未知成员」
   * options.source          来源标记，默认 'text'
   * 返回 { messages, report }
   */
  function parseChatText(raw, options) {
    const opt = options || {};
    const fallbackName = opt.senderFallback || '未知成员';
    const source = opt.source || 'text';

    const lines = normalize(raw).split('\n');

    // Markdown 聊天导出（**昵称：** 形态）优先走专用解析
    if (looksLikeMarkdownChat(lines)) {
      const md = parseMarkdownChat(lines, source, fallbackName);
      md.report.unknownTime = md.report.messageCount;
      return md;
    }

    // 整份文本一个消息头都没认出来时，退化成「每行一条」：
    // 否则粘贴一段无格式聊天会被并成罕见的一条，很难看。
    const hasAnyHeader = lines.some(function (l) { return l.trim() && tryHeader(l); });
    if (!hasAnyHeader) {
      const plain = lines
        .map(function (l) { return l.trim(); })
        .filter(Boolean)
        .map(function (line, idx) {
          return {
            id: '',
            source: source,
            sender: fallbackName,
            senderKnown: false,
            timestamp: '',
            sourceOrder: idx,
            text: line,
            elements: [],
            replyTo: null,
            isSample: false
          };
        });
      plain.forEach(function (m, idx) {
        m.id = source + ':' + idx + ':' + fnv1a(m.text);
      });
      return {
        messages: plain,
        report: {
          totalLines: lines.length,
          messageCount: plain.length,
          continuationLines: 0,
          unknownSender: plain.length,
          unknownTime: plain.length,
          headerOnlyDropped: 0,
          blankLines: lines.filter(function (l) { return !l.trim(); }).length,
          mode: 'line-per-message'
        }
      };
    }

    const messages = [];
    const report = {
      totalLines: lines.length,
      messageCount: 0,
      continuationLines: 0,
      unknownSender: 0,
      unknownTime: 0,
      headerOnlyDropped: 0,
      blankLines: 0,
      mode: 'structured'
    };

    let pending = null; // 只拿到「时间 + 昵称」还没拿到正文的消息

    function commitPending() {
      if (!pending) return;
      if (pending.text) {
        messages.push(pending);
      } else {
        report.headerOnlyDropped++;
      }
      pending = null;
    }

    function pushMessage(h) {
      commitPending();
      const msg = {
        id: '',
        source: source,
        sender: h.name || fallbackName,
        senderKnown: !!h.name,
        timestamp: h.time || '',
        sourceOrder: messages.length,
        text: h.text || '',
        elements: [],
        replyTo: null,
        isSample: false
      };
      if (!h.name) report.unknownSender++;
      if (!h.time) report.unknownTime++;

      if (h.text) {
        messages.push(msg);
      } else {
        // 标题行先挂起，等下面几行当正文
        pending = msg;
      }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        report.blankLines++;
        // 空行如果在挂起消息的正文中间，保留成换行；否则忽略
        if (pending && pending.text) pending.text += '\n';
        continue;
      }

      const head = tryHeader(line);
      if (head) {
        pushMessage(head);
        continue;
      }

      // 续行
      if (pending) {
        pending.text = pending.text ? pending.text + '\n' + line.trimEnd() : line.trimEnd();
        report.continuationLines++;
      } else if (messages.length) {
        const last = messages[messages.length - 1];
        last.text = last.text ? last.text + '\n' + line.trimEnd() : line.trimEnd();
        report.continuationLines++;
      } else {
        // 开头就是无格式正文：先当成一条「未知成员」的消息
        messages.push({
          id: '',
          source: source,
          sender: fallbackName,
          senderKnown: false,
          timestamp: '',
          sourceOrder: 0,
          text: line.trimEnd(),
          elements: [],
          replyTo: null,
          isSample: false
        });
        report.unknownSender++;
        report.unknownTime++;
      }
    }
    commitPending();

    // 分配稳定 ID：来源 + 序位 + 文本指纹。纯文本按「文件指纹 + 行序」去重。
    messages.forEach((m, idx) => {
      m.sourceOrder = idx;
      m.id = source + ':' + idx + ':' + fnv1a(m.sender + '|' + m.timestamp + '|' + m.text);
    });

    report.messageCount = messages.length;
    return { messages: messages, report: report };
  }

  /* ---------------- 小工具 ---------------- */

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24)) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  /** 同一份文件重复导入时用于判断：整份文本的指纹 */
  function fingerprint(raw) {
    return fnv1a(normalize(raw).replace(/\s+$/, ''));
  }

  return {
    parseChatText: parseChatText,
    fingerprint: fingerprint,
    fnv1a: fnv1a,
    _tryHeader: tryHeader
  };
});
