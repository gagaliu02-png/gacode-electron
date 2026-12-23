// [T-452-pc] 「本地临时 id 拉思考明细 ⇒ 服务端 500」的根因护栏。
//
// ---------------------------------------------------------------------------
// 事故（2026-12-23 真机）
// ---------------------------------------------------------------------------
//   PC 展开「思考 / 工具明细」⇒ 服务端 500 ⇒ diag.log 三条
//   `[T-175] 拉思考明细失败`（10:37:17 / 10:37:21 / 10:38:18）。
//
//   根因链（端侧可查证）：
//     ① 终态时**本地冻结行被转正**进 history 缓存（ChatDetail 的 done 分支：
//        `localHistoryRow.id = frozen.id`）⇒ id 是**本地稳定 id**
//        `local-assistant-<ts>-<hash>`（lib/row-identity.ts）⇒ 不是服务端 id；
//     ② `baseMessages` 把 history 行映射成 `serverId: m.id`
//        ⇒ 这一行于是「服务端真 id = local-assistant-…」；
//     ③ `MessageList` 按 `m.serverId` 挂 `onExpandPhases`
//        ⇒ `ChatDetail.loadPhasesFor(local-assistant-…)`
//        ⇒ `GET /yinian/messages/local-assistant-…/phases`；
//     ④ 服务端把 :id 当 **BigInt** 解析 ⇒ `SyntaxError: Cannot convert … to a BigInt`
//        ⇒ 500。
//
//   修法（**只改 PC 端**，⛔ 不改 unified-api、不部署）：
//     只有**服务端真 id**才发那个请求 —— 闸口在 `lib/phases-request.ts`
//     （纯函数），挂在**两处**：调用侧（MessageList 挂不挂回调）+ 真正的请求点
//     （ChatDetail.loadPhasesFor）。
//
// 运行: node --test test/pc-t452-phases-request-guard.test.mjs（离线，不打服务端）

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

// ---------------------------------------------------------------------------
// 加载生产模块（真源码，不是复刻）
// ---------------------------------------------------------------------------
// ⚠️ `phases-request.ts` 有一个相对 import（`./row-identity`）⇒ 走仓里既有的
//   `writeModule` 装载链（TS → ESM + import 改写），跟 turn-started-hint 那个测试同款。
const dir = makeTmpDir("verify-t452-phases-request");
writeModule(dir, "row-identity", repoSrc("src/lib/row-identity.ts"));
const phasesUrl = writeModule(dir, "phases-request", repoSrc("src/lib/phases-request.ts"), {
  rewriteImports: [["./row-identity", "./row-identity.mjs"]],
});
const { canFetchMessagePhases } = await import(phasesUrl);

// ---------------------------------------------------------------------------
// 源码快照
// ---------------------------------------------------------------------------
const detailSrc = repoSrc("src/routes/ChatDetail.tsx");
const listSrc = repoSrc("src/components/chat/MessageList.tsx");

function between(src, startNeedle, endNeedle) {
  const a = src.indexOf(startNeedle);
  assert.ok(a >= 0, `找不到起点 ${startNeedle}`);
  const b = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `找不到终点 ${endNeedle}`);
  return src.slice(a, b);
}

// ===========================================================================
// 闸口本体（纯函数 · 行为级）
// ===========================================================================

test("T-452-1 服务端真 id ⇒ 照旧可以拉明细（T-175 / T-180 既有行为不变）", () => {
  assert.equal(canFetchMessagePhases("8251"), true, "★ 历史行的 serverId 是十进制数字串");
  assert.equal(canFetchMessagePhases("0"), true);
  assert.equal(canFetchMessagePhases(" 8251 "), true, "空白裁掉后仍是服务端 id");
});

test("T-452-2 本地临时 id ⇒ 一律不发请求（本次事故的真凶）", () => {
  assert.equal(
    canFetchMessagePhases("local-assistant-1733551234567-1a2b3c"),
    false,
    "★ 本地行还没落库 ⇒ 没有服务端 id ⇒ 不许拿它去请求（服务端 BigInt 会炸 ⇒ 500）",
  );
  assert.equal(canFetchMessagePhases("local-user-1733551234567-1a2b3c"), false);
});

test("T-452-3 其它端侧合成 id / 非法形状 ⇒ 一律不发请求", () => {
  for (const id of [
    "supplement:17",
    "cut:tail:local-assistant-1",
    "frozen-1733551234567",
    "pending-user-1733551234567",
    "streaming-1733551234567-0.5",
    "attach-chat-9",
    "abc",
    "12.5",
    "-1",
    "1 2",
    "8251/phases",
  ]) {
    assert.equal(
      canFetchMessagePhases(id),
      false,
      `${id} 不是服务端 id（服务端只认 BigInt）⇒ 不许发请求`,
    );
  }
});

test("T-452-4 空 / 非字符串 ⇒ 不发请求", () => {
  for (const id of ["", "   ", null, undefined, 8251, {}]) {
    assert.equal(canFetchMessagePhases(id), false, `${String(id)} 不是可用的服务端 id`);
  }
});

// ===========================================================================
// 接线（源码级）：闸口必须挂在**两处**
// ===========================================================================

test("T-452-5 MessageList：只有服务端真 id 才挂 onExpandPhases", () => {
  assert.ok(
    /onExpandPhases\s*&&\s*m\.serverId\s*&&\s*canFetchMessagePhases\(m\.serverId\)/.test(
      listSrc,
    ),
    "★ 本地行（serverId = local-assistant-…）不许挂 onExpandPhases ⇒ 点开不会去炸服务端",
  );
  assert.ok(
    listSrc.includes('from "../../lib/phases-request"'),
    "★ 闸口口径只有一处 ⇒ 必须用 lib/phases-request.ts 的那个纯函数",
  );
});

test("T-452-6 ChatDetail.loadPhasesFor：闸口在真正发请求之前", () => {
  const fn = between(
    detailSrc,
    "const loadPhasesFor = useCallback",
    "}, [phasesDetailCache, phasesLoadingIds]);",
  );
  const guardAt = fn.indexOf("canFetchMessagePhases(messageId)");
  const fetchAt = fn.indexOf("fetchMessagePhases(messageId)");
  const cacheAt = fn.indexOf("phasesDetailCache[messageId]");
  assert.ok(guardAt >= 0, "★ loadPhasesFor 必须过请求闸口");
  assert.ok(fetchAt > guardAt, "★ 闸口必须在真正发请求之前");
  assert.ok(cacheAt > guardAt, "★ 闸口必须在读缓存之前（不合法的 id 不进缓存）");
});

test("T-452-7 缓存键口径不变（仍是传进来的那个 id）", () => {
  const fn = between(
    detailSrc,
    "const loadPhasesFor = useCallback",
    "}, [phasesDetailCache, phasesLoadingIds]);",
  );
  assert.ok(
    fn.includes("phasesDetailCache[messageId]"),
    "★ T-180 的缓存键口径不许动：读用 messageId",
  );
  assert.ok(
    /setPhasesDetailCache\(\(prev\) => \(\{[\s\S]{0,120}\[messageId\]:/.test(fn),
    "★ T-180 的缓存键口径不许动：写用 [messageId]",
  );
});

test("T-452-8 全仓只有 loadPhasesFor 一处真发 /phases 请求（没有旁路绕过闸口）", () => {
  const files = [];
  const walk = (dirAbs) => {
    for (const e of readdirSync(dirAbs, { withFileTypes: true })) {
      const p = join(dirAbs, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
    }
  };
  walk(join(REPO, "src"));

  const callers = [];
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const hits = (src.match(/fetchMessagePhases\(/g) || []).length;
    if (!hits) continue;
    // 定义行本身（`export async function fetchMessagePhases(`）不算调用点。
    const calls = hits - (src.includes("export async function fetchMessagePhases(") ? 1 : 0);
    if (calls > 0) callers.push(f);
  }
  assert.equal(
    callers.length,
    1,
    `⛔ /phases 的请求必须只有一处（现在 ${callers.length} 处 ⇒ 有绕过闸口的旁路）`,
  );
  assert.ok(
    callers[0].endsWith(join("src", "routes", "ChatDetail.tsx")),
    "★ 唯一的请求点必须在 ChatDetail 的 loadPhasesFor（闸口就在那儿）",
  );
});

test("T-452-9 根因说明：本地行会带着本地 id 进 history 缓存（所以闸口是必需的）", () => {
  // ⚠️ 这条断言**记录漏出口**，不是要求它必须存在 —— 若将来转正行改用真 id，
  //   这条要跟着改；但闸口（上面几条）必须一直在。
  assert.ok(
    /serverId: m\.id/.test(detailSrc),
    "baseMessages 把 history 行的 m.id 当服务端真 id ⇒ 本地行（local-…）会从这里漏出去",
  );
  assert.ok(
    /id: frozen\.id/.test(detailSrc),
    "本地冻结行转正进 history 缓存时用的就是本地 id（local-assistant-…）",
  );
});
