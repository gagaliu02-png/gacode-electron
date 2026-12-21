// T-423-pc · 「段骨架消费 + 默认折叠 + 闸放宽 + diff 不破坏」的判据钉。
//
// 覆盖方案 §3.1 / §3.3 / §3.4 / §4 / §9：
//   A  历史 API 的 segments_json 一次解析（静默降级、不重复 parse），映射进 ChatMessage
//   B  MessageList 闸放宽到历史行，仍逐字校验；老消息无段 ⇒ 折叠形态
//   C  交错视图 thinking/tool 默认折叠、展开 key 用下标（不是文本长度）、折叠不挂 DOM
//   D  diffHistory 签名含段（变化 ⇒ 换对象，未变 ⇒ 复用旧引用）
//   E  同轮合并正文取服务端时，段也同源切换；本地转正的历史行携带段快照
//
// 运行: node --test test/pc-t423-persisted-segments.test.mjs（离线源码断言 + 纯函数运行时）

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const src = (p) => readFileSync(join(REPO, p), "utf8");
const API = src("src/lib/api.ts");
const LIST = src("src/components/chat/MessageList.tsx");
const BUBBLE = src("src/components/chat/MessageBubble.tsx");
const DETAIL = src("src/routes/ChatDetail.tsx");
const DIFF = src("src/lib/history-diff.ts");
const SEGMENTS = src("src/lib/stream-segments.ts");

/** AST 抽函数体（避免字符串截断跨函数误判）。 */
function fnBody(file, fnName) {
  const source = src(file);
  const sf = ts.createSourceFile("x.tsx", source, ts.ScriptTarget.ES2022, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let found = null;
  const visit = (n) => {
    if (found) return;
    if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) &&
        n.name && n.name.text === fnName && n.body) {
      found = source.slice(n.body.getStart(sf), n.body.end);
      return;
    }
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

// ── A：一次解析 + 映射 ────────────────────────────────────────────────
test("A1 HistoryRow / ChatMessage 带 segments_json + 解析后的 segments", () => {
  assert.match(API, /segments_json\?: string \| null;/, "HistoryRow 必须透传服务端段骨架字符串");
  assert.match(API, /segmentsJson\?: string \| null;/, "ChatMessage 要保留原串");
  assert.match(API, /segments\?: StreamSegment\[\];/, "ChatMessage 要有解析后的段数组");
});

test("A2 parseSegmentsOnce 一次 JSON.parse，非法/老数据静默 undefined，phaseRef 按收到数组下标", () => {
  const body = fnBody("src/lib/api.ts", "parseSegmentsOnce");
  assert.ok(body, "找不到 parseSegmentsOnce");
  assert.equal((body.match(/JSON\.parse/g) ?? []).length, 1, "每段 JSON 只能 parse 一次");
  assert.match(body, /try\s*\{/, "解析要容错，不许抛");
  assert.match(body, /phaseRef/, "必须保留服务端已重映射的 phaseRef（端侧不再换算）");
  assert.match(API, /const segments = parseSegmentsOnce\(m\.segments_json\);/, "mapHistoryRows 必须调用一次解析");
  const map = fnBody("src/lib/api.ts", "mapHistoryRows");
  assert.equal((map.match(/JSON\.parse\(m\.segments_json\)/g) ?? []).length, 0,
    "mapHistoryRows 里不许再 JSON.parse segments_json");
});

test("A3 解析结果按 kind 保形（骨架骨架，不凭空造 thinking 全文）", () => {
  // 流的判据未改：phaseRef 只是新增的持久化字段。
  assert.match(SEGMENTS, /phaseRef\?: number;/, "StreamSegment 增的是引用字段，不改判据");
  const kinds = (body) => (body.match(/kind === "(?:thinking|tool|content)"/g) ?? []).length;
  assert.ok(kinds(API) > 0);
});

test("A4 运行时解析：骨架保形 / 老消息与脏数据 undefined / phaseRef 直接用", async () => {
  const start = API.indexOf("let lastSegmentsInput");
  const end = API.indexOf("export function parsePhasesJson(", start);
  assert.ok(start > 0 && end > start, "找不到 parseSegmentsOnce 的源码切片边界");
  const code = ts.transpileModule(API.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { parseSegmentsOnce } = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );

  assert.equal(parseSegmentsOnce(null), undefined, "老消息 null ⇒ undefined（回落折叠形态）");
  assert.equal(parseSegmentsOnce("not json"), undefined, "脏 JSON 静默降级，不抛");
  assert.equal(parseSegmentsOnce("{}"), undefined, "非数组静默降级");

  const skeleton = JSON.stringify([
    { kind: "thinking", thinkingIndex: 2, phaseRef: 0, ts: 1 },
    { kind: "content", text: "正文" },
    { kind: "tool", phaseRef: 3, ts: 4 },
    { kind: "unknown", text: "skip" },
  ]);
  const out = parseSegmentsOnce(skeleton);
  assert.deepEqual(out, [
    { kind: "thinking", text: "", thinkingIndex: 2, phaseRef: 0, ts: 1 },
    { kind: "content", text: "正文" },
    { kind: "tool", text: "", phaseRef: 3, ts: 4 },
  ], "thinking 不存全文；phaseRef 按服务端给的下标直接用（端侧不换算）");
  assert.equal(parseSegmentsOnce(skeleton), out, "同一字符串命中一次解析缓存（引用相等）");
});

// ── B：闸放宽 ────────────────────────────────────────────────────────
test("B1 MessageList 历史行也取段，仍保留逐字一致性闸", () => {
  assert.match(LIST, /const candidateSegments = rowStreaming \? streamSegments : m\.segments;/);
  assert.match(LIST, /interleavedContentOf\(candidateSegments\) === m\.content/);
  assert.match(LIST, /m\.content\.length > 0/, "空正文不给交错（服务端先写空行时回落）");
  assert.ok(!/rowStreaming &&\s*streamSegments/.test(LIST), "不许再只给流式行");
});

test("B2 ChatDetail 派生的历史模型带段，本地转正的历史行也带段快照", () => {
  assert.match(DETAIL, /segments:\s*[\s\S]{0,180}m\.segments/, "历史模型要映射持久化的段");
  assert.match(DETAIL, /segments: frozen\.segments/, "T-416 本地转正要带段，不能掉回折叠形态");
  assert.match(DETAIL, /if \(serverWins\) streamingMsg\.segments = sameTurn\.segments;/,
    "同轮合并正文取服务端时，段必须同源，否则闸失败");
});

// ── C：默认折叠 ──────────────────────────────────────────────────────
test("C1 StreamSegmentsView 里 thinking / tool 默认折叠，展开态才有 DOM", () => {
  const body = fnBody("src/components/chat/MessageBubble.tsx", "StreamSegmentsView");
  assert.ok(body, "找不到 StreamSegmentsView");
  assert.match(body, /useState<Set<string>>\(\(\) => new Set\(\)\)/, "折叠态是本地 state，不持久化");
  assert.match(body, /const expanded = openSegments\.has\(key\)/, "默认收起，点段头才展开");
  assert.match(body, /data-expanded=\{expanded \? "1" : "0"\}/);
  assert.match(body, /thinkingIndex=\{seg\.thinkingIndex \?\? 1\}/, "thinking 用服务端段号");
  assert.match(body, /<RichEventBubble event=\{norm\.event\} \/>/, "工具卡由交错视图渲染");
  // ★ [T-430-pc] 新结构：tool 行挂在**过程组**的展开区里，行本身再有一层展开态
  //   （`rowOpen`）。两级都折叠 ⇒ RichEventBubble 仍只在展开分支里（折叠不创建 DOM）。
  assert.match(body, /\{expanded \? \([\s\S]{0,1500}data-testid="stream-process-group-body"/,
    "★ 组内明细必须挂在过程组展开分支里（折叠不创建 DOM）");
  assert.ok(/\{rowOpen \? \([\s\S]{0,300}<RichEventBubble/.test(body),
    "★ RichEventBubble 必须挂在行展开分支里（折叠不创建 DOM）");
  assert.match(body, /toolSummaryOf\(norm\.event\)/, "折叠态只画一行工具摘要");
});

test("C2 展开 key 用稳定下标，不用文本长度（流式期不马上合上）", () => {
  assert.match(BUBBLE, /const segmentKeyOf = \(index: number\): string => `seg-\$\{index\}`;/);
  assert.ok(!/openSegments\.has\([^)]*text\.length/.test(BUBBLE), "不许用 text.length 做展开 key");
  assert.match(BUBBLE, /data-testid="stream-segment-thinking"/);
  assert.match(BUBBLE, /data-testid="stream-segment-tool"/);
});

test("C3 thinking 复用 ExecutionTimeline 形态（80 字预览 / bucket / tail / 按需补拉）", () => {
  const row = fnBody("src/components/chat/MessageBubble.tsx", "SegmentThinkingRow");
  assert.ok(row, "找不到 SegmentThinkingRow");
  assert.match(row, /t\.length > 80 \? `\$\{t\.slice\(0, 80\)\}…`/, "折叠 preview ≤80 字");
  assert.match(row, /THINKING_PREVIEW_MAX_CHARS/, ">2000 字不画预览");
  assert.match(row, /bucketOf\(text\)/, "长思考按桶节流");
  assert.match(row, /tailForRender\(text\)/, "展开只画尾部 8000 字");
  assert.match(row, /data-testid="thinking-body"/);
  assert.match(row, /data-truncated=/);
  assert.match(row, /onExpandPhases/, "展开走按需补拉链路");
  // 调用点必须把父层的懒加载 props 传进来（T-405 漏传的坑）。
  assert.match(BUBBLE, /onExpandPhases=\{onExpandPhases \?\? null\}/);
  assert.match(BUBBLE, /phasesLoading=\{phasesLoading \?\? false\}/);
});

test("C4 所有 hook 在 early return 之前（React #310）", () => {
  const hookRe = /\buse(State|Effect|Memo|Callback|Ref|Reducer|Context|LayoutEffect)\s*[<(]/g;
  for (const file of ["src/components/chat/MessageBubble.tsx"]) {
    const lines = src(file).split(/\r?\n/);
    let firstReturn = Infinity;
    let lastHook = -1;
    lines.forEach((l, i) => {
      const t = l.trim();
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
      if (/^\s*(return null;|if\s*\(.*\)\s*return null;)/.test(l)) firstReturn = Math.min(firstReturn, i);
      hookRe.lastIndex = 0;
      if (hookRe.test(l)) lastHook = i;
    });
    assert.ok(firstReturn === Infinity || lastHook < firstReturn,
      `${file} 有 hook 在 early return 之后 ⇒ React #310`);
  }
});

// ── D：diff 增量没破坏 ────────────────────────────────────────────────
test("D1 diffHistory 签名纳入 segments，未变行仍复用旧引用", async () => {
  const diffSrc = DIFF;
  assert.match(diffSrc, /row\.segments/, "段变化必须参与签名，否则服务端补段后仍复用旧模型");
  const rows = diffSrc.match(/row\.segments[\s\S]{0,400}/)?.[0] ?? "";
  assert.match(rows, /s\.kind/, "段摘要要含 kind（同长度不同顺序也要换对象）");
  assert.match(diffSrc, /sameIdentity && signatureOf\(old\) === signatureOf\(incoming\) \? old : incoming/,
    "未变行仍复用旧对象引用（T-416 的引用相等不能破坏）");

  // 运行时：transpile 纯函数模块，段从无到有 ⇒ 换对象；一字未变 ⇒ 复用。
  const mergeJs = ts.transpileModule(src("src/lib/optimistic-merge.ts"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mergeUrl = `data:text/javascript;base64,${Buffer.from(mergeJs).toString("base64")}`;
  const patched = diffSrc.replace('from "./optimistic-merge"', `from "${mergeUrl}"`);
  const diffJs = ts.transpileModule(patched, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const { diffHistory } = await import(`data:text/javascript;base64,${Buffer.from(diffJs).toString("base64")}`);
  const row = (over = {}) => ({ id: "m1", role: "assistant", content: "hi", ...over });
  const prev = [row()];
  const identical = [row()];
  assert.equal(diffHistory(prev, identical).messages[0], prev[0], "未变行必须复用旧引用");
  const withSegments = [row({ segments: [{ kind: "content", text: "hi" }] })];
  assert.equal(diffHistory(prev, withSegments).messages[0], withSegments[0],
    "服务端补段后必须换对象（否则交错视图拿不到段）");
});

// ── D2：明细缓存无变化不换引用 ───────────────────────────────────────
test("D2 detail 与模型一致时复用旧引用；只有更全 phases / segments 才换", async () => {
  assert.match(
    DETAIL,
    /if \(!detail \|\| !phasedDetailChangesModel\(detail, prevModel\)\) return prevModel;/,
    "★ 有 detail 但未带来可见变化时也必须 return prevModel",
  );

  const start = DETAIL.indexOf("function segmentShapeOf");
  const end = DETAIL.indexOf("// ── end T-423 detail comparator ──", start);
  assert.ok(start > 0 && end > start, "找不到 detail 比较器源码切片");
  const js = `${ts.transpileModule(DETAIL.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText}\nexport { phasedDetailChangesModel };`;
  const { phasedDetailChangesModel } = await import(
    `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`
  );

  const phases = [{ type: "thinking", text: "思考" }];
  const richEvents = [{ type: "tool_start", tool: "bash" }];
  const segments = [{ kind: "content", text: "正文" }];
  const prev = {
    id: "m1",
    role: "assistant",
    content: "正文",
    phases,
    richEvents,
    segments,
  };

  assert.equal(
    phasedDetailChangesModel({ phases, richEvents, segments }, prev),
    false,
    "detail 与模型一致 ⇒ 不换引用",
  );
  assert.equal(
    phasedDetailChangesModel({ phases, richEvents, segments: [] }, prev),
    false,
    "短骨架不许覆盖已有段",
  );
  assert.equal(
    phasedDetailChangesModel(
      {
        phases: [...phases, { type: "tool", event: { type: "tool_start" } }],
        richEvents,
        segments,
      },
      prev,
    ),
    true,
    "更全 phases 才换引用",
  );
  assert.equal(
    phasedDetailChangesModel(
      {
        phases,
        richEvents,
        segments: [...segments, { kind: "tool", text: "", phaseRef: 0 }],
      },
      prev,
    ),
    true,
    "更长 segments 才换引用",
  );
});

// ── E：性能策略没掉 ──────────────────────────────────────────────────
test("E1 关键性能策略仍在（rAF / rope / 窗口 / 分页 / 懒加载 / 去重）", () => {
  const detail = DETAIL;
  const list = LIST;
  assert.match(detail, /scheduleStreamingFlush\(\)/, "rAF 同拍提交");
  assert.match(detail, /streamingContentRef\.current \+= chunk\.content/, "rope 拼接");
  assert.match(detail, /flushStreamingContent\(\)/, "终态强制 flush");
  assert.match(list, /WINDOW_THRESHOLD = 40/, "窗口化");
  assert.match(API, /HISTORY_INITIAL_LIMIT = 30/, "首屏 30");
  assert.match(API, /HISTORY_PAGE_LIMIT = 200/, "分页 200");
  assert.match(detail, /loadPhasesFor/, "phases 懒加载");
  assert.match(detail, /olderMessages/, "老消息隔离");
  assert.match(detail, /diffHistory/, "增量 diff");
});
