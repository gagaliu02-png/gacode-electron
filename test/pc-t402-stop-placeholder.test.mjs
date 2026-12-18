// [T-402] PC 端「点停止后留下空占位气泡」回归
//
// 覆盖（用户拍板 A 口径 · 2026-12-18）：
//   T402-1 停止 / 取消这一轮**没有任何已产出内容** ⇒ 不建冻结行（不留空气泡）
//   T402-2 停止这一轮**已有产出** ⇒ 照常冻结正文 + 「已停止」徽章（现状不变）
//   T402-3 正常终态（done）路径**不受影响**（空回复 / 接不回来的标记照旧）
//   T402-4 三个停止路径（取消帧 / 常驻停止键 / 老路径 abort）都先冻结再清行
//
// 运行: node --test test/pc-t402-stop-placeholder.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const src = (p) => readFileSync(join(REPO, p), "utf8");

const detail = src("src/routes/ChatDetail.tsx");
const bubble = src("src/components/chat/MessageBubble.tsx");

/** 把纯逻辑层（src/lib/turn-output.ts）转译成 ESM 载进内存 ⇒ 真跑行为。 */
async function loadTurnOutput() {
  const { makeTmpDir, writeModule } = await import("../scripts/lib/schedule-loader.mjs");
  const dir = makeTmpDir("verify-t402-turn-output");
  const url = writeModule(dir, "turn-output", src("src/lib/turn-output.ts"));
  return import(url);
}

// =========================================================================
// T402-1 停止时**无任何已产出内容** ⇒ 不产生占位 / 冻结行
// =========================================================================
test("T402-1a 无内容（正文空 + 无事件 + 无阶段）⇒ 被取消那一轮不建冻结行", async () => {
  const { shouldDropEmptyCancelledTurn } = await loadTurnOutput();
  assert.equal(
    shouldDropEmptyCancelledTurn({
      reason: "cancelled",
      content: "",
      richEvents: [],
      phases: [],
    }),
    true,
    "什么都没产出 + 被取消 ⇒ 必须丢掉占位气泡（不留空气泡）",
  );
  // 只有空白字符的正文 = 没产出（渲染出来也是空气泡）
  assert.equal(
    shouldDropEmptyCancelledTurn({
      reason: "cancelled",
      content: "   \n ",
      richEvents: [],
      phases: [],
    }),
    true,
    "只有空白字符的正文不算产出",
  );
  // 缺字段（ref 被清空）也要判成「没产出」，不能炸
  assert.equal(
    shouldDropEmptyCancelledTurn({ reason: "cancelled" }),
    true,
    "字段缺失时按「没产出」判",
  );
});

test("T402-1b ChatDetail 的冻结 helper 真的接上了 A 口径闸（且在老闸之前）", () => {
  assert.match(
    detail,
    /import \{ shouldDropEmptyCancelledTurn \} from "\.\.\/lib\/turn-output";/,
    "必须从 lib 接线（判据只有一处）",
  );
  assert.match(
    detail,
    /const freezeLocalRow = useCallback\([\s\S]{0,1500}?shouldDropEmptyCancelledTurn\(\{[\s\S]{0,600}?if \(!content && !hasMarkers\) return;/,
    "A 口径闸必须在 freezeLocalRow 里、且排在老闸 `!content && !hasMarkers` 之前",
  );
  // 判据覆盖三样：正文 / 事件 / 阶段（交付物在 PC 端落在 events+phases 里）
  assert.match(
    detail,
    /shouldDropEmptyCancelledTurn\(\{\s*reason,\s*content,\s*richEvents: streamingEventsRef\.current,\s*phases: streamingPhasesRef\.current,\s*\}\)/,
    "判据必须同时看正文 / richEvents / phases",
  );
});

// =========================================================================
// T402-2 停止时**已有产出** ⇒ 正常冻结 + 「已停止」徽章
// =========================================================================
test("T402-2a 有内容 ⇒ 被取消那一轮照常冻结（不丢正文、不丢徽章）", async () => {
  const { shouldDropEmptyCancelledTurn, hasTurnOutput } = await loadTurnOutput();
  assert.equal(
    shouldDropEmptyCancelledTurn({
      reason: "cancelled",
      content: "已经写出来的半截回答",
      richEvents: [],
      phases: [],
    }),
    false,
    "有正文 ⇒ 照常冻结（不能把用户已看到的正文吞掉）",
  );
  // 只有工具/思考阶段（没正文）也算「有产出」⇒ 保留这一行（时间线要留住）
  assert.equal(
    shouldDropEmptyCancelledTurn({
      reason: "cancelled",
      content: "",
      richEvents: [],
      phases: [{ type: "tool", event: {} }],
    }),
    false,
    "有阶段（工具/思考时间线）⇒ 保留这一行",
  );
  assert.equal(
    shouldDropEmptyCancelledTurn({
      reason: "cancelled",
      content: "",
      richEvents: [{ type: "tool_done" }],
      phases: [],
    }),
    false,
    "有事件 ⇒ 保留这一行",
  );
  assert.equal(hasTurnOutput({ content: "x" }), true);
  assert.equal(hasTurnOutput({ content: "", richEvents: [], phases: [] }), false);
});

test("T402-2b 有内容时冻结行仍带 terminalReason ⇒「已停止」徽章可达", () => {
  assert.match(
    detail,
    /terminalReason: reason \?\? streamingTurnMetaRef\.current\.terminalReason/,
    "冻结行要带 terminalReason，否则 MessageBubble 的「已停止」徽章不可达",
  );
  assert.match(bubble, /data-testid="terminal-badge"/);
  assert.match(
    bubble,
    /\|\| showTerminalBadge;/,
    "T-399：空正文但带终态徽章的行也要渲染（服务端清空后）—— 本次不改",
  );
});

// =========================================================================
// T402-3 正常终态（done）路径**不受影响**
// =========================================================================
test("T402-3a 非 cancelled 的终态分类不走 A 口径闸（空回复 / 接不回来的标记照旧）", async () => {
  const { shouldDropEmptyCancelledTurn } = await loadTurnOutput();
  for (const reason of ["completed", "filtered", "failed", "upstream_lost", null, undefined]) {
    assert.equal(
      shouldDropEmptyCancelledTurn({ reason, content: "", richEvents: [], phases: [] }),
      false,
      `终态 ${String(reason)} 不该被 A 口径清掉`,
    );
  }
  // 老闸「没有正文也没有标记 ⇒ 不冻空气泡」仍在（T-399-6）
  assert.match(detail, /if \(!content && !hasMarkers\) return;/);
});

// =========================================================================
// T402-4 三个停止路径都先冻结再清行（冻结行没了 ⇒ 由 clearLocalRow 清掉流式行）
// =========================================================================
test("T402-4 三个停止路径都走 freezeLocalRow + clearLocalRow", () => {
  // ① 服务端取消帧（done + cancelled）
  assert.match(
    detail,
    /if \(isCancelFrame\(chunk\)\) \{[\s\S]{0,700}?freezeLocalRow\(cancelReason[\s\S]{0,200}?clearLocalRow\(\)/,
    "取消帧：先冻结再清行",
  );
  // ② 常驻模式下按停止键
  assert.match(
    detail,
    /if \(persistentOn\) \{[\s\S]{0,1400}?freezeLocalRow\("cancelled"\)[\s\S]{0,120}?clearLocalRow\(\)/,
    "常驻模式停止键：先冻结再清行",
  );
  // ③ 老路径：用户 abort（stream.abort('user')）
  assert.match(
    detail,
    /if \(isUserAbortError\(err\)[\s\S]{0,900}?freezeLocalRow\("cancelled"\)[\s\S]{0,120}?clearLocalRow\(\)/,
    "老路径 abort：先冻结再清行",
  );
});
