/**
 * components/cody/CodyDetailParts.tsx — Cody 详情页的**共用展示件**
 *
 * 抽出来是因为六个详情页共用同一套骨架（区块 / 指标行 / 三态占位）。
 * 纯展示，**零数据获取** —— 数据由 `routes/CodyDetail.tsx` 负责。
 *
 * ⚠️ 配色口径：
 *   · 品牌橙 (`brand`) **不能当成功色**（本项目 primary 深浅两套都是品牌橙）。
 *   · 涨跌按 **A 股惯例：涨=红、跌=绿**（安卓 `CodyDetailPages.kt` 同款）。
 */

import type { ReactNode } from "react";

/** 详情页外层容器（统一左右留白 + 顶部间距）。 */
export function CodyDetailContainer({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-full px-4 lg:px-8 py-6">
      <div className="max-w-3xl mx-auto space-y-4">{children}</div>
    </div>
  );
}

/** 一个区块（标题 + 内容）。 */
export function CodySection({
  title,
  children,
  right,
}: {
  title?: string;
  children: ReactNode;
  right?: ReactNode;
}) {
  return (
    <section className="rounded-md bg-bg-elevated p-4">
      {title ? (
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium text-fg-muted">{title}</h2>
          {right}
        </div>
      ) : null}
      <div className="space-y-2">{children}</div>
    </section>
  );
}

/** 区块里的一行「标签 → 值」。 */
export function CodyRow({
  label,
  value,
  tone,
}: {
  label: string;
  value: ReactNode;
  /** 值的高亮语义（默认普通色）。 */
  tone?: "success" | "danger" | "muted";
}) {
  const toneClass =
    tone === "success"
      ? "text-success"
      : tone === "danger"
        ? "text-danger"
        : tone === "muted"
          ? "text-fg-muted"
          : "text-fg";
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <span className="text-sm text-fg-muted shrink-0">{label}</span>
      <span className={`text-sm text-right min-w-0 truncate ${toneClass}`}>{value}</span>
    </div>
  );
}

/** 空态块（数据没来 / 没有内容）。 */
export function CodyEmpty({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: string | null;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-md bg-bg-elevated px-6 py-10 text-center">
      <p className="text-base text-fg">{title}</p>
      {subtitle ? (
        <p className="mt-2 text-sm text-fg-muted leading-relaxed">{subtitle}</p>
      ) : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

/**
 * 骨架占位（Loading 态）。
 *
 * ⚠️ 用**形状**而不是一行「加载中…」—— 安卓 T-232 C2 的结论：
 *   用户原话「加载挺满的」⇒ 空白/单行文字会让人觉得卡住；
 *   骨架把「马上就有内容」的形状先画出来，观感是「在填数据」而不是「卡了」。
 *   静态灰条（无动画）—— 动画会带来每帧重绘，首屏不值得。
 */
export function CodyDetailSkeleton({ lines = 4 }: { lines?: number }) {
  return (
    <div className="space-y-4" aria-label="加载中">
      <div className="rounded-md bg-bg-elevated p-4 space-y-3">
        <div className="h-5 w-1/3 rounded bg-muted animate-pulse" />
        <div className="h-3 w-1/4 rounded bg-muted animate-pulse" />
      </div>
      <div className="rounded-md bg-bg-elevated p-4 space-y-3">
        {Array.from({ length: lines }).map((_, i) => (
          <div
            key={i}
            className="h-3 rounded bg-muted animate-pulse"
            style={{ width: i === lines - 1 ? "55%" : "100%" }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * 详情页顶部（标题 + 副标题 + 可选右侧标签）。
 *
 * ⚠️ **返回按钮不在这儿** —— 走 AppShell 的顶栏返回键（PC 统一做法，
 *    详情页不要自己画返回，避免两处返回）。
 */
export function CodyDetailHeader({
  title,
  subtitle,
  badge,
}: {
  title: string;
  subtitle?: string | null;
  badge?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-xl font-medium truncate">{title}</h1>
        {subtitle ? (
          <p className="mt-1 text-xs text-fg-muted truncate">{subtitle}</p>
        ) : null}
      </div>
      {badge ? <div className="shrink-0">{badge}</div> : null}
    </div>
  );
}
