/**
 * components/chat/MachineNoticeStrip.tsx — **机器回报信的渲染条**（T-288 · 2026-12-01）
 *
 * ============================================================================
 * 它解决什么
 * ============================================================================
 *
 *   用户反馈：「inbox 入口进来的消息，现在有很多不同的机器语言，但是渲染气泡统一都是
 *     Claude Code 的协作信息 XXX，这个渲染气泡需要根据不同来源进行渲染。」
 *
 *   ⇒ 服务端 T-287 起在 user 行 metadata 里写两个新键：
 *       · `notice_kind`  —— 机器可读的来源分类（七档枚举，含 T-300 的 `pc_question`）
 *       · `notice_label` —— 服务端写好的中文抬头
 *   ⇒ 端侧**只按 kind 选图标 / 配色**，**按 label 原样显示抬头**。
 *
 * ============================================================================
 * 契约 §4.2：端侧**一个字都不合成**
 * ============================================================================
 *
 *   抬头与副文本的内容**只能**来自服务端（`notice_label` / user 行正文）。
 *   端侧只做三件事：**选图标**、**决定显不显示副文本**、**决定能不能展开**。
 *
 *   ⛔ 本组件**没有**「按 kind 查文案」的兜底表 —— 曾经有，被删了（那是端侧合成文案）。
 *      服务端没给 `notice_label` 时，决策函数退回**裸机器信封**判据
 *      （那是从机器信封里解析出的类别标识，不是端侧编造的正文）。
 *
 * ============================================================================
 * 渲染形态（居中描边胶囊，不是用户气泡）
 * ============================================================================
 *
 *        ┌────────────────────────────────────┐
 *        │ 🤖 来自另一个 Cody 会话              │   ← 胶囊：图标 + 抬头
 *        │    （来自另一个 Cody 会话的消息）    │   ← 副文本（可选）
 *        └────────────────────────────────────┘
 *
 * ============================================================================
 * 老消息零回归
 * ============================================================================
 *
 *   老消息（没有 `notice_kind`）⇒ 走原有的裸信封 / 正文判据 ⇒ 渲染与改动前
 *   **逐字一致**（同一句正文、同一个居中浅条）—— 不突变。
 *   ⇒ 这条由 `test/machine-notice-render.test.mjs` 钉住。
 */

import { useState } from "react";
import { BoltIcon, ClockIcon, RobotIcon } from "../ui/Glyphs";
import {
  ICON_CLOCK,
  ICON_ROBOT,
  NOTICE_KIND_MY_CODY,
  NOTICE_KIND_OTHER_CODY_SESSION,
  planNotice,
} from "../../lib/machine-notice";

/**
 * MachineNoticeStrip —— 一条系统注记（机器回报信）的渲染条。
 *
 * ⚠️ 外层容器（`data-testid="system-notice"`）由**渲染分支的宿主**
 *   （`MessageBubble.tsx`）画 —— 那里才是「系统注记」这个语义的归属地，
 *   本组件只画胶囊本体。
 *
 * @param text        服务端写的那句正文（端侧**原样显示**，不加工）。
 * @param noticeKind  服务端给的来源分类（null = 老消息 ⇒ 走原有兜底）。
 * @param noticeLabel 服务端写好的抬头（null = 服务端没给 ⇒ 走裸信封判据）。
 */
export function MachineNoticeStrip({
  text,
  noticeKind,
  noticeLabel,
}: {
  text: string;
  noticeKind?: string | null;
  noticeLabel?: string | null;
}) {
  // ★ 渲染决策走纯函数（`lib/machine-notice.ts`）——
  //   「算出来的」与「画出来的」是**同一份决策** ⇒ 单测钉住的就是用户看到的。
  const plan = planNotice(text, noticeKind, noticeLabel);
  const [expanded, setExpanded] = useState(false);

  if (!plan.headline) return null;

  // ★ 图标：按来源分类选 ⇒ 不同来源一眼可辨。
  //   ⚠️ 老消息（无 kind）沿用原来的 ⚡ Bolt。
  const icon =
    plan.iconKind === ICON_ROBOT ? (
      <RobotIcon size={13} strokeWidth={2} />
    ) : plan.iconKind === ICON_CLOCK ? (
      <ClockIcon size={14} strokeWidth={1.6} />
    ) : (
      <BoltIcon size={13} strokeWidth={2} />
    );

  // ★ **配色**按来源分类（契约 §3 配色表）：
  //   · `my_cody`            ⇒ **品牌橙**（自己的 Cody，认得出是自己人）
  //   · `other_cody_session` ⇒ **紫灰**（别的 Cody 会话 —— 跟「我的」区分开）
  //   · 其余（含 `pc_question`）⇒ 蓝灰/弱化（次文字色）
  //
  // ⚠️ 紫灰用既有的 `cron` token（`#a78bfa`，web `globals.css:81` 同款）——
  //   ⛔ 不新增 tailwind token（PC AGENTS.md 红线：不动 package.json / 配置）。
  //
  // ★ [PC-20261207-09 · T-300] **判据必须按 kind 精确匹配，不能按 iconKind 分桶**：
  //   `pc_question` 的图标也是 🤖（跟 Cody 系一致），但它**不是 Cody 说的话** ——
  //   按 iconKind 分桶会让它继承紫灰 ⇒ 用户以为「另一个 Cody 会话来信了」。
  const accentClass =
    noticeKind === NOTICE_KIND_MY_CODY
      ? "text-brand" // 我的 Cody ⇒ 品牌橙
      : noticeKind === NOTICE_KIND_OTHER_CODY_SESSION
        ? "text-cron" // 另一个 Cody 会话 ⇒ 紫灰
        : "text-fg-muted"; // 其余（claude_code / background_task / cron / machine_event / pc_question）⇒ 弱化（蓝灰）
  const bodyClass =
    noticeKind === NOTICE_KIND_MY_CODY
      ? "text-brand/80"
      : noticeKind === NOTICE_KIND_OTHER_CODY_SESSION
        ? "text-cron/80"
        : "text-fg-muted/85";

  return (
    <div className="flex flex-col items-center">
      <div
        className={[
          "max-w-[80%] rounded-xl border px-2.5 py-1.5 text-xs",
          "border-border bg-bg-sunken/60",
          accentClass,
        ].join(" ")}
      >
        <div className="flex items-center gap-1.5" data-testid="machine-notice-headline">
          <span className="inline-flex shrink-0 items-center justify-center" aria-hidden="true">
            {icon}
          </span>
          <span>{plan.headline}</span>
        </div>
        {/* ★ 副文本：服务端正文里**比抬头多出的信息**（如「非你本人、非授权」）
         *   ⇒ 显示出来（那是安全语义，丢了用户就不知道这条不是自己说的）。
         *   与抬头重复时 ⇒ 不显示（不啰嗦）。 */}
        {plan.body ? (
          <div className={["mt-1 text-[11px]", bodyClass].join(" ")} data-testid="machine-notice-body">
            {plan.body}
          </div>
        ) : null}
      </div>
      {plan.expandable ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-[11px] text-fg-subtle hover:text-fg-muted transition-colors duration-150"
          aria-expanded={expanded}
        >
          {expanded ? "收起详情" : "查看详情"}
        </button>
      ) : null}
      {plan.expandable && expanded && plan.detail ? (
        <div className="mt-1 max-w-[80%] rounded-lg border border-border bg-bg-sunken/40 px-2.5 py-2 text-[11px] whitespace-pre-wrap text-fg-muted">
          {plan.detail}
        </div>
      ) : null}
    </div>
  );
}
