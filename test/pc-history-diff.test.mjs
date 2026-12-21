// [T-416-pc] history 增量合并纯函数的行为断言（离线，node --test 直接加载）。
//
// 病根：异常降级路径刷 history ⇒ baseMessages 把全部服务端行重建对象 ⇒
//       即使一字未变，所有气泡都重渲染。diffHistory 必须在 map 之前复用旧引用。
//
// 运行: node --test test/pc-history-diff.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");

/** transpile 零副作用 TS 模块为 ESM data URL，避开 node 对无扩展名相对 import 的限制。 */
async function loadHistoryDiff() {
  const mergePath = "src/lib/optimistic-merge.ts";
  const diffPath = "src/lib/history-diff.ts";
  const mergeJs = ts.transpileModule(readFileSync(join(REPO, mergePath), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: mergePath,
  }).outputText;
  const mergeUrl = `data:text/javascript;base64,${Buffer.from(mergeJs).toString("base64")}`;
  const diffSrc = readFileSync(join(REPO, diffPath), "utf8").replace(
    'from "./optimistic-merge"',
    `from "${mergeUrl}"`,
  );
  const diffJs = ts.transpileModule(diffSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: diffPath,
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(diffJs).toString("base64")}`);
}

const row = (over = {}) => ({
  id: "m1",
  role: "assistant",
  content: "hello",
  createdAt: "2026-12-19T00:00:00Z",
  ...over,
});

test("D1 逐条一致 ⇒ 全部复用旧引用，changedIds 为空", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [row(), row({ id: "m2", role: "user", content: "hi", clientMsgId: "cid:1" })];
  const next = prev.map((m) => ({ ...m }));
  const out = diffHistory(prev, next);
  assert.equal(out.messages.length, 2);
  for (let i = 0; i < prev.length; i += 1) {
    assert.equal(out.messages[i], prev[i], `第 ${i} 行未变必须复用旧对象`);
  }
  assert.deepEqual(out.changedIds, []);
});

test("D2 只有一条正文变化 ⇒ 只有那一条是新对象", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [row(), row({ id: "m2", role: "user", content: "hi" })];
  const next = [row({ id: "m1", role: "assistant", content: "hello!" }), { ...prev[1] }];
  const out = diffHistory(prev, next);
  assert.equal(out.messages[0], next[0]);
  assert.equal(out.messages[1], prev[1]);
  assert.deepEqual(out.changedIds, ["id:m1"]);
});

test("D3 身份相同（clientMsgId / turnKey / inboxId）时 id 变化也复用旧引用", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [
    row({ id: "m1", role: "user", content: "hi", clientMsgId: "ULID-1" }),
    row({ id: "m2", role: "assistant", content: "reply", turnKey: "tk_1" }),
    row({ id: "m3", role: "user", content: "supp", inboxId: "inbox-1" }),
  ];
  const next = [
    row({ id: "server-1", role: "user", content: "hi", clientMsgId: "ULID-1" }),
    row({ id: "server-2", role: "assistant", content: "reply", turnKey: "tk_1" }),
    row({ id: "server-3", role: "user", content: "supp", inboxId: "inbox-1" }),
  ];
  const out = diffHistory(prev, next);
  for (let i = 0; i < prev.length; i += 1) {
    assert.equal(out.messages[i], prev[i], `第 ${i} 行身份未变应复用旧引用`);
  }
  assert.deepEqual(out.changedIds, []);
});

test("D4 签名字段（phases/richEvents/terminalReason/recalled/count）变化 ⇒ 换对象", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const base = row();
  const cases = [
    { phases: [{ kind: "thinking" }] },
    { richEvents: [{ type: "file" }] },
    { terminalReason: "cancelled" },
    { recalled: true },
    { thinkingCount: 2 },
    { toolCallCount: 3 },
  ];
  for (const patch of cases) {
    const prev = [base];
    const next = [{ ...base, ...patch }];
    const out = diffHistory(prev, next);
    assert.equal(out.messages[0], next[0], `字段变化必须换对象: ${JSON.stringify(patch)}`);
    assert.deepEqual(out.changedIds, ["id:m1"]);
  }
});

test("D5 签名字段长度一致就不因对象重建而换引用（只认签名不认对象身份）", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [row({ phases: [{ kind: "thinking" }], richEvents: [{ type: "file" }] })];
  const next = [row({ phases: [{ kind: "tool" }], richEvents: [{ type: "image" }] })];
  const out = diffHistory(prev, next);
  assert.equal(out.messages[0], prev[0]);
  assert.deepEqual(out.changedIds, []);
});

test("D6 服务端行带 serverId 时优先按 serverId 匹配身份", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [row({ id: "local-1", serverId: "srv-1" })];
  const next = [row({ id: "srv-1", serverId: "srv-1" })];
  const out = diffHistory(prev, next);
  assert.equal(out.messages[0], prev[0]);
  assert.deepEqual(out.changedIds, []);
});

test("D7 新增行用新对象 + 记录 changedIds，删除行不残留", async () => {
  const { diffHistory } = await loadHistoryDiff();
  const prev = [row(), row({ id: "m2" })];
  const next = [prev[0], row({ id: "m3" })];
  const out = diffHistory(prev, next);
  assert.equal(out.messages.length, 2);
  assert.equal(out.messages[0], prev[0]);
  assert.equal(out.messages[1], next[1]);
  assert.deepEqual(out.changedIds, ["id:m3"]);
});

test("W1 ChatDetail 的 diff 位于 map 之前，并按身份保留上一版模型引用", () => {
  const src = readFileSync(join(REPO, "src/routes/ChatDetail.tsx"), "utf8");
  const diffIdx = src.indexOf("diffHistory(");
  const mapIdx = src.indexOf("const list: ChatMessageModel[] = raw.map(", diffIdx);
  assert.ok(diffIdx > 0 && mapIdx > diffIdx, "diffHistory 必须在 baseMessages 的 map 之前");
  assert.match(src, /historyDiffRef\.current/);
  assert.match(src, /diffHistory\(rows, serverRows\)/);
});
