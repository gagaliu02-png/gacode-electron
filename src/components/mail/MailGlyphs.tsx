/**
 * components/mail/MailGlyphs.tsx — 邮箱域专用的内联 SVG 图标 (T-186-emailfd)
 *
 * ⚠️ 为什么**不**加进 components/ui/Glyphs.tsx:
 *   Glyphs.tsx 是全站共享图标登记册 (每个图标都有「path 逐字保留 / 尺寸不变」
 *   的抽取铁律), 往里加新图标需要走它的登记流程 (谁提的、原始实现在哪)。
 *   本轮只加一个信封图标, 单独放一个文件更干净, 也不碰共享文件 (少一处冲突面)。
 *
 * 图标形状: lucide `mail` (信封 + 折线封口), 20×20 / sw1.6 ——
 *   跟 ProfileMenuItem 里其它 20px 图标 (PackageOpenIcon / MessageSquareIcon)
 *   视觉重量一致。
 */

import type { GlyphProps } from "../ui/Glyphs";

/** lucide `mail` — 20×20 / sw1.6 */
export function MailIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}
