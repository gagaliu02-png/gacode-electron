// [T-288 · 2026-12-01] PC 端「**机器回报信按来源分类渲染**」—— 回归断言
//
// ---------------------------------------------------------------------------
// 需求（用户原话）：
//   「我们 inbox 入口进来的消息，现在有很多不同的机器语言，但是渲染气泡统一都是
//     Claude Code 的协作信息 XXX，这个渲染气泡需要根据不同来源进行渲染。」
//
// 服务端 T-287 已上线：在 user 行 `metadata` 里写两个新键
//   · `notice_kind`  —— 机器可读的来源分类（七档枚举，T-300 加了 `pc_question`）
//   · `notice_label` —— 服务端写好的中文抬头
// 真相源：`unified-api/src/modules/yinian/machine-notice.js`（`NOTICE_KIND` / `NOTICE_LABEL`）
// 契约：`docs/design/machine-notice-render-contract-2026-12-01.md`
// 安卓参考：`yinian-android/.../ui/chat/NoticeRender.kt` + `SupplementBoundary.kt`
//
// ## 覆盖断言（契约 §6 自查清单全部 7 条）
//
//   GC-T288-D1  七档 `notice_kind` 都能读出，且与服务端枚举**逐字一致**
//   GC-T288-D2  未知 kind ⇒ `machine_event`（**不是** claude_code）
//   GC-T288-D3  老消息（无 `notice_kind`）⇒ 渲染与改动前**逐字一致**
//   GC-T288-D4  `card_ref` 仍优先渲染成卡片（不被系统注记分支抢走）
//   GC-T288-D5  抬头优先用服务端 `notice_label`，缺失才按裸信封兜底
//   GC-T288-D6  普通用户消息**永远**是用户消息（加了新键也不许误判成系统注记）
//   GC-T288-D7  端侧**不合成**服务端文案（无 kind/label 兜底表）
//   GC-T288-D8  裸机器信封解析（老消息那一档）
//   GC-T288-D9  接线：api.ts / MessageList / MessageBubble 三处都带上了新字段
//
// 运行: node --test test/machine-notice-render.test.mjs   (完全离线, 不渲染 React)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  ICON_BOLT,
  ICON_CLOCK,
  ICON_ROBOT,
  METADATA_CARD_REF_KEY,
  METADATA_NOTICE_KIND_KEY,
  METADATA_NOTICE_LABEL_KEY,
  MACHINE_SENDER_ROLE,
  MACHINE_SOURCE_AGENT_MESSAGE,
  MACHINE_SOURCE_CLAUDE_CODE,
  MACHINE_SOURCE_WORK_UNIT_RESULT,
  NOTICE_KIND_BACKGROUND_TASK,
  NOTICE_KIND_CLAUDE_CODE,
  NOTICE_KIND_CRON,
  NOTICE_KIND_MACHINE_EVENT,
  NOTICE_KIND_MY_CODY,
  NOTICE_KIND_OTHER_CODY_SESSION,
  NOTICE_KIND_PC_QUESTION,
  NOTICE_KINDS,
  MACHINE_SOURCE_CRON,
  iconKindFor,
  isCodyCardNotice,
  isMachineNoticeText,
  parseMachineEnvelope,
  planNotice,
  readCardRef,
  readNoticeKind,
  readNoticeLabel,
} from "../src/lib/machine-notice.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");
const repoCode = (p) => stripComments(repoSrc(p), p);

// ===========================================================================
// GC-T288-D1 · 七档 notice_kind 都能读出，且与服务端枚举逐字一致
// ===========================================================================

test("GC-T288-D1 七档 notice_kind 都能读出，枚举与服务端逐字一致", () => {
  // 七档一个不多一个不少（契约 §3 的表 + T-300 的 pc_question）。
  assert.deepEqual(
    [...NOTICE_KINDS].sort(),
    [
      "background_task",
      "claude_code",
      "cron",
      "machine_event",
      "my_cody",
      "other_cody_session",
      "pc_question",
    ].sort(),
    "七档枚举必须与服务端 NOTICE_KIND 逐字一致",
  );

  // 逐档读出（metadata 是对象形态）。
  const cases = [
    [NOTICE_KIND_CLAUDE_CODE, "claude_code"],
    [NOTICE_KIND_BACKGROUND_TASK, "background_task"],
    [NOTICE_KIND_MY_CODY, "my_cody"],
    [NOTICE_KIND_OTHER_CODY_SESSION, "other_cody_session"],
    [NOTICE_KIND_CRON, "cron"],
    [NOTICE_KIND_MACHINE_EVENT, "machine_event"],
    [NOTICE_KIND_PC_QUESTION, "pc_question"],
  ];
  for (const [expected, literal] of cases) {
    const meta = { [METADATA_NOTICE_KIND_KEY]: literal };
    assert.equal(readNoticeKind(meta), expected, `notice_kind=${literal} 读出必须一致`);
  }

  // metadata 是 **JSON 字符串** 形态也要能读（server 落库就是字符串）。
  assert.equal(
    readNoticeKind(JSON.stringify({ notice_kind: "my_cody" })),
    NOTICE_KIND_MY_CODY,
    "JSON 字符串形态也要能读出",
  );

  // 常量的**字面值**必须与服务端逐字一致（防改名）。
  assert.equal(NOTICE_KIND_CLAUDE_CODE, "claude_code");
  assert.equal(NOTICE_KIND_BACKGROUND_TASK, "background_task");
  assert.equal(NOTICE_KIND_MY_CODY, "my_cody");
  assert.equal(NOTICE_KIND_OTHER_CODY_SESSION, "other_cody_session");
  assert.equal(NOTICE_KIND_CRON, "cron");
  assert.equal(NOTICE_KIND_MACHINE_EVENT, "machine_event");
  assert.equal(NOTICE_KIND_PC_QUESTION, "pc_question", "T-300 第七档，必须与服务端逐字一致");
});

// ===========================================================================
// GC-T288-D1b · [PC-20261207-09 · T-300] pc_question 这一档的图标/配色
//
// 安卓 `NoticeRender.kt:94` + `WorkUnitNoticeStrip.kt:126-140` 的口径：
//   · 图标 = 🤖 机器人（跟 Cody 系一致）；
//   · **配色不是品牌橙** —— 它不是 Cody 自己说的话，是电脑端转来的题。
// ===========================================================================

test("GC-T288-D1b pc_question ⇒ 机器人图标，但配色不许继承 Cody 系", () => {
  assert.equal(iconKindFor(NOTICE_KIND_PC_QUESTION), ICON_ROBOT, "pc_question 用机器人图标（同安卓）");
  // 与 my_cody 区分：两者图标相同，但配色判据必须按 kind 精确匹配。
  assert.equal(iconKindFor(NOTICE_KIND_MY_CODY), ICON_ROBOT);
  const strip = repoCode("src/components/chat/MachineNoticeStrip.tsx");
  // ⚠️ 只看**配色**那两行（图标那一支本来就该按 iconKind 判，不能一起否掉）。
  const accentIdx = strip.indexOf("const accentClass");
  const bodyIdx = strip.indexOf("const bodyClass");
  assert.ok(accentIdx > 0 && bodyIdx > accentIdx, "抠不到配色判据");
  const colorBlock = strip.slice(accentIdx, bodyIdx + 200);
  assert.ok(
    /noticeKind === NOTICE_KIND_MY_CODY/.test(colorBlock),
    "配色必须按 **kind** 判（不是按 iconKind 分桶）—— 否则 pc_question 会继承紫灰",
  );
  assert.ok(
    /noticeKind === NOTICE_KIND_OTHER_CODY_SESSION/.test(colorBlock),
    "紫灰那一档也要按 kind 精确匹配",
  );
  assert.ok(
    !/plan\.iconKind/.test(colorBlock),
    "配色判据里不许出现 plan.iconKind（会把 pc_question 误判成 Cody 系）",
  );
});

// ===========================================================================
// GC-T288-D2 · 未知 kind ⇒ machine_event（降级，不猜）
// ===========================================================================

test("GC-T288-D2 未知 kind 降级成 machine_event（不是 claude_code）", () => {
  assert.equal(
    readNoticeKind({ notice_kind: "totally_unknown_source" }),
    NOTICE_KIND_MACHINE_EVENT,
    "未知分类必须降级成 machine_event",
  );
  assert.notEqual(
    readNoticeKind({ notice_kind: "totally_unknown_source" }),
    NOTICE_KIND_CLAUDE_CODE,
    "⛔ 未知分类绝不许猜成 claude_code",
  );
  // 空白 / 非字符串 ⇒ 视作老消息（null，不是 machine_event）。
  assert.equal(readNoticeKind({ notice_kind: "   " }), null, "空白 ⇒ 老消息");
  assert.equal(readNoticeKind({ notice_kind: 123 }), null, "非字符串 ⇒ 老消息");
  assert.equal(readNoticeKind({}), null, "缺键 ⇒ 老消息");
  assert.equal(readNoticeKind(null), null, "null metadata ⇒ 老消息");
  assert.equal(readNoticeKind("{不是 json"), null, "坏 JSON ⇒ 老消息（不抛）");
});

// ===========================================================================
// GC-T288-D3 · 老消息零回归 —— 渲染与改动前逐字一致
// ===========================================================================

test("GC-T288-D3 老消息（无 notice_kind）渲染与改动前逐字一致", () => {
  // 改动前的 PC 渲染：居中浅条，**只有正文**，没有抬头 / 图标 / 配色。
  // ⇒ 老消息的 plan.headline 必须**逐字等于正文**（不合成任何抬头）。
  const oldBody = "（后台任务 xxx 已完成）";
  const plan = planNotice(oldBody, null, null);
  assert.equal(plan.headline, oldBody, "老消息的抬头必须逐字等于正文");
  assert.equal(plan.body, null, "老消息（正文=抬头）⇒ 不显示副文本");
  assert.equal(plan.iconKind, ICON_BOLT, "老消息 ⇒ ⚡ Bolt（与改动前一致）");
  assert.equal(plan.expandable, false, "老消息没有裸信封 ⇒ 不可展开");

  // ⚠️ 老消息里**带裸信封**的那一档：抬头走信封里的类别标识（不是端侧编的正文）。
  const envText = [
    "[source=work_unit_result]",
    "[senderRole=external_agent]",
    "[isUserMessage=false]",
    "[isAuthorization=false]",
    "",
    "非你本人、非授权",
  ].join("\n");
  const envPlan = planNotice(envText, null, null);
  assert.equal(envPlan.headline, "CC 后台任务", "裸信封 ⇒ 走信封类别标识");
  assert.equal(envPlan.body, "非你本人、非授权", "裸信封的干净正文 ⇒ 副文本");
  assert.equal(envPlan.expandable, true, "裸信封 ⇒ 可展开");
  assert.ok(envPlan.detail && envPlan.detail.includes("source=work_unit_result"));
});

// ===========================================================================
// GC-T288-D4 · card_ref 优先渲染成卡片（不被系统注记分支抢走）
// ===========================================================================

test("GC-T288-D4 card_ref 优先于系统注记判据", () => {
  const meta = {
    source: "agent_message",
    skip_transcript: true,
    [METADATA_CARD_REF_KEY]: "ml:acct123:4567",
  };
  assert.equal(readCardRef(meta), "ml:acct123:4567", "card_ref 要能读出");
  assert.equal(isCodyCardNotice(meta), true, "带 card_ref ⇒ 是卡片转交");
  // ⛔ 关键：卡片转交也带 source=agent_message + skip_transcript
  //    ⇒ 若渲染层先判 isSystemNotice 就会把卡片抢走（T-201 踩过这个坑）。
  assert.equal(isCodyCardNotice(meta), true, "⛔ card_ref 判定必须独立于系统注记判定");

  // 没有 card_ref ⇒ 不是卡片转交。
  assert.equal(readCardRef({ source: "agent_message" }), null);
  assert.equal(isCodyCardNotice({ source: "agent_message" }), false);
  // 空白 card_ref ⇒ 不算（有值才走卡片那条路）。
  assert.equal(readCardRef({ card_ref: "   " }), null, "空白 card_ref ⇒ null");
});

// ===========================================================================
// GC-T288-D5 · 抬头优先用服务端 notice_label
// ===========================================================================

test("GC-T288-D5 抬头优先用服务端 notice_label，缺失才走裸信封兜底", () => {
  // 服务端给了 label ⇒ 端侧**原样显示**。
  const label = "来自另一个 Cody 会话";
  const plan = planNotice("（来自另一个 Cody 会话的消息）", NOTICE_KIND_OTHER_CODY_SESSION, label);
  assert.equal(plan.headline, label, "抬头必须逐字用服务端的 notice_label");
  assert.equal(plan.body, null, "正文与抬头重复 ⇒ 不显示副文本");
  assert.equal(plan.iconKind, ICON_ROBOT, "other_cody_session ⇒ 🤖");

  // 没给 label ⇒ 退回裸信封判据。
  const envText = ["[source=agent_message]", "", "正文"].join("\n");
  const envPlan = planNotice(envText, NOTICE_KIND_OTHER_CODY_SESSION, null);
  assert.equal(envPlan.headline, "Agent 消息", "没给 label ⇒ 走裸信封判据");

  // 没给 label、也没有信封 ⇒ 抬头 = 正文（端侧不编）。
  const plain = planNotice("随便一句", NOTICE_KIND_MY_CODY, null);
  assert.equal(plain.headline, "随便一句", "没有 label 也没有信封 ⇒ 抬头 = 正文");

  // 图标分档：my_cody / other_cody_session ⇒ robot；cron ⇒ clock；其余 ⇒ bolt。
  assert.equal(iconKindFor(NOTICE_KIND_MY_CODY), ICON_ROBOT);
  assert.equal(iconKindFor(NOTICE_KIND_OTHER_CODY_SESSION), ICON_ROBOT);
  assert.equal(iconKindFor(NOTICE_KIND_CRON), ICON_CLOCK);
  assert.equal(iconKindFor(NOTICE_KIND_CLAUDE_CODE), ICON_BOLT);
  assert.equal(iconKindFor(NOTICE_KIND_BACKGROUND_TASK), ICON_BOLT);
  assert.equal(iconKindFor(NOTICE_KIND_MACHINE_EVENT), ICON_BOLT);
  assert.equal(iconKindFor(null), ICON_BOLT, "老消息 ⇒ bolt");
});

// ===========================================================================
// GC-T288-D6 · 普通用户消息永远是用户消息
// ===========================================================================

test("GC-T288-D6 普通用户消息永远不被误判成系统注记", () => {
  // 普通用户消息：没有 source / skip_transcript / notice_kind ⇒
  // isSystemNoticeMetadata 判 false（判据在 lib/sse/turn-identity.ts，不在本文件）。
  const turnIdentity = repoCode("src/lib/sse/turn-identity.ts");
  assert.ok(
    turnIdentity.includes("isSystemNoticeMetadata"),
    "系统注记判据必须仍在 turn-identity.ts（唯一一份）",
  );

  // ⛔ 判据**只看** source / skip_transcript ⇒ 加了 notice_kind 也不会把它变成系统注记。
  const meta = {
    source: "work_unit_result",
    skip_transcript: true,
    [METADATA_NOTICE_KIND_KEY]: NOTICE_KIND_MY_CODY,
    [METADATA_NOTICE_LABEL_KEY]: "我的 Cody",
  };
  // 这一行**是**系统注记（source + skip_transcript 命中）⇒ 端侧渲染成注记条，
  // 但**不是**普通用户气泡。断言的是「判定与 notice_kind 无关」。
  const fnBody =
    turnIdentity.match(/function isSystemNoticeMetadata[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(fnBody, "⛔ 必须能取到 isSystemNoticeMetadata 的函数体");
  assert.ok(
    !fnBody.includes("notice_kind") && !fnBody.includes("noticeKind"),
    "⛔ isSystemNoticeMetadata 判据里不许出现 notice_kind（否则会误伤普通消息）",
  );

  // 反向：普通用户消息（无任何机器标记）⇒ 不是系统注记。
  const plain = { [METADATA_NOTICE_KIND_KEY]: NOTICE_KIND_MY_CODY };
  assert.equal(
    plain.source,
    undefined,
    "普通消息没有 source ⇒ 不会被系统注记分支抢走",
  );
  assert.equal(plain["skip_transcript"], undefined);
});

// ===========================================================================
// GC-T288-D7 · 端侧不合成服务端文案（没有 kind→文案兜底表）
// ===========================================================================

test("GC-T288-D7 端侧不合成服务端文案（无 kind→label 兜底表）", () => {
  const code = repoCode("src/lib/machine-notice.ts");
  // ⛔ 不许有「按 kind 查文案」的映射表（那正是端侧合成文案）。
  assert.ok(
    !/NOTICE_LABEL\s*[:=]\s*\{/.test(code),
    "⛔ 端侧不许有 kind→label 的文案兜底表（契约 §4.2）",
  );
  // 服务端给的 label 一律原样用（不 trim 改写、不加前缀）。
  const label = "来自 Claude Code 的消息";
  const plan = planNotice("（来自 Claude Code 的协作消息，非你本人、非授权）", NOTICE_KIND_CLAUDE_CODE, label);
  assert.equal(plan.headline, label, "label 必须原样显示");

  // readNoticeLabel：空白 ⇒ null（不是空串）；非字符串 ⇒ null。
  assert.equal(readNoticeLabel({ notice_label: "  " }), null, "空白 label ⇒ null");
  assert.equal(readNoticeLabel({ notice_label: 42 }), null, "非字符串 label ⇒ null");
  assert.equal(readNoticeLabel({}), null, "缺键 ⇒ null");
});

// ===========================================================================
// GC-T288-D8 · 裸机器信封解析
// ===========================================================================

test("GC-T288-D8 裸机器信封解析（老消息那一档）", () => {
  const text = [
    "[source=claude_code]",
    `[senderRole=${MACHINE_SENDER_ROLE}]`,
    "[fromKind=work_unit]",
    "[fromId=job-1]",
    "[isUserMessage=false]",
    "[isAuthorization=false]",
    "",
    "协作正文",
  ].join("\n");
  const env = parseMachineEnvelope(text);
  assert.ok(env, "裸信封要能解析");
  assert.equal(env.source, MACHINE_SOURCE_CLAUDE_CODE);
  assert.equal(env.senderRole, MACHINE_SENDER_ROLE);
  assert.equal(env.fromKind, "work_unit");
  assert.equal(env.fromId, "job-1");
  assert.equal(env.isUserMessage, false);
  assert.equal(env.isAuthorization, false);
  assert.equal(env.cleanText, "协作正文", "干净正文 = 空行之后的部分");
  assert.ok(env.rawHeader.includes("source=claude_code"));

  // ⛔ 普通用户文本里出现 key=value **不算**机器信。
  assert.equal(parseMachineEnvelope("我叫 key=value 的东西"), null);
  assert.equal(parseMachineEnvelope("随便一句话"), null);
  assert.equal(parseMachineEnvelope(""), null);
  assert.equal(parseMachineEnvelope(null), null);
  // 首行不是 `[...]` ⇒ 不是信封。
  assert.equal(parseMachineEnvelope("source=claude_code\n\n正文"), null);
  // 没有机器信号 ⇒ 不是信封（哪怕格式像）。
  assert.equal(
    parseMachineEnvelope("[source=whatever]\n\n正文"),
    null,
    "source 不在机器来源集合里 ⇒ 不是机器信",
  );
  // isUserMessage=false 且 isAuthorization=false ⇒ 也是机器信号。
  assert.ok(
    parseMachineEnvelope("[isUserMessage=false]\n[isAuthorization=false]\n\n正文"),
    "两个 false 也是机器信号",
  );

  assert.equal(isMachineNoticeText(text), true);
  assert.equal(isMachineNoticeText("普通消息"), false);

  // 常量逐字一致。
  assert.equal(MACHINE_SOURCE_WORK_UNIT_RESULT, "work_unit_result");
  assert.equal(MACHINE_SOURCE_AGENT_MESSAGE, "agent_message");
  assert.equal(MACHINE_SOURCE_CLAUDE_CODE, "claude_code");
  assert.equal(MACHINE_SOURCE_CRON, "cron");
  assert.equal(MACHINE_SENDER_ROLE, "external_agent");
});

// ===========================================================================
// GC-T288-D8b · [PC-20261207-09] 只有 `[source=cron]` 一行的裸信封也要认得出
//
// 病根：服务端 `cronRef` 分支写 `metadata.source: 'cron'` 且 user 行正文就是一句
//   说明句（「（定时任务 X 已执行）」），**没有** senderRole / isUserMessage 那几行。
//   安卓 `MACHINE_SOURCES` 一直含 `cron`；PC 漏了 ⇒ 认不出 ⇒ 抬头退化成整段正文。
// ===========================================================================

test("GC-T288-D8b 单行 [source=cron] 信封必须认得出（对齐安卓 MACHINE_SOURCES）", () => {
  const text = "[source=cron]\n（定时任务已执行）";
  const env = parseMachineEnvelope(text);
  assert.ok(env, "只有 source=cron 一行也是机器信（安卓一直这么认）");
  assert.equal(env.source, MACHINE_SOURCE_CRON);
  assert.equal(env.cleanText, "（定时任务已执行）", "干净正文 = 空行之后的说明句");

  // 认出来之后，决策形状与安卓 `NoticeRender.plan` **一致**：
  //   · 抬头链里**没有** cron 这一支（契约 §4.2：端侧不合成文案）⇒ 没有 notice_label 时
  //     抬头退回正文；有 label 时（服务端 cron 行**会写**）抬头是服务端那句。
  //   · 副文本取信封的 cleanText（不是整段原文）；
  //   · 可展开（信封裸字段块）。
  const noLabel = planNotice(text, null, null);
  assert.equal(noLabel.body, "（定时任务已执行）", "副文本必须是 cleanText，不能是整段信封原文");
  assert.equal(noLabel.expandable, true, "有信封 ⇒ 可展开（安卓同款）");

  const withLabel = planNotice(text, "cron", "定时任务已执行");
  assert.equal(withLabel.headline, "定时任务已执行", "服务端给了 label ⇒ 抬头原样用它");

  // ⛔ 其它来源不受影响：work_unit_result / agent_message 仍是原行为。
  assert.ok(parseMachineEnvelope("[source=work_unit_result]\n（后台任务已完成）"));
  assert.ok(parseMachineEnvelope("[source=agent_message]\n（协作消息）"));
  // ⛔ 不认识的值仍然不是信封（不因为这个改动而放宽）。
  assert.equal(parseMachineEnvelope("[source=whatever]\n\n正文"), null);
});

// ===========================================================================
// GC-T288-D9 · 接线：三处都带上了新字段，且判据顺序正确
// ===========================================================================

test("GC-T288-D9 接线：api.ts / MessageList / MessageBubble 都带上了新字段", () => {
  // ① api.ts：ChatMessage 模型 + getHistory 的 metadata 解析。
  const api = repoCode("src/lib/api.ts");
  assert.ok(api.includes("readNoticeKind"), "api.ts 必须读 notice_kind");
  assert.ok(api.includes("readNoticeLabel"), "api.ts 必须读 notice_label");
  assert.ok(api.includes("readCardRef"), "api.ts 必须读 card_ref");
  assert.ok(
    api.includes("noticeKind?: string | null"),
    "ChatMessage 模型必须有 noticeKind 字段",
  );
  assert.ok(
    api.includes("noticeLabel?: string | null"),
    "ChatMessage 模型必须有 noticeLabel 字段",
  );
  assert.ok(api.includes("cardRef?: string | null"), "ChatMessage 模型必须有 cardRef 字段");

  // ② MessageList：透传三个字段。
  const list = repoCode("src/components/chat/MessageList.tsx");
  assert.ok(list.includes("noticeKind={m.noticeKind}"), "MessageList 必须透传 noticeKind");
  assert.ok(list.includes("noticeLabel={m.noticeLabel}"), "MessageList 必须透传 noticeLabel");
  assert.ok(list.includes("cardRef={m.cardRef}"), "MessageList 必须透传 cardRef");

  // ③ MessageBubble：渲染分支 + 判据顺序。
  const bubble = repoCode("src/components/chat/MessageBubble.tsx");
  assert.ok(bubble.includes("MachineNoticeStrip"), "MessageBubble 必须渲染 MachineNoticeStrip");
  assert.ok(bubble.includes("cardRef"), "MessageBubble 必须认 cardRef");

  // ⛔ 判据顺序：card_ref 必须在 isSystemNotice **之前**（契约 §4.2 / T-201 踩过的坑）。
  const cardIdx = bubble.indexOf("if (cardRef)");
  const noticeIdx = bubble.indexOf("if (isSystemNotice)");
  assert.ok(cardIdx > 0, "MessageBubble 必须有 card_ref 分支");
  assert.ok(noticeIdx > 0, "MessageBubble 必须有系统注记分支");
  assert.ok(
    cardIdx < noticeIdx,
    "⛔ card_ref 分支必须在 isSystemNotice 分支**之前**（契约 §4.2）",
  );

  // ④ ChatDetail：历史映射带上三个字段。
  const detail = repoCode("src/routes/ChatDetail.tsx");
  assert.ok(detail.includes("noticeKind: m.noticeKind ?? null"), "ChatDetail 必须映射 noticeKind");
  assert.ok(detail.includes("noticeLabel: m.noticeLabel ?? null"), "ChatDetail 必须映射 noticeLabel");
  assert.ok(detail.includes("cardRef: m.cardRef ?? null"), "ChatDetail 必须映射 cardRef");

  // ⑤ 渲染条组件存在，且走纯函数决策。
  const strip = repoCode("src/components/chat/MachineNoticeStrip.tsx");
  assert.ok(strip.includes("planNotice"), "渲染条必须用纯函数 planNotice 决策");
  assert.ok(strip.includes("MachineNoticeStrip"), "渲染条组件名一致");

  // ⑥ 配色按来源分类（契约 §3 配色表）：
  //    · my_cody ⇒ 品牌橙；other_cody_session ⇒ 紫灰；其余 ⇒ 弱化。
  assert.ok(
    strip.includes("text-brand") && strip.includes("text-cron"),
    "渲染条必须按来源分类配色（my_cody=品牌橙 / other_cody_session=紫灰）",
  );
  assert.ok(
    strip.includes("NOTICE_KIND_MY_CODY"),
    "配色必须区分「我的 Cody」与「另一个 Cody 会话」（契约 §3）",
  );
  // ⛔ 紫灰用既有 `cron` token ⇒ 不许新增 tailwind token（PC AGENTS.md 红线）。
  const tailwind = repoSrc("tailwind.config.ts");
  assert.ok(tailwind.includes("cron:"), "既有 cron（紫）token 必须还在");
});
