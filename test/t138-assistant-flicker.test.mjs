/**
 * T-138 · PC 助手气泡「流走完后内容消失一下」的回归钉（源码不变量）。
 *
 * 这个 bug 的修法是纯 UI 状态机（终态冻结行 + 递增刷新），
 * 没法像后端那样跑协议模拟 ⇒ 用源码断言钉死「关键代码还在」：
 *   ① 终态分支必须先冻结内容再 `clearLocalRow()`
 *   ② 冻结行参与 messages 组装，且与服务端同 turnKey 行**取较长正文**（安卓同款）
 *   ③ 刷新是**递增重试**（1s/3s/6s/10s），不是「固定 2000ms 一次」
 *   ④ 正文到齐才撤冻结行（且有最终兜底，不许永久粘着）
 *   ⑤ 换会话 / 卸载时清理冻结行与定时器
 *
 * 运行：node --test test/t138-assistant-flicker.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments } from '../scripts/lib/strip-comments.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = join(HERE, '..');
const src = stripComments(readFileSync(join(REPO, 'src/routes/ChatDetail.tsx'), 'utf8'), 'tsx');

test('T138-UI-1 · 终态分支先冻结本地内容、再 clearLocalRow', () => {
  const freeze = src.indexOf('setFrozenAssistantRow({');
  const clear = src.indexOf('clearLocalRow();', src.indexOf('finishTurnTiming();'));
  assert.ok(freeze > 0, '★ 终态帧必须把本地流式内容冻进 frozenAssistantRow');
  assert.ok(clear > 0, '★ 仍然要 clearLocalRow（清流式行）');
  assert.ok(freeze < clear, '★ 冻结必须在 clearLocalRow 之前（之后 state 就空了）');
});

test('T138-UI-2 · 冻结行参与 messages 组装（不是清完就没了）', () => {
  assert.ok(src.includes(': frozenAssistantRow;'), '★ 流式行已清时，用冻结行继续渲染');
  assert.ok(src.includes('frozenAssistantRow,'), '★ frozenAssistantRow 必须在 useMemo 的 deps 里');
});

test('T138-UI-3 · 与服务端同 turnKey 行「取较长正文」（安卓同款）', () => {
  // 原逻辑就是取较长者（sameTurn.content.length > streamingMsg.content.length）
  // ⇒ 冻结行只是替代了 streamingMsg，判据本身不许退化成「服务端覆盖本地」。
  assert.ok(
    /sameTurn\.content\.length > streamingMsg\.content\.length/.test(src),
    '★ 同 turnKey 时服务端行与本地行必须取较长正文（不能用空的服务端行盖掉本地的）',
  );
});

test('T138-UI-4 · 递增定时器 3s/6s/12s，改为只撤冻结行的本地状态推进（T-416 不刷 history）', () => {
  // ★ [T-175] 原 [1000,3000,6000,10000] → [3000,6000,12000]：
  //   服务端正文**实测 2279ms** 才到 ⇒ 1s 那一次**必然踩空**（白拉一次全量 history
  //   ⇒ 长会话 = 全量重渲染一遍 ⇒ 卡顿/黑屏主因之一）。
  //   ⇒ 第一枪挪到 3s（覆盖 2279ms），次数 4 → 3（6s/12s 兜底网络抖 / 老服务端）。
  // ★ [T-416-pc] 保护意图不变：**递增定时器**（不是固定单次），但不刷 history ——
  //   冻结行已在本地转正为历史，定时器只撤「临时冻结」标记。
  assert.ok(/const delays = \[3000, 6000, 12000\]/.test(src),
    '★ 必须是递增定时器，且第一枪不早于 2279ms（服务端正文实测 2279ms 才到，1s/2s 单次必然踩空）');
  assert.ok(src.includes('setFrozenAssistantRow((cur) => (cur?.turnKey === frozenTk ? null : cur))'),
    '★ 重试必须撤冻结行（本地状态推进，不再刷 history）');
});

test('T138-UI-5 · 正文到齐才撤冻结行 + 最终兜底', () => {
  // ★ [PC-20261207-10] **判据改了**：原断言钉的是 `content.trim().length > 0`（"非空即算到齐"），
  //   而那正是真机 2026-12-07（session 1243）看到的「中间态」根因 ——
  //   服务端落库是节流的（每 2s **或** 每 20 帧），带思考的轮次帧多 ⇒ 走 20 帧那档
  //   ⇒ 终态后仍在反复 UPDATE ⇒ 3/6/12s 拉到的可能是**半截正文**
  //   ⇒ 按「非空」撤冻结行 ⇒ 从「完整冻结行」切到「半截服务端行」⇒ 用户看到中间态。
  //
  //   本文件 1216-1228 行的设计意图本来就写着「正文长度 ≥ 冻结行才撤」，是实现走偏了。
  //   ⇒ 断言改成钉**新口径**：
  //     · 正文长度 ≥ 冻结行长度 ⇒ 撤（服务端追上了）；
  //     · 服务端给了 terminalReason ⇒ 撤（服务端明确说结束了）；
  //     · ⛔ 不许再出现「非空就撤」那种写法。
  assert.ok(
    /frozen\.content\.trim\(\)\.length >= frozenLen/.test(src),
    '★ 新口径（T-416）：冻结行本地转正后，用本地正文长度 ≥ 基准作为撤除判据（不需要拉服务端 history）',
  );
  assert.ok(
    /frozenLen/.test(src),
    '★ 必须记下冻结行的正文长度作为判据基准',
  );
  assert.ok(
    !/serverRow\.content\.trim\(\)\.length > 0\s*\)/.test(src),
    '★ 不许回退成「正文非空就算到齐」—— 那正是「复杂轮次出中间态」的根因',
  );
  assert.ok(src.includes('setFrozenAssistantRow((cur) => (cur?.turnKey === frozenTk ? null : cur))'),
    '★ 正文到齐（或最终兜底）时必须撤掉冻结行');
  // ★ [T-416-pc] 新兜底：冻结行本地转正后，最后一拍仍有本地正文 ⇒ 撤掉「临时冻结」标记
  //   （正文留在 history 缓存里，不会像旧口径那样凭空消失）。
  assert.ok(
    /delays\.map\(\(ms\) =>/.test(src),
    '★ 12s 兜底由递增定时器的最后一拍承担（不再依赖 serverRow 查询）',
  );
});

// ★ [PC-20261207-10] 冻结行必须带 role —— 否则 mergeKeyOf 恒 null，身份判据全废。
test('T138-UI-5b · 冻结行必须带 role:assistant（身份判据的前提）', () => {
  assert.ok(
    /role:\s*"assistant";/.test(src),
    '★ frozenAssistantRow 的 state 类型必须含 role:"assistant" —— ' +
      'mergeKeyOf 要求 role === "assistant" 才返回身份，缺了它 historyHasSameAssistant 恒 false',
  );
  assert.ok(
    /role:\s*"assistant",\s*\n\s*content: streamingContentRef\.current/.test(src),
    '★ 设置冻结行时必须把 role 一起写进去',
  );
});

test('T138-UI-6 · 换会话 / 卸载时清理冻结行与定时器', () => {
  assert.ok((src.match(/setFrozenAssistantRow\(null\)/g) || []).length >= 2,
    '★ reset effect 与 unmount cleanup 都要清冻结行');
  assert.ok((src.match(/terminalRefreshTimersRef\.current\.forEach/g) || []).length >= 2,
    '★ reset effect 与 unmount cleanup 都要清递增刷新定时器');
});
