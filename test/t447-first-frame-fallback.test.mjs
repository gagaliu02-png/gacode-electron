// [T-447 · 2026-12-23] 常驻订阅降级后「发消息等首帧超时」兜底 —— 判据 + 接线
//
//   A  纯函数 decideFirstFrameFallback 语义（在跑/没在跑/问不到/老路径占着/名额用尽）
//   B  ChatDetail 接线：persistentOn 用 ref 镜像；sendNoStream 成功后武装看门狗；
//      任何帧 / 清行 / 新一轮 / 切会话 / 卸载 都取消或复位；常驻 effect 依赖 subscribeEpoch。
//
// 运行: node --test test/t447-first-frame-fallback.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  decideFirstFrameFallback,
  FIRST_FRAME_FALLBACK_MS,
  FIRST_FRAME_FALLBACK_MAX_ARMS,
} from "../src/lib/first-frame-fallback.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const DETAIL = "src/routes/ChatDetail.tsx";
const code = stripComments(readFileSync(join(REPO, DETAIL), "utf8"), DETAIL).replace(/\r\n/g, "\n");

test("A1 常量：20s 超时，3 次上限", () => {
  assert.equal(FIRST_FRAME_FALLBACK_MS, 20_000);
  assert.equal(FIRST_FRAME_FALLBACK_MAX_ARMS, 3);
});

test("A2 服务端说还在跑 ⇒ resubscribe", () => {
  assert.equal(
    decideFirstFrameFallback({ running: true }, { oldPathBusy: false, armsUsed: 1 }),
    "resubscribe",
  );
});

test("A3 服务端说没在跑 ⇒ finished", () => {
  assert.equal(
    decideFirstFrameFallback({ running: false }, { oldPathBusy: false, armsUsed: 1 }),
    "finished",
  );
});

test("A4 问不到（null）⇒ 名额内 wait_again，用尽 give_up", () => {
  assert.equal(
    decideFirstFrameFallback(null, { oldPathBusy: false, armsUsed: 1 }),
    "wait_again",
  );
  assert.equal(
    decideFirstFrameFallback(null, { oldPathBusy: false, armsUsed: 3 }),
    "give_up",
  );
});

test("A5 老路径的流正在跑 ⇒ 一律 skip_old_stream（不许同一轮两条流）", () => {
  for (const st of [{ running: true }, { running: false }, null]) {
    assert.equal(
      decideFirstFrameFallback(st, { oldPathBusy: true, armsUsed: 1 }),
      "skip_old_stream",
      "老路径占着 ⇒ 不重建订阅 / 不收尾，直接跳过",
    );
  }
});

test("A6 名额用尽（≥ maxArms）⇒ give_up（即使服务端说在跑）", () => {
  assert.equal(
    decideFirstFrameFallback({ running: true }, { oldPathBusy: false, armsUsed: 3 }),
    "give_up",
  );
  assert.equal(
    decideFirstFrameFallback({ running: true }, { oldPathBusy: false, armsUsed: 2 }),
    "resubscribe",
    "第 2 次触发仍在名额内",
  );
});

// ---------------------------------------------------------------------------
// B · ChatDetail 接线
// ---------------------------------------------------------------------------

test("B1 persistentOn 有 ref 镜像，startStream 读 ref 而不是闭包 state", () => {
  assert.match(code, /const persistentOnRef\s*=\s*useRef\(false\)/, "必须有 persistentOnRef");
  assert.match(
    code,
    /const setPersistentOn = useCallback\(\(on: boolean\) => \{\s*persistentOnRef\.current = on;/,
    "setPersistentOn 同步写 ref",
  );
  const start = code.indexOf("const startStream = useCallback");
  const end = code.indexOf("resumeMode = true", start);
  const body = code.slice(start, end > start ? end : start + 25000);
  assert.ok(body.includes("if (persistentOnRef.current) {"), "★ startStream 必须读 persistentOnRef");
  assert.ok(
    !/if \(persistentOn\) \{/.test(body.slice(0, body.indexOf("sendNoStream") + 1)),
    "⛔ startStream 里不许再用闭包 persistentOn 判发送路径（降级后会走错）",
  );
});

test("B2 sendNoStream 成功后武装首帧看门狗", () => {
  const start = code.indexOf("const startStream = useCallback");
  const at = code.indexOf("stream.sendNoStream", start);
  assert.ok(at > start, "找不到 sendNoStream 调用");
  const tail = code.slice(at, at + 4500);
  assert.match(tail, /armFirstFrameWatchdog\(chatId\)/, "★ 发成功 ⇒ 武装看门狗");
  // queued 分支 return 在前 ⇒ queued 不会武装（它没有帧可等）
  const qIdx = tail.indexOf('disposition === "queued"');
  const armIdx = tail.indexOf("armFirstFrameWatchdog(chatId)");
  assert.ok(qIdx > 0 && qIdx < armIdx, "queued ⇒ return，不武装");
});

test("B3 取消点：帧到达 / clearLocalRow / 新一轮 / 切会话 / 卸载", () => {
  // handleStreamChunk 开头
  const hsc = code.indexOf("const handleStreamChunk = useCallback");
  assert.match(
    code.slice(hsc, hsc + 800),
    /firstFrameSeenRef\.current = true;\s*cancelFirstFrameWatchdog\(\);/,
    "任何帧到达 ⇒ 取消看门狗",
  );
  // 常驻流 onChunk
  const persistentEffect = code.indexOf("void persistentSub.start({");
  assert.match(
    code.slice(persistentEffect, persistentEffect + 800),
    /onChunk: \(chunk, _cur\) => \{\s*firstFrameSeenRef\.current = true;\s*cancelFirstFrameWatchdog\(\);/s,
    "常驻流帧到达 ⇒ 取消看门狗",
  );
  // clearLocalRow
  const clr = code.indexOf("const clearLocalRow = useCallback");
  assert.match(code.slice(clr, clr + 300), /cancelFirstFrameWatchdog\(\)/, "本地行被清 ⇒ 取消看门狗");
  // startStream 开头（新一轮）
  const start = code.indexOf("const startStream = useCallback");
  assert.match(
    code.slice(start, start + 2500),
    /firstFrameArmsRef\.current = 0;\s*firstFrameSeenRef\.current = false;/,
    "新一轮 ⇒ 计数/首帧标记归零",
  );
  // 卸载 effect
  const un = code.indexOf("stream.abort(\"navigate\")");
  assert.match(code.slice(un, un + 400), /cancelFirstFrameWatchdog\(\)/, "卸载 ⇒ 取消看门狗");
});

test("B4 常驻订阅 effect 依赖 subscribeEpoch（重建订阅的令牌）", () => {
  assert.match(code, /const \[subscribeEpoch, setSubscribeEpoch\] = useState\(0\)/);
  const ps = code.indexOf("persistentSub.start({");
  const start = code.lastIndexOf("useEffect(() => {", ps);
  const end = code.indexOf("}, [chatId, subscribeEpoch]);", start);
  assert.ok(start > 0 && end > start, "★ 常驻订阅 effect 必须依赖 [chatId, subscribeEpoch]");
  assert.match(
    code.slice(ps, end),
    /cursor: persistentCursorRef\.current/,
    "重建时带原游标（服务端会回放）",
  );
});

test("B5 兜底动作接线：finished 收表清行刷历史 / resubscribe bump 令牌 + 再武装", () => {
  const fn = code.indexOf("const armFirstFrameWatchdog = useCallback");
  const body = code.slice(fn, fn + 3200);
  assert.match(body, /getStreamState\(targetChatId\)/, "问服务端 stream-state");
  assert.match(body, /decideFirstFrameFallback\(/, "走纯函数判据");
  assert.match(body, /streamBusyRef\.current \|\| turnAcRef\.current != null \|\| attachLiveRef\.current/, "防重：老路径占着就跳过");
  const fin = body.indexOf('case "finished":');
  const finBlock = body.slice(fin, fin + 400);
  assert.match(finBlock, /finishTurnTiming\(\);\s*clearLocalRow\(\);\s*setWaitingFirstFrame\(false\);/,
    "finished ⇒ 收表 → 清行 → 关等首帧");
  assert.match(finBlock, /invalidateQueries\(\{ queryKey: \["history", targetChatId\] \}\)/, "finished ⇒ 刷 history");
  const res = body.indexOf('case "resubscribe":');
  const resBlock = body.slice(res, res + 300);
  assert.match(resBlock, /setSubscribeEpoch\(\(e\) => e \+ 1\)/, "resubscribe ⇒ bump subscribeEpoch");
  assert.match(resBlock, /armFirstFrameWatchdog\(targetChatId\)/, "resubscribe ⇒ 再武装一次");
});

test("B6 老路径 finally 清 turnAcRef ⇒ oldPathBusy 不会永久为真", () => {
  // ① 全文件必须既有「设新控制器」也有「清 null」两处。
  assert.match(code, /^\s*turnAcRef\.current = turnAc;\s*$/m, "老路径要设 turnAcRef.current = turnAc");
  assert.match(
    code,
    /^\s*if \(turnAcRef\.current === turnAc\) turnAcRef\.current = null;\s*$/m,
    "★ 必须有一处把 turnAcRef.current 清 null（否则 oldPathBusy 恒真）",
  );
  // ② 清 null 在 startStream 的 finally 里，且是「只清自己」的写法（=== turnAc）。
  const startIdx = code.indexOf("const startStream = useCallback");
  const finallyIdx = code.indexOf("} finally {", startIdx);
  assert.ok(finallyIdx > startIdx, "找不到老路径 startStream 的 finally");
  const finallyBlock = code.slice(finallyIdx, finallyIdx + 1400);
  assert.match(
    finallyBlock,
    /if \(turnAcRef\.current === turnAc\) turnAcRef\.current = null;/,
    "★ 老路径 finally 必须 `if (turnAcRef.current === turnAc) turnAcRef.current = null`（只清自己，防误清新一轮）",
  );
  assert.match(
    finallyBlock,
    /streamBusyRef\.current = false;/,
    "finally 里 streamBusyRef 照常归零",
  );
  // ③ 常驻分支（sendNoStream 路径）不能碰 turnAcRef（它没有本地控制器）。
  const pStart = code.indexOf("if (persistentOnRef.current) {");
  const pEnd = code.indexOf("void followController.start(chatId, null)", pStart);
  assert.ok(pStart > 0 && pEnd > pStart, "找不到常驻分支边界");
  const persistentBranch = code.slice(pStart, pEnd);
  assert.ok(persistentBranch.length > 200, "找不到常驻分支");
  assert.ok(
    !/turnAcRef\.current\s*=/.test(persistentBranch),
    "常驻分支不写 turnAcRef（只由老路径 finally 清）",
  );
});

test("B7 attachLiveRef 在每条退出路径都归零", () => {
  // ① 正常/异常：entry.start() 包在 try/finally 里。
  const at = code.indexOf("attachLiveRef.current = true;");
  assert.ok(at > 0, "找不到 attachLiveRef.current = true");
  const tail = code.slice(at, at + 400);
  assert.match(tail, /try\s*\{[\s\S]{0,120}?await entry\.start\(\);[\s\S]{0,80}?\}\s*finally\s*\{[\s\S]{0,80}?attachLiveRef\.current = false;/,
    "entry.start() 必须 try/finally 归零 attachLiveRef");
  // ② 组件卸载/切会话 cleanup 也归零。
  const cleanup = code.indexOf("cancelled = true;");
  assert.match(code.slice(cleanup, cleanup + 200), /attachLiveRef\.current = false;/,
    "cleanup 也要归零");
  // ③ 换会话 reset 也归零。
  assert.match(code, /attachLiveRef\.current = false;/);
  // ④ 在 entry.start() 之前抛错（如 followController.start）⇒ 没置 true，不会残留 true。
  const setTrueIdx = code.indexOf("attachLiveRef.current = true;");
  const fnStart = code.lastIndexOf("(async () => {", setTrueIdx);
  const before = code.slice(fnStart, setTrueIdx);
  assert.ok(
    !/attachLiveRef\.current\s*=\s*true/.test(before),
    "attachLiveRef 只在 entry.start 之前一处置 true",
  );
});
