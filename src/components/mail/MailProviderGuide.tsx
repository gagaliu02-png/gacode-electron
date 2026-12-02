/**
 * components/mail/MailProviderGuide.tsx — 「授权码获取指引」图示 (T-186-emailfd)
 *
 * ⚠️ 规格 §1.2 硬要求: 「授权码获取指引: **每个邮箱一张说明图示**
 *    (很多人误用登录密码, 这是最大流失点)」。
 *
 * 本组件画的是**示意图** (不是官方截图) —— 理由见 mail-provider-steps.ts 的文件头。
 * 图示内容:
 *   1. 一张「设置面板」示意图: 标题栏是官网域名, 菜单路径 + 高亮的那一行
 *   2. 编号步骤 (点哪里 → 做什么)
 *   3. ⚠️ 高亮警告: 这里要填的是授权码, **不是登录密码**
 *   4. 「打开官方设置页」按钮 (真界面看这里)
 */

import { ExternalLinkIcon } from "../ui/Glyphs";
import { mailProviderGuide } from "./mail-provider-steps";

export interface MailProviderGuideProps {
  providerId: string;
  /** 官方设置页链接 (服务端下发; 空 ⇒ 不画按钮) */
  guideUrl?: string;
}

export function MailProviderGuide({ providerId, guideUrl }: MailProviderGuideProps) {
  const spec = mailProviderGuide(providerId);

  return (
    <div className="rounded-md bg-bg-sunken border border-border overflow-hidden">
      {/* ── 示意图: 假想的「设置面板」 ─────────────────────────────────── */}
      <div className="bg-bg-elevated px-4 py-3 border-b border-border">
        <div className="flex items-center gap-2 text-xs text-fg-muted">
          <span className="inline-block w-2 h-2 rounded-full bg-border-strong" />
          <span className="inline-block w-2 h-2 rounded-full bg-border-strong" />
          <span className="inline-block w-2 h-2 rounded-full bg-border-strong" />
          <span className="ml-1 truncate font-mono">{spec.site}</span>
          <span className="ml-auto shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-border/40 text-fg-subtle">
            示意图
          </span>
        </div>

        {/* 菜单路径 (面包屑) */}
        <div className="mt-3 flex flex-wrap items-center gap-1 text-xs text-fg-subtle">
          {spec.path.map((seg, i) => (
            <span key={`${seg}-${i}`} className="flex items-center gap-1">
              {i > 0 ? <span aria-hidden="true">›</span> : null}
              <span>{seg}</span>
            </span>
          ))}
        </div>

        {/* 面板里的行 —— 高亮那行是「要点的那个」 */}
        <div className="mt-2 rounded bg-bg-base border border-border divide-y divide-border">
          <div className="px-3 py-2 text-xs text-fg-muted">账号安全</div>
          <div className="px-3 py-2 text-xs text-fg-muted">回收站</div>
          <div className="px-3 py-2 text-xs text-brand bg-brand/10 flex items-center gap-2">
            <span aria-hidden="true">▸</span>
            <span className="font-medium">{spec.highlight}</span>
            <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-brand/20 text-brand">
              点这里
            </span>
          </div>
        </div>
      </div>

      {/* ── 编号步骤 ──────────────────────────────────────────────────── */}
      <ol className="px-4 py-3 space-y-2">
        {spec.steps.map((step, i) => (
          <li key={step.action} className="flex gap-3">
            <span
              aria-hidden="true"
              className="shrink-0 mt-0.5 w-5 h-5 rounded-full bg-brand/15 text-brand text-[11px] font-medium inline-flex items-center justify-center"
            >
              {i + 1}
            </span>
            <span className="min-w-0">
              <span className="block text-sm text-fg">{step.action}</span>
              {step.detail ? (
                <span className="block text-xs text-fg-muted mt-0.5">{step.detail}</span>
              ) : null}
            </span>
          </li>
        ))}
      </ol>

      {/* ── ⚠️ 最大流失点: 误用登录密码 ───────────────────────────────── */}
      <div className="px-4 pb-3">
        <div className="rounded border border-warning/40 bg-warning/10 px-3 py-2">
          <p className="text-xs text-warning leading-relaxed">⚠️ {spec.warn}</p>
        </div>
      </div>

      {/* ── 官方设置页 ────────────────────────────────────────────────── */}
      {guideUrl ? (
        <div className="px-4 pb-4">
          <a
            href={guideUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-brand hover:underline"
          >
            <ExternalLinkIcon size={14} strokeWidth={1.8} />
            打开官方设置页看真实界面
          </a>
        </div>
      ) : null}
    </div>
  );
}
