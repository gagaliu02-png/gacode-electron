// [T-338 Step1.6] **agent tab 的地址栏** —— ① 显示 URL ② 用户改地址栏能真的跳转。
//
// 病根（2026-12-08）：
//   ① 地址栏 effect 只读 `active?.url`（用户自己的 `<webview>` tab），
//      而用户切到 agent 的 tab 时屏幕上显示的是 `activeExternal` ⇒ 地址栏空白；
//   ② `navigateCurrent()` 只处理 `active` ⇒ agent tab 走不到任何分支，
//      而且主进程**根本没有**导航 agent tab 的 IPC 通道 ⇒ 改地址栏没反应。
//
// 断言分两类：
//   · **行为断言**（L1–L3）—— `setExternalTabUrl` 是真逻辑，直接跑；
//   · **静态断言**（S1–S6）—— 组件 / 主进程 / preload 里的接线，正则切块后检查。
//
// ⚠️ 静态断言一律**正着断言**（"里面确实有 X"），不写成"里面没有坏东西"——
//    后者在正则漂到别处时会变成永远真（前一个 agent 踩过的坑）。
//
// 运行: node --test test/t338-agent-tab-address-bar.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  __resetBrowserTabsForTest,
  getBrowserTabsSnapshot,
  setExternalTabUrl,
  setExternalTabs,
} from "../src/lib/browser-tabs.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PANE_PATH = path.join(HERE, "..", "src", "components", "browser", "BrowserPane.tsx");
const MAIN_PATH = path.join(HERE, "..", "electron", "main.ts");
const PRELOAD_PATH = path.join(HERE, "..", "electron", "preload.ts");
const TYPES_PATH = path.join(HERE, "..", "shared", "types.ts");

/** 读源码（静态断言用）。 */
async function readSrc(p) {
  return readFile(p, "utf8");
}

/**
 * 从 `from` 位置的那个 `{` 开始按花括号配平，切出整个代码块。
 * ⚠️ 与 `test/t338-pending-reveal.test.mjs` 的 R6 同款做法（别各写一套）。
 */
function sliceBlock(src, from) {
  const start = src.indexOf("{", from);
  assert.ok(start > from, "没能找到代码块的起始 `{`（源码结构变了？）");
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(from, i + 1);
    }
  }
  assert.fail("代码块花括号不配平（源码结构变了？）");
}

/**
 * 切出「箭头函数体」这段代码（`=> {` 之后按花括号配平）。
 *
 * ⚠️ 为什么不用 `sliceBlock(src, from)` 直接切：`ipcMain.handle(cb, async (_e, args: { tabId: string; url: string }) => {...})`
 *    里**参数类型**也有 `{}`，从声明处切会在类型字面量那里提前闭合（实测踩过）。
 *    ⇒ 先定位 `=>`，再从它后面的 `{` 开始配平。
 */
function sliceAfterArrow(src, from) {
  const arrow = src.indexOf("=>", from);
  assert.ok(arrow > from, "没能找到箭头函数的 `=>`（源码结构变了？）");
  return sliceBlock(src, arrow);
}

/**
 * 从锚点起取一段**有限窗口**的源码（检查「签名有没有写对」够用）。
 *
 * ⚠️ 窗口必须有界：`preload.ts` / `types.ts` 里的签名后面没有可配平的体，
 *    取到文件尾会把后面无关代码也纳进来（断言就不再聚焦了）。
 */
function windowFrom(src, from, len = 400) {
  return src.slice(from, from + len);
}

/**
 * 切出「含指定锚点的那段代码」，**并去掉注释行**。
 *
 * ⚠️ 必须去注释：这些文件里注释大量出现 `activeExternal` / `navigateBrowserTab`
 *    这些词（解释病根），把注释算进去会让静态断言永远通过 —— 正是要避免的坑。
 */
function codeOnly(block) {
  return block
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    })
    .join("\n");
}

// ===========================================================================
// 行为断言：账本里的 url 跟着导航走（`setExternalTabUrl`）
// ===========================================================================

function seedScope() {
  __resetBrowserTabsForTest();
  setExternalTabs("session:a", [
    {
      tabId: "tab-1",
      url: "https://old.example.com/",
      title: "old",
      origin: "agent",
      active: true,
      sessionId: null,
      scope: "session:a",
    },
  ]);
}

test("L1 setExternalTabUrl 改 url，但是**不动** origin / active", () => {
  seedScope();
  const before = getBrowserTabsSnapshot("session:a").tabs[0];
  assert.equal(before.url, "https://old.example.com/");

  setExternalTabUrl("session:a", "tab-1", "https://new.example.com/path");

  const after = getBrowserTabsSnapshot("session:a").tabs[0];
  assert.equal(after.url, "https://new.example.com/path", "★ 地址必须跟着导航走");
  assert.equal(after.origin, "agent", "★ 导航不改变归属（origin 不变）");
  assert.equal(after.active, true, "★ 导航不改变选中态");
  assert.equal(after.id, "tab-1", "id 不变");
});

test("L2 setExternalTabUrl 只改指定 scope / 指定 tab（不串台）", () => {
  seedScope();
  setExternalTabs("drawer", [
    {
      tabId: "tab-1",
      url: "https://drawer.example.com/",
      title: "drawer",
      origin: "agent",
      active: false,
      sessionId: null,
      scope: "drawer",
    },
  ]);

  setExternalTabUrl("session:a", "tab-1", "https://new.example.com/");

  // 同 id 但属于别的 scope ⇒ 不能被改
  assert.equal(
    getBrowserTabsSnapshot("drawer").tabs[0].url,
    "https://drawer.example.com/",
    "别的 scope 的同 id tab 不该被动到",
  );
});

test("L3 setExternalTabUrl 对不存在的 tab 静默无操作（不抛、不新增）", () => {
  seedScope();
  const before = getBrowserTabsSnapshot("session:a");
  setExternalTabUrl("session:a", "tab-does-not-exist", "https://new.example.com/");
  const after = getBrowserTabsSnapshot("session:a");
  assert.equal(after.tabs.length, 1, "不该凭空多出 tab");
  assert.equal(after.tabs[0].url, "https://old.example.com/", "原 tab 不受影响");
  assert.equal(after, before, "没改就不该 commit（引用稳定 ⇒ 不白触发重渲染）");
});

// ===========================================================================
// 静态断言 1：地址栏回填要读 `activeExternal`
// ===========================================================================

test("S1 ★ BrowserPane 地址栏 effect 读 activeExternal（否则 agent tab 地址栏空白）", async () => {
  const src = await readSrc(PANE_PATH);

  // 找出「依赖里带 active?.url」的那个 useEffect —— 就是地址栏回填那个
  const effects = [...src.matchAll(/useEffect\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/g)];
  const barEffect = effects
    .map((m) => m[0])
    .find((block) => /\[\s*activeExternal\?\.url\s*,\s*active\?\.url/.test(block));

  assert.ok(
    barEffect,
    "★ 必须有一个 useEffect 依赖 `[activeExternal?.url, active?.url, ...]` —— 地址栏回填",
  );

  const code = codeOnly(barEffect);
  assert.match(code, /setUrlInput\(/, "这个 effect 里必须真的写 urlInput");
  assert.match(
    code,
    /activeExternal\?\.url\s*\?\?\s*active\?\.url/,
    "★ 取值必须是 `activeExternal?.url ?? active?.url`（agent tab 优先，落回自己的 tab）",
  );
});

test("S2 ★ BrowserPane 的 navigateCurrent 调 navigateBrowserTab（且只放 http/https）", async () => {
  const src = await readSrc(PANE_PATH);
  const anchor = src.indexOf("const navigateCurrent = (url: string) => {");
  assert.ok(anchor > 0, "BrowserPane 里必须存在 navigateCurrent");
  const body = codeOnly(sliceBlock(src, anchor));

  assert.match(body, /navigateBrowserTab/, "★ 必须调用 navigateBrowserTab（否则改地址栏没反应）");
  assert.match(
    body,
    /if \(activeExternal\)/,
    "★ 该分支必须挂在 `activeExternal` 上（显示的确实是 agent 的 tab）",
  );
  assert.match(
    body,
    /if \(!\/\^https\?:\\\/\\\/\/i\.test\(url\)\) \{/,
    "★ agent tab 那条路必须自己再拦一次 http/https",
  );

  // 顺序：agent 分支必须在「用户自己的 tab」逻辑之前（否则永远走不到）
  const agentAt = body.indexOf("if (activeExternal)");
  const ownAt = body.indexOf("if (!active)");
  assert.ok(
    agentAt >= 0 && ownAt > agentAt,
    "★ agent tab 分支必须排在 `if (!active)` 之前，否则永远进不去",
  );

  // 反向兜底（配合上面的正向断言）：agent 分支里不能把 normalizeUrl 的老口径放过去
  const agentBranch = codeOnly(sliceBlock(body, agentAt));
  assert.match(
    agentBranch,
    /setExternalTabUrl\(/,
    "★ 账本也要跟着改（否则切走再切回来地址栏显示旧 url）",
  );
  assert.match(
    agentBranch,
    /toast\(\{/,
    "★ 协议被拒 / 跳转失败必须**明说**（静默 return 就是用户报的「点了没反应」）",
  );
  assert.match(
    agentBranch,
    /res\?\.ok/,
    "★ 要看主进程的 ok —— 失败时不许改账本（不留假数据）",
  );
});

test("S3 ★ normalizeUrl 的既有口径不动（用户自己的 tab 仍允许 file/mailto/gacode）", async () => {
  const src = await readSrc(PANE_PATH);
  const anchor = src.indexOf("function normalizeUrl(input: string): string | null {");
  assert.ok(anchor > 0, "normalizeUrl 必须还在");
  const body = codeOnly(sliceBlock(src, anchor));

  for (const scheme of ["https?:", "file:", "mailto:", "gacode:"]) {
    assert.ok(
      body.includes(scheme),
      `★ 用户自己 tab 的 normalizeUrl 必须仍放行 \`${scheme}\`（这是既有行为，不许收窄）`,
    );
  }
});

// ===========================================================================
// 静态断言 2：主进程新增导航 IPC（并且再拦一次协议）
// ===========================================================================

test("S4 ★ 主进程有 gacode:navigate-browser-tab 且带 http/https 白名单", async () => {
  const src = await readSrc(MAIN_PATH);
  const anchor = src.indexOf("'gacode:navigate-browser-tab'");
  assert.ok(anchor > 0, "★ 主进程必须注册 navigate-browser-tab（否则 IPC 打不通）");

  // 从 handler 里的锚点往回找到 ipcMain.handle，再切整块
  const handleAt = src.lastIndexOf("ipcMain.handle(", anchor);
  assert.ok(handleAt > 0, "必须注册成 ipcMain.handle（渲染层要 await 结果）");
  const body = codeOnly(sliceAfterArrow(src, anchor));

  assert.match(
    body,
    /\/\^https\?:\\\/\\\/\/i\.test\(url\)/,
    "★ 主进程必须**再拦一次** http/https（纵深防御，渲染层那次不算）",
  );
  assert.match(body, /browserPool\.get\(tabId\)/, "必须从池里取条目（tabId 不许自己猜）");
  assert.match(body, /loadURL\(url\)/, "必须真的导航");
  assert.match(body, /return \{ ok: true \}/, "成功要返回 ok:true");
  assert.match(body, /ok: false/, "失败要返回 ok:false（不抛）");
  assert.match(
    body,
    /entry\.url = url/,
    "★ 池里登记的 url 要跟着走（否则 list-browser-tabs 还报旧地址）",
  );
  assert.doesNotMatch(
    body,
    /entry\.(scope|origin|sessionId)\s*=/,
    "★ 导航**不改变归属** —— 绝不能改写 scope / origin / sessionId",
  );
});

test("S5 ★ preload 与 shared/types 的签名一致（satisfies GacodeBridge 会校验）", async () => {
  const preload = await readSrc(PRELOAD_PATH);
  const pAnchor = preload.indexOf("navigateBrowserTab:");
  assert.ok(pAnchor > 0, "★ preload 必须暴露 navigateBrowserTab");
  const pBody = codeOnly(windowFrom(preload, pAnchor, 260));
  assert.match(
    pBody,
    /invoke\('gacode:navigate-browser-tab', \{ tabId, url \}\)/,
    "★ preload 必须 invoke 主进程那条通道，且参数名是 { tabId, url }",
  );
  assert.match(
    pBody,
    /Promise<\{ ok: boolean; error\?: string \}>/,
    "返回类型必须与 types 一致（否则 satisfies 编译不过）",
  );

  const types = await readSrc(TYPES_PATH);
  const tAnchor = types.indexOf("navigateBrowserTab:");
  assert.ok(tAnchor > 0, "★ GacodeBridge 必须有 navigateBrowserTab");
  const tBody = codeOnly(windowFrom(types, tAnchor, 260));
  assert.match(
    tBody,
    /tabId: string,\s*url: string,/,
    "★ types 的参数顺序必须是 (tabId, url) —— 与 preload / 渲染层调用一致",
  );
  assert.match(
    tBody,
    /Promise<\{ ok: boolean; error\?: string \}>/,
    "★ types 的返回类型必须与 preload 一致",
  );
});
