/* A01 抽检：从 data/session.json 抽 20 条，覆盖多行文本、同秒消息、图片、引用、撤回、附件 */
'use strict';
const fs = require('fs');
const path = require('path');

const SESSION = path.join(__dirname, '..', 'data', 'session.json');
const data = JSON.parse(fs.readFileSync(SESSION, 'utf8'));
const msgs = data.conversation.messages;

const picked = [];
const used = new Set();
function pick(pred, label) {
  for (let i = 0; i < msgs.length; i++) {
    if (used.has(i)) continue;
    if (pred(msgs[i], i)) { used.add(i); picked.push({ label, idx: i, m: msgs[i] }); return; }
  }
}

pick((m) => m.kind === 'message' && (m.text || '').split('\n').length >= 3, '多行文本');
{
  // 同秒槽：抽出成对的两条，核对顺序（崔巉 S15）
  for (let i = 0; i < msgs.length && !picked.some((p) => p.label === '同秒消息（配对）'); i++) {
    const m = msgs[i];
    if (!m.ts) continue;
    for (let j = i + 1; j < msgs.length; j++) {
      if (msgs[j].ts === m.ts) {
        used.add(i); used.add(j);
        picked.push({ label: '同秒消息（配对）', idx: i, m });
        picked.push({ label: '同秒消息（配对）', idx: j, m: msgs[j] });
        break;
      }
    }
  }
}
pick((m) => (m.elements || []).some((e) => e.type === 'image' && e.src), '图片（有原件）');
pick((m) => (m.elements || []).some((e) => e.type === 'image' && !e.src), '图片（占位）');
pick((m) => !!m.replyTo, '引用回复');
pick((m) => m.kind === 'recall', '撤回');
pick((m) => (m.elements || []).some((e) => e.type === 'file'), '文件');
pick((m) => (m.elements || []).some((e) => e.type === 'video'), '视频');
pick((m) => (m.elements || []).some((e) => e.type === 'forward'), '转发');
pick((m) => m.kind === 'system', '系统提示');
pick((m) => (m.elements || []).some((e) => e.type === 'card'), '卡片');
pick((m) => (m.elements || []).some((e) => e.type === 'face'), '表情');
pick((m) => (m.text || '').includes('http'), '链接');
pick((m) => m.isSelf, '自己的发言');
pick((m) => m.kind === 'message' && (m.text || '').length > 120, '长文本');
const step = Math.floor(msgs.length / 12);
while (picked.length < 20) {
  const from = Math.max(0, (picked.length - 13) * step);
  let done = false;
  for (let j = from; j < msgs.length; j++) {
    if (used.has(j)) continue;
    if (msgs[j].kind === 'message' && msgs[j].text) { used.add(j); picked.push({ label: '普通文本', idx: j, m: msgs[j] }); done = true; break; }
  }
  if (!done) break;
}

// 漏槽告警：专项槽位没抽到就明说，退出码非 0（崔巉 S15：原先静默漏类）
const wantSlots = ['多行文本', '同秒消息（配对）', '图片（有原件）', '图片（占位）', '引用回复', '文件', '视频', '转发', '系统提示', '卡片', '链接', '自己的发言', '长文本'];
const missed = wantSlots.filter((s) => !picked.some((p) => p.label === s));
if (missed.length) {
  console.error('以下类型槽未抽到样本：' + missed.join('、'));
  console.error('清单覆盖不完整，统计口径不能写“全部一致即通过”。');
  process.exitCode = 1;
}

let md = '# A01 抽检清单 · 源消息核对表\n\n';
md += '- 抽样时间：' + new Date().toISOString() + '\n';
md += '- 样本：' + data.conversation.title + '，共 ' + msgs.length + ' 条（data/session.json 当前批次）\n';
md += '- 用法：每条在 QQ 里找到原消息，逐项核对后打勾；不符的在「差异」列写明。\n\n';
md += '| # | 类型 | 消息标识 | 时间 | 发送人 | 正文/要素（截断） | 作者 | 时间 | 顺序 | 附件 | 差异 |\n';
md += '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
picked.forEach((p, n) => {
  const m = p.m;
  const t = m.ts ? new Date(m.ts).toLocaleString('zh-CN', { hour12: false }) : (m.timestamp || '时间未知');
  const text = String(m.text || '').replace(/\|/g, '\\|').replace(/\n/g, '⏎').slice(0, 60);
  const elems = (m.elements || []).map((e) => e.type).join('+') || '-';
  md += `| ${n + 1} | ${p.label} | \`${m.id}\` | ${t} | ${m.sender} | ${text}${elems !== '-' ? ' 〔' + elems + '〕' : ''} | ☐ | ☐ | ☐ | ☐ |  |\n`;
});
md += '\n## 统计口径\n\n- 全部 20 条一致 → A01 通过；任何一条作者/时间/正文不符 → 记录差异并修复后复测。\n- 占位图片核对「明确占位」而非「显示原件」；有原件的核对能否打开。\n\n## 各槽核对口径\n\n';
md += '| 类型 | 期望核对方式 |\n| --- | --- |\n';
md += '| 多行文本 | 换行位置逐行一致 |\n';
md += '| 同秒消息（配对） | 两条都在，先后顺序与 QQ 一致 |\n';
md += '| 图片（有原件） | 打开原件，内容与 QQ 一致 |\n';
md += '| 图片（占位） | 明确占位提示，不冒充原件 |\n';
md += '| 引用回复 | 被引用内容能溯源到原文 |\n';
md += '| 文件 | 文件名/大小一致；下载入口可点（下载能力另行验收） |\n';
md += '| 视频 | 有视频占位卡，标注时长/大小（内联播放另行验收） |\n';
md += '| 转发 | 转发摘要条数与 QQ 一致 |\n';
md += '| 系统提示 | 文案与时间一致 |\n';
md += '| 卡片 | 卡片标题/来源与 QQ 一致 |\n';
md += '| 链接 | URL 原样保留可点击 |\n';
md += '| 自己的发言 | 靠右侧显示 |\n';
md += '| 长文本 | 首尾内容一致，无截断 |\n';
md += '| 普通文本 | 作者、时间、正文完全一致 |\n';
fs.writeFileSync(path.join(__dirname, '..', 'docs', 'A01-抽检清单.md'), md);
console.log('抽出 ' + picked.length + ' 条：');
picked.forEach((p, n) => console.log('  ' + (n + 1) + '. [' + p.label + '] idx=' + p.idx + ' ' + String(p.m.text || '').slice(0, 30)));
