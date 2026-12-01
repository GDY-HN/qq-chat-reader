/*
 * 群聊阅读器 · 搜索核心
 * 纯函数：消息数组 + 过滤条件 → 命中结果（含片段与命中位置）。
 * 浏览器挂 window.SearchCore，Node 里 module.exports——server 与前端共用一份逻辑。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SearchCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  /** 消息归属日：优先毫秒时间戳，退回 timestamp 字符串前缀；都没有返回 '' */
  function dayKeyOfMsg(msg) {
    if (msg.ts) {
      var d = new Date(msg.ts);
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    }
    var m = /^(\d{4}-\d{1,2}-\d{1,2})/.exec(msg.timestamp || '');
    return m ? m[1] : '';
  }

  /** 消息类型：system/recall 按种类，其余按元素，纯链接归 link */
  function msgType(msg) {
    if (msg.kind === 'system' || msg.kind === 'recall') return msg.kind;
    var elems = msg.elements || [];
    for (var i = 0; i < elems.length; i++) {
      var t = elems[i] && elems[i].type;
      if (t === 'image' || t === 'video' || t === 'file' || t === 'voice' || t === 'forward' || t === 'card' || t === 'face') return t;
    }
    if (/https?:\/\//i.test(msg.text || '')) return 'link';
    return 'text';
  }

  /** 类型是否命中筛选。'all' = 除系统/撤回外的普通消息 */
  function typeMatch(msg, want, actual) {
    if (!want || want === 'all') return msg.kind !== 'system' && msg.kind !== 'recall';
    return actual === want;
  }

  function dayInRange(key, from, to) {
    if (!from && !to) return true;
    if (!key) return false; // 有日期筛选时，未知时间的消息不参与（可单独搜到）
    if (from && key < from) return false;
    if (to && key > to) return false;
    return true;
  }

  /** 命中片段：命中词前后各留 context 字符，返回 { text, hitStart, hitLen } */
  function snippetOf(text, qLower, context) {
    text = String(text || '').replace(/\s+/g, ' ').trim();
    var ctx = context || 36;
    if (!qLower) return { text: text.slice(0, ctx * 2), hitStart: -1, hitLen: 0 };
    var pos = text.toLowerCase().indexOf(qLower);
    if (pos < 0) return { text: text.slice(0, ctx * 2), hitStart: -1, hitLen: 0 };
    var start = Math.max(0, pos - ctx);
    var end = Math.min(text.length, pos + qLower.length + ctx);
    return {
      text: (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : ''),
      hitStart: pos - start + (start > 0 ? 1 : 0),
      hitLen: qLower.length
    };
  }

  /**
   * searchMessages(messages, filter)
   * filter: { q, sender, type, dateFrom, dateTo }
   * 返回 { total, sendersHit, hits: [{ id, index, sender, ts, timestamp, kind, type, text, snippet }] }
   * hits 为完整命中数组（调用方自行分页）；条数很大时注意先估 total 再截断。
   */
  function searchMessages(messages, filter) {
    var f = filter || {};
    var q = String(f.q || '').trim();
    var qLower = q.toLowerCase();
    var wantSender = String(f.sender || '').trim();
    var wantType = String(f.type || 'all').trim();
    var hits = [];
    var sendersHit = Object.create(null);

    for (var i = 0; i < messages.length; i++) {
      var msg = messages[i];
      var actual = msgType(msg);

      if (wantSender && msg.sender !== wantSender) continue;
      if (!typeMatch(msg, wantType, actual)) continue;
      if (!dayInRange(dayKeyOfMsg(msg), f.dateFrom, f.dateTo)) continue;
      // 命中判断用折叠空白后的文本，与 snippetOf 的片段计算同一份文本（崔巉 S11：查询含连续空格时原先搜得到却看不到 mark）
      if (qLower && String(msg.text || '').replace(/\s+/g, ' ').toLowerCase().indexOf(qLower) < 0) continue;

      sendersHit[msg.sender] = (sendersHit[msg.sender] || 0) + 1;
      hits.push({
        id: msg.id,
        index: i,
        sender: msg.sender,
        ts: msg.ts || 0,
        timestamp: msg.timestamp || '',
        kind: msg.kind || 'message',
        type: actual,
        text: msg.text || '',
        snippet: snippetOf(msg.text, qLower)
      });
    }
    return { total: hits.length, sendersHit: sendersHit, hits: hits };
  }

  /** 全量发送人统计（给筛选下拉用），线性一趟 */
  function senderCounts(messages) {
    var map = Object.create(null);
    var order = [];
    for (var i = 0; i < messages.length; i++) {
      var s = messages[i].sender || '';
      if (!s) continue;
      if (!map[s]) { map[s] = 0; order.push(s); }
      map[s]++;
    }
    return order.sort(function (a, b) { return map[b] - map[a]; })
      .map(function (s) { return { sender: s, count: map[s] }; });
  }

  /** 批量算 dayKey（服务端 locate-day 用）：一次遍历，避免每条消息重复建 Date */
  function dayKeysOf(messages) {
    var out = new Array(messages.length);
    for (var i = 0; i < messages.length; i++) out[i] = dayKeyOfMsg(messages[i]);
    return out;
  }

  return {
    msgType: msgType,
    dayKeyOfMsg: dayKeyOfMsg,
    dayKeysOf: dayKeysOf,
    snippetOf: snippetOf,
    searchMessages: searchMessages,
    senderCounts: senderCounts
  };
});
