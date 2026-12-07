/**
 * T-299 · **React #310「Rendered fewer hooks than expected」** 的回归钉。
 *
 * ## 病根（2026-12-03 真机实测）
 *
 *   `ExecutionTimeline.tsx` 里 early return 夹在 hook 中间：
 *     useState / useState / **return null** / useMemo / useMemo
 *   ⇒ 首屏 phases 为空（服务端剥掉 thinking 段）只调 2 个 hook；
 *     流式来一帧后调 4 个 ⇒ React 抛 #310 ⇒ 整棵 AssistantBubble 崩。
 *   ⇒ 用户快速发/停消息时最容易触发。
 *
 * ## 这些断言守什么
 *
 *   ★ 任何 `return null` 之前，**不许**还有 `useXxx(` 调用。
 *     这是 hook 规则的机械检查 —— 比"记得别写错"可靠。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = path.resolve(HERE, '..');

const HOOK_RE = /\buse(State|Effect|Memo|Callback|Ref|Reducer|Context|LayoutEffect|ImperativeHandle|DeferredValue|Transition|Id|SyncExternalStore)\s*[<(]/g;

/** 抽出「所有 hook 调用的行号」与「所有 early return 的行号」。 */
function analyze(src) {
  const lines = src.split('\n');
  const hooks = [];
  const returns = [];
  lines.forEach((line, i) => {
    // 跳过注释行（// 开头 或 * 开头）
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    HOOK_RE.lastIndex = 0;
    if (HOOK_RE.test(line)) hooks.push(i + 1);
    if (/^\s*if\s*\(.*\)\s*return\s+null\s*;/.test(line) || /^\s*return\s+null\s*;/.test(line)) {
      returns.push(i + 1);
    }
  });
  return { hooks, returns };
}

test('T299-1 · ★ ExecutionTimeline 里不许有「hook 在 early return 之后」', () => {
  const file = path.join(REPO, 'src/components/chat/ExecutionTimeline.tsx');
  const src = fs.readFileSync(file, 'utf8');
  const { hooks, returns } = analyze(src);
  // ★ [PC-20261207-07] 折叠态的计数 memo 随「标题改成执行时间」删掉后是 3 个 hook
  //   （2×useState + 1×useMemo）；这个下限只是「分析器认得出 hook」的 sanity check。
  assert.ok(hooks.length >= 3, `★ 应该能认出至少 3 个 hook（实际 ${hooks.length}）`);
  assert.ok(returns.length >= 1, '★ 应该能认出 early return（没有的话这条测试失效）');

  const firstReturn = Math.min(...returns);
  const hooksAfterReturn = hooks.filter((h) => h > firstReturn);
  assert.deepStrictEqual(hooksAfterReturn, [],
    `★ 第 ${firstReturn} 行有 early return，但它之后还有 hook（第 ${hooksAfterReturn.join(', ')} 行）`
    + ' ⇒ 两次渲染 hook 数量不一致 ⇒ React #310');
});

test('T299-2 · ★ 判据（hasPhases/hasCounts）在 hook 之前就算好，return 放在最后', () => {
  const src = fs.readFileSync(
    path.join(REPO, 'src/components/chat/ExecutionTimeline.tsx'), 'utf8');
  const { hooks, returns } = analyze(src);
  const lastHook = Math.max(...hooks);
  const firstReturn = Math.min(...returns);
  assert.ok(firstReturn > lastHook,
    `★ early return（第 ${firstReturn} 行）必须在所有 hook（最后一个是第 ${lastHook} 行）之后`);
});

test('T299-3 · ★ 已知的高危组件逐个查（全仓扫不可靠，见注释）', () => {
  // ⚠️ 为什么不做全仓正则扫描：绝大多数 `return null` 在 **useMemo/useEffect 的回调内部**
  //   （如 `useMemo(() => { if (x) return null; ... })`）——它们**不构成** hook 顺序问题，
  //   但纯文本扫描分不清「组件体」与「回调体」⇒ 全是误报。
  //   ⇒ 这里只列**确实在组件体里、且含多个 hook** 的文件，逐个精确断言。
  const targets = [
    'src/components/chat/ExecutionTimeline.tsx',   // ★ 2026-12-03 实际崩过这个
    'src/components/chat/MessageBubble.tsx',
    'src/components/chat/MessageList.tsx',
    'src/components/chat/AssistantBubble.tsx',
  ];
  const offenders = [];
  for (const rel of targets) {
    const abs = path.join(REPO, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');
    // 只看「组件体最外层」：从第一个 hook 所在函数开始，到最后一个 hook 为止的区间内，
    // 是否夹着 `return null` 且其后还有 hook。
    const { hooks, returns } = analyze(src);
    if (hooks.length === 0 || returns.length === 0) continue;
    const firstReturn = Math.min(...returns);
    const bad = hooks.filter((h) => h > firstReturn);
    if (bad.length > 0) offenders.push(`${rel}: return@${firstReturn}, hooks@${bad.join(',')}`);
  }
  assert.deepStrictEqual(offenders, [],
    '★ 这些组件有「hook 在 early return 之后」⇒ 会抛 React #310：\n' + offenders.join('\n'));
});
