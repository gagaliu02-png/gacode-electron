// [T-338 Step1.5] **窗口失焦时 agent 开浏览器 ⇒ 切回来补开侧边栏面板**的 pending reveal
// 账本回归（离线，不渲染 React、不起 Electron）。
//
// 病根：`AppShell` 的 `onAgentTabOpened` 在 `isWindowFocused()` 为 false 时**直接 return**
//   ⇒ 事件被丢弃 ⇒ 用户切回窗口时面板不弹，得手动点。
// 修法（照 MiniMax 的 `pendingRevealTabId`）：失焦时按 scope 记一笔，窗口回焦点时消费。
//
// 断言：
//   R1  setPendingReveal('session:a') ⇒ hasPendingRevealFor('session:a') 为 true
//   R2  consumePendingReveal('session:b') ⇒ 返回 null 且**不清掉** a 的 pending
//   R3  consumePendingReveal('session:a') ⇒ 返回 'session:a'，之后 peek 为 null
//   R4  只记**最新**一个：set a 后 set b ⇒ peek 是 b（不堆积）
//   R5  __resetBrowserTabsForTest() 清掉 pending
//   R6  ★ 静态断言：AppShell 的 `onWindowFocusChanged` effect 里**不直接引用 `location`**
//       （防闭包快照复发 —— 这个坑已经踩过两次）
//   R7  ★ clearScope(scope) 把该 scope 的 pending 一并作废（切 session 后不弹过期面板）
//   R8  省略 scope 的旧口径 ⇒ 落到默认 scope `drawer`
//
// 运行: node --test test/t338-pending-reveal.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

// ⚠️ 与 `test/t339-browser-scope-store.test.mjs` 同款做法：`browser-tabs.ts` 只有
//   一句 `import type`（会被类型剥离），没有无扩展名的**值**导入 ⇒ 直接静态 import 即可。
import {
  DEFAULT_BROWSER_SCOPE,
  __resetBrowserTabsForTest,
  clearScope,
  consumePendingReveal,
  hasPendingRevealFor,
  normalizeBrowserScope,
  peekPendingReveal,
  sessionBrowserScope,
  setPendingReveal,
} from "../src/lib/browser-tabs.ts";

const SCOPE_A = sessionBrowserScope("a");
const SCOPE_B = sessionBrowserScope("b");

test("R1 setPendingReveal('session:a') ⇒ hasPendingRevealFor('session:a') 为 true", () => {
  __resetBrowserTabsForTest();
  assert.equal(hasPendingRevealFor(SCOPE_A), false, "一开始没有 pending");
  assert.equal(peekPendingReveal(), null);

  setPendingReveal(SCOPE_A);
  assert.equal(hasPendingRevealFor(SCOPE_A), true, "记上了");
  assert.equal(peekPendingReveal(), SCOPE_A);
  // 别的 scope 读不到（隔离）
  assert.equal(hasPendingRevealFor(SCOPE_B), false, "别的 session 不该看到");
  // hasPendingRevealFor **不消费** ⇒ 再问还是 true（调用方打开面板后才 consume）
  assert.equal(hasPendingRevealFor(SCOPE_A), true, "查询不消费");
});

test("R2 consumePendingReveal('session:b') ⇒ null 且不清掉 a 的 pending", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(SCOPE_A);

  assert.equal(consumePendingReveal(SCOPE_B), null, "不是 b 的 ⇒ 消费不到");
  assert.equal(peekPendingReveal(), SCOPE_A, "★ a 的记录必须原样保留");
  assert.equal(hasPendingRevealFor(SCOPE_A), true);
});

test("R3 consumePendingReveal('session:a') ⇒ 'session:a'，之后 peek 为 null", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(SCOPE_A);

  assert.equal(consumePendingReveal(SCOPE_A), SCOPE_A);
  assert.equal(peekPendingReveal(), null, "消费即清空");
  assert.equal(hasPendingRevealFor(SCOPE_A), false);
  assert.equal(consumePendingReveal(SCOPE_A), null, "重复消费 ⇒ null（幂等）");
});

test("R4 只记最新一个：set a 后 set b ⇒ peek 是 b", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(SCOPE_A);
  setPendingReveal(SCOPE_B);

  assert.equal(peekPendingReveal(), SCOPE_B, "不堆积，最后一次覆盖");
  assert.equal(hasPendingRevealFor(SCOPE_A), false, "a 的记录被顶掉了");
  assert.equal(consumePendingReveal(SCOPE_A), null);
  // 同一个 scope 反复 set 也只有一个
  setPendingReveal(SCOPE_A);
  setPendingReveal(SCOPE_A);
  assert.equal(peekPendingReveal(), SCOPE_A);
  assert.equal(consumePendingReveal(SCOPE_A), SCOPE_A);
  assert.equal(peekPendingReveal(), null);
});

test("R5 __resetBrowserTabsForTest() 清掉 pending", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(SCOPE_A);
  assert.equal(peekPendingReveal(), SCOPE_A);

  __resetBrowserTabsForTest();
  assert.equal(peekPendingReveal(), null, "★ 测试重置必须也清 pending（否则跨测试串台）");
  assert.equal(hasPendingRevealFor(SCOPE_A), false);
});

test("R6 ★ 静态断言：onWindowFocusChanged 的 effect 里不直接引用 location", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const shellPath = path.join(here, "..", "src", "components", "layout", "AppShell.tsx");
  const src = await readFile(shellPath, "utf8");

  // 切出「订阅 onWindowFocusChanged」的那个 useEffect 的代码块（按花括号配平）
  const anchor = src.indexOf("api.onWindowFocusChanged(");
  assert.ok(anchor > 0, "AppShell 里必须存在 onWindowFocusChanged 订阅");

  const effectStart = src.lastIndexOf("useEffect(", anchor);
  assert.ok(effectStart > 0, "订阅必须写在 useEffect 里");

  let depth = 0;
  let end = -1;
  for (let i = src.indexOf("{", effectStart); i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > anchor, "没能切出 effect 代码块（花括号不配平？）");
  const block = src.slice(effectStart, end + 1);

  // 去掉注释行 ⇒ 注释里提 `location` 是允许的（说明「不要用」），只抓真代码
  const codeLines = block
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    });
  const code = codeLines.join("\n");

  assert.ok(
    !/\blocation\b/.test(code),
    `★ 闭包快照复发：effect 里不许直接读 location（必须走 pathnameRef.current）。\n代码块：\n${code}`,
  );
  assert.ok(
    code.includes("pathnameRef.current"),
    "effect 必须通过 pathnameRef.current 读最新 pathname",
  );
});

test("R7 ★ clearScope(scope) 把该 scope 的 pending 一并作废", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(SCOPE_A);

  // 清**别的** scope ⇒ a 的 pending 保留
  clearScope(SCOPE_B);
  assert.equal(peekPendingReveal(), SCOPE_A);

  // 清 a 自己 ⇒ pending 作废（否则切回 a 会弹一次过期面板）
  clearScope(SCOPE_A);
  assert.equal(peekPendingReveal(), null, "scope 销毁 ⇒ pending 作废");
  assert.equal(hasPendingRevealFor(SCOPE_A), false);
});

test("R8 省略 scope 的旧口径 ⇒ 落到默认 scope drawer", () => {
  __resetBrowserTabsForTest();
  setPendingReveal(DEFAULT_BROWSER_SCOPE);
  assert.equal(peekPendingReveal(), DEFAULT_BROWSER_SCOPE);
  assert.equal(hasPendingRevealFor(DEFAULT_BROWSER_SCOPE), true);
  // consumePendingReveal() 不传 ⇒ drawer
  assert.equal(consumePendingReveal(), DEFAULT_BROWSER_SCOPE);
  assert.equal(peekPendingReveal(), null);

  // 空串 / 纯空白 scope 归一化到 drawer（挡调用方传错）
  setPendingReveal("");
  assert.equal(peekPendingReveal(), DEFAULT_BROWSER_SCOPE);
  assert.equal(peekPendingReveal(), normalizeBrowserScope("   "));
  __resetBrowserTabsForTest();
});
