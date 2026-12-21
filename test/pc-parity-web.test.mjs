// [2026-11-02 · 批 G8] PC 端**对标安卓体验**（外观像 web）—— 4 条 bug 的回归断言
//
// ---------------------------------------------------------------------------
// gaga 2026-11-02 反馈的 4 条 PC 问题 + 各自的根因（都已定位到行）
// ---------------------------------------------------------------------------
//   bug1 抽屉里的 chat list 不刷新, 新建的 session 不出现, 要重新登才看得见
//        ⇒ 根因: PC 侧栏 ["chats"] 只靠 60 秒轮询; 而 ["chats"] 的失效刷新
//          **只挂在 auto-title 成功路径**上 (ChatDetail.tsx:2076) ⇒ 标题不需要
//          自动命名时**永远不刷新**。web 走的是「聚焦即重拉」(react-query 默认
//          staleTime 0 + refetchOnWindowFocus), 安卓是抽屉按需 refresh()。
//        ⇒ 修: 侧栏加 refetchOnWindowFocus; 终态帧后再补一次**延迟**刷新
//          (终态那一刻服务端还没落库, webhook 还要 ~1s —— 早刷新拉回的是旧列表)。
//
//   bug2 发送的消息不会立刻显示到页面上
//        ⇒ 根因: PC **没有乐观上屏** —— 消息要等服务端 history 回来才出现。
//          安卓的判据是 sendInternal **立刻写 user 行**(REPLACE), web 是先插临时 user 行。
//        ⇒ 修: pendingUserMsg —— 发送即插本地 user 行; 服务端那一行到了自动撤掉。
//
//   bug3 一直在让我重试
//        ⇒ 根因: 与 web「输入框锁死」**同一个根因**(ACK 死等): 服务端 v2 终态帧
//          广播完不关流, 等 client 的 ACK_DONE 才 close; 而 ACK 只在 finally 里发
//          (= 响应结束之后) ⇒ 互等 ⇒ PC 的 watchdog(60s 无事件) 掐流重连 ⇒ 这轮
//          已结束、重连接不上 ⇒ 判错误 ⇒ 弹重试条。
//        ⇒ 修: 见到轮次终态帧就**立刻**发 ACK_DONE (闸口保证只发一次)。
//
//   bug4 工具调用信息浮在气泡**外面** (截图里 weather / weather 完成 两块在答案气泡上方)
//        ⇒ 根因: PC 的 MessageBubble 是**自写**的另一套 (748 行 vs web 656),
//          富事件渲染在气泡容器**外面**; web/安卓都在气泡**里面**。
//        ⇒ 修: 富事件挪进气泡容器内部 (对齐 web MessageBubble.tsx:451 / 安卓 events 参数)。
//
// 运行: node --test test/pc-parity-web.test.mjs   (完全离线: 不连网、不渲染 React)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const CHAT_STREAM = "src/lib/chat-stream.ts";
const BUBBLE = "src/components/chat/MessageBubble.tsx";
const DETAIL = "src/routes/ChatDetail.tsx";
// ★ [T-175] 折叠区（富事件的最终渲染者）。
const TIMELINE = "src/components/chat/ExecutionTimeline.tsx";
const SHELL = "src/components/layout/AppShell.tsx";

/**
 * 按**节点类型**精确抠取 (不是「第一个包含 needle 的大块」—— 那会把别处的
 * 同名调用一起兜进来, 断言看着过、变异打不红)。
 */
function makeSource(fileName) {
  const src = repoSrc(fileName);
  const sf = ts.createSourceFile(
    fileName,
    src,
    ts.ScriptTarget.ES2022,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  return { src, sf };
}

/** 条件文本**恰好**等于 condText 的那个 if 语句的 then 块。 */
function extractIfThenByCond({ src, sf }, condText) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isIfStatement(node)) {
      const cond = node.expression ?? node.condition;
      if (cond) {
        const text = src.slice(cond.getStart(sf), cond.end).replace(/\s+/g, " ");
        if (text === condText && node.thenStatement) {
          found = src.slice(node.thenStatement.getStart(sf), node.thenStatement.end);
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** className 属性里含 cls 的那个 JSX 元素（含其子树）。 */
function extractJsxByClassName({ src, sf }, cls) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isJsxElement(node)) {
      const attrs = node.openingElement.attributes;
      // ⚠️ NodeArray 在这个 TS 版本上不是真 Array ⇒ 用下标遍历 (for..of 会抛
      //    "attrs is not iterable")。
      for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i];
        if (!ts.isJsxAttribute(a)) continue;
        if (a.name.text !== "className") continue;
        const t = a.initializer ? src.slice(a.initializer.getStart(sf), a.initializer.end) : "";
        if (t.includes(cls)) {
          found = src.slice(node.getStart(sf), node.end);
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/**
 * ★ [T-405-pc] 抽出某个具名函数/组件的**函数体**文本（按 AST 找，不是字符串截断）。
 *   用途：断言「工具卡由哪个组件渲染」—— 组件在模块顶层定义，
 *   源码行号判据（缩进）看不出「它被谁调用」⇒ 这里查函数体本身。
 */
function extractFnBody(src, fnName) {
  const sf = ts.createSourceFile(
    "x.tsx",
    src,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TSX,
  );
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name &&
      node.name.text === fnName &&
      node.body
    ) {
      found = src.slice(node.body.getStart(sf), node.body.end);
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** 含 needle 的**对象字面量**（如 useQuery 的参数对象）。 */
function extractObjectLiteral({ src, sf }, needle) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isObjectLiteralExpression(node)) {
      const text = src.slice(node.getStart(sf), node.end);
      if (text.includes(needle)) {
        found = text;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return found;
}

// ---------------------------------------------------------------------------
// GC-G8-1 (bug3): ACK_DONE 见到终态帧就发, 且只发一次
// ---------------------------------------------------------------------------
test("GC-G8-1 见到轮次终态帧就立刻发 ACK_DONE (不等流结束) + 只发一次", () => {
  const src = repoSrc(CHAT_STREAM);

  // ① 累加器: 必须有「只发一次」闸口 + aborted/sawCancel 两个守卫
  const senderIdx = src.indexOf("const sendAckDoneOnce = () => {");
  assert.ok(senderIdx > 0, "抠不到 ACK 发送器 (sendAckDoneOnce)");
  const sender = src.slice(senderIdx, src.indexOf("};", senderIdx) + 2);
  assert.ok(
    /if \(ackDoneSent\) return;/.test(sender),
    "★ ACK 必须有「只发一次」闸口 (终态帧那一路 + finally 兜底不重复发)"
  );
  assert.ok(
    /ac\.signal\.aborted/.test(sender),
    "★ 用户中止时不许发 ACK_DONE (那是 USER_STOP 的事)"
  );
  assert.ok(
    /sawCancel/.test(sender),
    "★ 收到过取消帧时不许发 ACK_DONE"
  );
  assert.ok(
    /sendCancelDelete\(opts\.sessionId, "ACK_DONE"\)/.test(sender),
    "★ ACK_DONE 必须真的发出去"
  );

  // ② 终态帧分支: 必须调用那个发送器 (而不是只在 finally 里发)
  const terminalBranch = extractIfThenByCond(makeSource(CHAT_STREAM), "isTerminalDone(chunk)");
  assert.ok(terminalBranch, "抠不到「见到轮次终态帧」的分支");
  assert.ok(
    /sendAckDoneOnce\(\)/.test(terminalBranch),
    "★ 见到轮次终态帧就**立刻** ACK —— 否则与服务端互等 (服务端等 ACK 才关流)" +
      "⇒ PC 的 watchdog 掐流重连 ⇒ 这轮已结束、重连接不上 ⇒ 一直弹重试条 (bug3)"
  );

  // ③ finally 的兜底必须走同一个闸口 (不能直接再发一次)
  //   ⚠️ 锚在 "watchdog.disarm()" 上 —— 这个文件里不止一个 `} finally {`
  const finallyIdx = src.indexOf("watchdog.disarm();");
  assert.ok(finallyIdx > 0, "抠不到读流的 finally 块 (watchdog.disarm)");
  const finallyBlock = src.slice(finallyIdx, finallyIdx + 1200);
  assert.ok(
    /sendAckDoneOnce\(\)/.test(finallyBlock),
    "★ finally 的兜底路径要走同一个闸口 (否则 ACK 会发两次)"
  );
});

// ---------------------------------------------------------------------------
// GC-G8-2 (bug4): 富事件渲染在气泡**容器内部**
// ---------------------------------------------------------------------------
test("GC-G8-2 富事件气泡在 assistant 气泡容器内部 (对标 web / 安卓)", () => {
  const src = repoSrc(BUBBLE);
  const lines = src.split(/\r?\n/);
  const indentOf = (l) => (l.match(/^\s*/) || [""])[0].length;

  // ★ [T-405-pc · 2026-12-19] assistant 正文容器 = **去气泡**的裸文本容器
  //   （透明背景 + 无圆角 + 全宽，对齐安卓 T-309-ui「AI 回复去 Surface 气泡」）。
  //   旧的「风格 A」浅底卡片（bg-bg-sunken + rounded-[20px]）已撤 ⇒ 锚点换成
  //   data-testid="assistant-body"（语义判据仍是「assistant 正文容器的 className」）。
  const bubbleLine = lines.findIndex((l) =>
    l.includes('data-testid="assistant-body"'),
  );
  assert.ok(bubbleLine >= 0, "抠不到 assistant 正文容器 (data-testid=assistant-body)");
  const bubbleIndent = indentOf(lines[bubbleLine]);
  const bubbleClass =
    lines.slice(bubbleLine, bubbleLine + 6).find((l) => l.includes("className=")) ??
    "";
  assert.ok(
    !bubbleClass.includes("bg-bg-sunken"),
    "★ assistant 正文不许有气泡底色（T-405-pc 去气泡契约）",
  );
  assert.ok(
    !/rounded-\[/.test(bubbleClass),
    "★ assistant 正文不许有圆角（T-405-pc 去气泡契约）",
  );
  assert.ok(
    bubbleClass.includes("w-full"),
    "★ assistant 正文仍是全宽裸文本（T-405-pc 去气泡契约）",
  );
  // ★ user 气泡保留（只有用户消息有气泡）—— 判据锚点是 user 容器的 className。
  assert.ok(
    /rounded-\[16px\][^\n]*bg-primary/.test(src),
    "★ user 气泡仍保留 bg-primary 底色 + 圆角（只有用户消息有气泡）",
  );

  // ★ [T-175] 富事件的渲染位置有两种（都在容器**内部**）：
  //   ① 正常路径：`ExecutionTimeline`（折叠区）—— 它在容器内部渲染 `<RichEventBubble`；
  //   ② 兜底路径（有 richEvents 无 phases）：也改走 `ExecutionTimeline`。
  // ⇒ MessageBubble.tsx 里**不再直接**出现 `<RichEventBubble`。
  // ⇒ 判据改成：「富事件的最终渲染者 ExecutionTimeline 必须被 MessageBubble 引用，
  //      且它自己把 RichEventBubble 放在展开区里」。
  const evLines = lines
    .map((l, i) => ({ l, i }))
    .filter((x) => x.l.includes("<RichEventBubble"));
  if (evLines.length > 0) {
    // ★ [T-405-pc] 新形状：RichEventBubble 由**交错段视图**（StreamSegmentsView）渲染，
    //   而该视图挂在容器**内部** ⇒ 工具卡不许浮在答案气泡上方（老 bug4 的根因）。
    const segCallIdx = lines.findIndex((l) => l.includes("<StreamSegmentsView"));
    assert.ok(
      segCallIdx > bubbleLine && indentOf(lines[segCallIdx]) > bubbleIndent,
      "★ 交错视图必须渲染在正文容器**内部** —— 否则工具卡又浮在答案气泡上方 (bug4)",
    );
    // RichEventBubble 的真正渲染者在 StreamSegmentsView 组件体内。
    const segBody = extractFnBody(src, "StreamSegmentsView");
    assert.ok(
      segBody && segBody.includes("<RichEventBubble"),
      "★ 交错视图里必须渲染工具卡（RichEventBubble）",
    );
  } else {
    // ★ [T-175] 新形状：富事件收进折叠区（ExecutionTimeline）。
    assert.ok(
      src.includes("<ExecutionTimeline"),
      "★ 富事件必须收进 ExecutionTimeline 折叠区（gaga 2026-11-02 反馈 bug4 + " +
        "2026-11-27 反馈「思考/总结漏进正文」）",
    );
    // 兜底分支（有 richEvents 无 phases）也必须走折叠区，不许直接 map 渲染。
    assert.ok(
      !/hasRichEvents && !hasPhases[\s\S]{0,300}richEvents!\.map/.test(src),
      "★ 兜底分支也不许把富事件直接渲进正文 —— 那是「上下文思考/工具总结漏进气泡」的根因",
    );
    assert.ok(
      src.includes("richEventsToFallbackPhases"),
      "兜底分支必须转成 phases 交给 ExecutionTimeline",
    );
  }
  // ExecutionTimeline 自己把 RichEventBubble 放在展开区（默认折叠 ⇒ 不点开不渲染）。
  const tl = repoSrc(TIMELINE);
  assert.ok(
    tl.includes("<RichEventBubble"),
    "ExecutionTimeline 必须渲染 RichEventBubble（工具卡片本体）",
  );
  assert.ok(
    tl.includes("defaultExpanded = false"),
    "★ 折叠区默认收起 —— 用户要求「不点开就不加载」",
  );
});

// ---------------------------------------------------------------------------
// GC-G8-3 (bug2): 乐观上屏 —— 发送即插本地 user 行
// ---------------------------------------------------------------------------
test("GC-G8-3 发送即插本地 user 行 (乐观上屏, 对标安卓 sendInternal 立刻写 user 行)", () => {
  const src = repoSrc(DETAIL);

  // ① 有 pendingUserMsg 状态
  assert.ok(
    /const \[pendingUserMsg, setPendingUserMsg\] = useState</.test(src),
    "★ 要有 pendingUserMsg 状态 (乐观上屏那一行)"
  );

  // ② startStream 里立刻写入 (不等服务端 history)
  // ★ [PC-20261207-12] 窗口从 4000 放宽到 8000 —— 中间新增了「本轮锚点」
  //   （`turnUserAnchor` / `turnAssistantAnchor`）的注释与赋值。
  assert.ok(
    /const startStream = useCallback\([\s\S]{0,8000}?setPendingUserMsg\(\{/.test(src),
    "★ startStream 必须**立刻** setPendingUserMsg —— 否则发出去的消息要等服务端" +
      "history 回来才上屏 (bug2)"
  );

  // ③ messages 列表把它拼进去 (且服务端那一行到了就撤掉)
  const messagesMemo = src.slice(
    src.indexOf("const messages: ChatMessageModel[]"),
    src.indexOf("const messages: ChatMessageModel[]") + 6000,
  );
  assert.ok(messagesMemo.length > 100, "抠不到 messages 列表");
  assert.ok(
    /pendingUserMsg/.test(messagesMemo),
    "★ messages 列表必须把乐观上屏那一行拼进去",
  );
  // ★ [T-114 · 2026-11-23] 认亲判据提到**组件级**（messages 之前）——
  //   它要同时喂给「渲染层组 messages」和「认亲成功 ⇒ 冻结乐观行」那个 effect
  //   ⇒ 判据**只有一份**（不许两处漂移）⇒ 抠取范围要包含组件级那一块。
  // ★ [PC-阶段4 · 2026-12-07] 解构多了 historyHasSameAssistant（冻结行身份化撤除）
  //   ⇒ 锚点改成只认前半截，免得以后再加字段又要改断言。
  const adoptionAnchor = src.indexOf("const { baseWithoutSplitTurn, historyHasSameUser");
  const adoptionMemo = src.slice(adoptionAnchor, adoptionAnchor + 8000);
  assert.ok(
    adoptionMemo.length > 100,
    "抠不到组件级认亲判据（historyHasSameUser 的定义处）",
  );
  assert.ok(
    /pendingUserMsg/.test(messagesMemo),
    "★ messages 列表必须把乐观上屏那一行拼进去",
  );
  // ★ [T-040 · 2026-11-18] 判据从「同内容」升级为「**client_msg_id 精确**」+「内容兜底」。
  //   老判据（同内容）是**猜** ⇒ 用户问**两遍同一句**时, 服务端先回来的那一行会把乐观行
  //   **提前撤掉** ⇒ 用户自己那条话在屏幕上「闪一下就没了」。
  //   ⇒ 有 client_msg_id ⇒ **逐字相等**才是同一条（物理同一条, 不是「看着像」）。
  const adoptSrc = adoptionMemo + messagesMemo;
  // ★ [PC-阶段4] 身份判据搬进 mergeKeyOf 后，ChatDetail 不再直接读这个字段；
  //   判据本体（clientMsgId → cid: 身份）在 lib/optimistic-merge.ts 里断言。
  assert.ok(
    /mergeKeyOf\(pendingUserMsg\)/.test(adoptSrc) ||
      /pendingUserMsg\.clientMsgId/.test(adoptSrc),
    "★ 撤掉临时行要用 **身份精确匹配**（不是「同内容」猜）",
  );
  // ★ [PC-阶段4] 精确匹配**搬进了** `mergeKeyOf()`（三类身份统一判据）
  //   ⇒ 断言从「内联比对字符串」改成「走身份判据函数」, 语义不变（仍是逐字相等的身份）。
  assert.ok(
    /mergeKeyOf\(pendingUserMsg\)/.test(adoptSrc) && /mergeKeyOf\(m\)/.test(adoptSrc),
    "★ 精确匹配 = 用 mergeKeyOf 判身份逐字相等（判据在 lib/optimistic-merge.ts）",
  );
  assert.ok(
    /m\.content === pendingUserMsg\.content/.test(adoptSrc),
    "★ 老服务端 / 老数据（没有 client_msg_id）⇒ **原样落回**「同内容」判据（行为不变）",
  );
  // ★ [T-114] 判据**只有一份**（组件级那一份是唯一真值 ⇒ 渲染层与 effect 不会漂移）。
  // ★ [PC-阶段4] 判据已**搬进 lib**（`mergeKeyOf`）⇒ ChatDetail 里内联比对必须为 0
  //   （残留才是「两份判据」；判据本体只有 lib 那一份）。
  const clientIdCompares = src.match(/m\.clientMsgId === pendingUserMsg\.clientMsgId/g) || [];
  assert.equal(
    clientIdCompares.length,
    0,
    "★ 内联的 client_msg_id 比对必须已收进 mergeKeyOf（残留 = 两份判据会漂移）",
  );
  // ★ [T-114] 认亲成功后**冻结**乐观行 —— 否则它会被反复加回/撤掉 ⇒「闪一下就没了」。
  assert.ok(
    /pendingUserAdopted/.test(src),
    "★ 认亲成功后必须冻结乐观行（pendingUserAdopted）—— 不许反复加回",
  );
});

// ---------------------------------------------------------------------------
// GC-G8-4 (bug1): 会话列表「聚焦即刷新」+ 终态后延迟再刷一次
// ---------------------------------------------------------------------------
test("GC-G8-4 会话列表聚焦即刷新 + 终态后等服务端落库再刷一次", () => {
  // ① 侧栏 ["chats"]: 聚焦即重拉 (web Drawer.tsx 同款)
  const chatsQuery = extractObjectLiteral(makeSource(SHELL), 'queryKey: ["chats"]');
  assert.ok(chatsQuery, "抠不到侧栏的 [\"chats\"] query");
  assert.ok(
    /refetchOnWindowFocus: true/.test(chatsQuery),
    "★ 侧栏会话列表要「聚焦即刷新」(对标 web Drawer.tsx) —— 旧口径只有 60 秒轮询," +
      "新建的会话要等最多 60 秒才出现 (bug1)"
  );
  assert.ok(
    /staleTime: 0/.test(chatsQuery),
    "★ staleTime 必须是 0 (react-query 默认) —— 否则聚焦时看到的是 stale 缓存"
  );

  // ② 终态帧后补一次**延迟**刷新 (终态那一刻服务端还没落库)
  const terminalBranch = extractIfThenByCond(makeSource(DETAIL), "isTerminalDone(chunk)");
  assert.ok(terminalBranch, "抠不到终态帧分支");
  assert.ok(
    /setTimeout\([\s\S]{0,1200}invalidateQueries\(\{ queryKey: \["chats"\] \}\)/.test(terminalBranch),
    "★ 终态帧后要补一次**延迟**的 [\"chats\"] 刷新 —— 终态那一刻服务端还没落库" +
      "(webhook 还要 ~1s), 早刷新拉回来的是旧列表 (bug1)。T-416 期间新增了冻结行转正逻辑，" +
      "窗口放宽到 1200 字符；刷 chats 语义不变。"
  );
});
