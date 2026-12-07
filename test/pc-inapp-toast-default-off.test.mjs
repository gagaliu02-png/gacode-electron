// [2026-12-07 用户拍板 A] 应用内居中 toast **默认关**，系统通知保留。
//
// 背景：站内信到达时 notifications-sse 会在屏幕正中弹一张大卡片
// （「Cody 给你回复了 — …」，见 Toast.tsx 的 default 变体）。
// 用户明确：系统级通知（Windows 原生横幅）要保留，这张居中卡片不要。
//
// 断言：
//   T1 默认值 inAppEnabled === false（新用户不再看到居中卡片）
//   T2 desktopEnabled 仍为 true（系统通知能力**没被误伤**）
//   T3 开关判断仍保留在 notifications-sse（能力还在，只改默认值）
//   T4 有一次性迁移标记（老存档里的 true 会被纠正一次，之后尊重用户手动开启）
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const src = (p) => readFileSync(join(HERE, "..", p), "utf8");
const code = (p) => stripComments(src(p));

const API = "src/lib/api.ts";
const SSE = "src/lib/notifications-sse.ts";

test("T1 应用内 toast 默认关闭", () => {
  const c = code(API);
  const block = c.slice(c.indexOf("DEFAULT_NOTIFICATION_PREFS"));
  assert.match(
    block.slice(0, 600),
    /inAppEnabled:\s*false/,
    "默认值必须是 false —— 否则每条站内信都会在屏幕正中弹卡片",
  );
});

test("T2 系统通知默认仍开启（不许误伤）", () => {
  const c = code(API);
  const block = c.slice(c.indexOf("DEFAULT_NOTIFICATION_PREFS"));
  assert.match(block.slice(0, 600), /enabled:\s*true/, "总开关必须仍是 true");
  assert.match(
    block.slice(0, 600),
    /desktopEnabled:\s*true/,
    "系统通知（Windows 原生横幅）必须保留 —— 用户明确要求",
  );
});

test("T3 能力保留：开关判断仍在（只改默认值，不删代码）", () => {
  const c = code(SSE);
  assert.ok(
    /prefs\.enabled\s*&&\s*prefs\.inAppEnabled/.test(c),
    "应用内提示开关判断必须保留 —— 用户在设置里手动打开仍应生效",
  );
  assert.ok(
    /prefs\.desktopEnabled/.test(c),
    "系统通知分支必须仍在",
  );
});

test("T4 有一次性迁移（老存档的 true 会被纠正一次，之后尊重用户）", () => {
  const c = code(API);
  assert.match(
    c,
    /IN_APP_TOAST_OFF_MIGRATED_KEY/,
    "必须有迁移标记常量",
  );
  assert.match(
    c,
    /merged\.inAppEnabled\s*=\s*false/,
    "迁移要把老存档的 inAppEnabled 纠正成 false",
  );
  // 迁移必须只在标记不存在时跑 —— 否则用户手动打开会被反复覆盖。
  assert.match(
    c,
    /getItem\(IN_APP_TOAST_OFF_MIGRATED_KEY\)\s*!==\s*"1"/,
    "迁移必须受标记保护（只跑一次）",
  );
});
