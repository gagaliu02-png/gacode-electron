/**
 * components/ui/Glyphs.tsx — 全站共享的内联 SVG 图标 (2026-10-26)
 *
 * 背景 (gaga 2026-10-22 铁律「组件意识: 禁止重复实现」):
 *   PC 仓没有 lucide-react (F-2), 所以图标全是手写内联 svg. 之前这些 svg
 *   散落在各组件文件里各写一份 (同一个 pin 写两遍、同一个 x 写两遍、同一个
 *   放大镜写两遍), 改一个形状要改 N 处.
 *   本文件把这些内联 svg 收成**具名导出**, 各组件改成 import 复用.
 *
 * ⚠️ 抽取铁律 (本文件存在的前提):
 *   1. **path 逐字保留** — 图形来自原实现, 一个字符都没改.
 *   2. **尺寸 / strokeWidth 一字不变** — 每个图标保留自己原始的默认
 *      width/height/strokeWidth (同名不同形的图标**不合并**, 见下表).
 *   3. **className 追加而非替换** — 原调用点传的 className 行为不变.
 *   4. **属性不增不减** — 原 svg 上没有 stroke 的 (如 MoreVertIcon) 这里也不加.
 *
 * 同名不同形 → 分开导出 (path / 尺寸 / stroke 都不同, 合并会改视觉):
 *   - `PinIcon`      侧栏置顶 (16px / sw2, lucide 新版 path)
 *   - `SearchIcon`   搜索按钮 (22px / sw1.6, 直线手柄)
 *   - `SearchFieldIcon` 输入框前缀放大镜 (16px / sw2, path 手柄)
 *   - `SearchBareIcon` 裸放大镜 (20px / sw2, className 原样透传)
 *   - `MoreVertIcon` 实心三点 (fill=currentColor)
 *   - `MoreIcon`     描边三点 (stroke=currentColor)
 *
 * 本文件只放**图形**, 不放业务逻辑; 调用方自己决定尺寸 / 颜色 / 布局.
 */

/** 所有图标的通用 props */
export interface GlyphProps {
  /** 追加到 svg 上的 className (原调用点怎么传就怎么传, 行为不变) */
  className?: string;
  /** 尺寸 (px) — 覆盖 svg 的 width/height, 默认 = 该图标原始值 */
  size?: number;
  /** 描边宽度 — 默认 = 该图标原始 strokeWidth */
  strokeWidth?: number;
}

// ════════════════════════════════════════════════════════════
// 侧栏 / 导航图标 (来源: components/layout/AppShell.tsx)
// ════════════════════════════════════════════════════════════

/** lucide `chevron-right` — 16×16 / sw2 */
export function ChevronRightIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["transition-transform duration-150", className].filter(Boolean).join(" ")}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

/** lucide `arrow-left` — 20×20 / sw1.6 */
export function ArrowLeftIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

/** lucide `bell` — 20×20 / sw2 */
export function BellIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

/** lucide `pin` (新版 path) — 16×16 / sw2 */
export function PinIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 17v5" />
      <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6H9v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
    </svg>
  );
}

/** lucide `pin-off` — 16×16 / sw2 */
export function PinOffIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 17v5" />
      <path d="M15 6H9v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h5" />
      <path d="M19 17h-5" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

/** lucide `book-open` — 20×20 / sw2 */
export function BookOpenIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 7v14" />
      <path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" />
    </svg>
  );
}

/** lucide `package-open` — 20×20 / sw2 */
export function PackageOpenIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 13v8a2 2 0 0 0 1.7 1l4.3-2.1a2 2 0 0 0 1-1.7V6a2 2 0 0 0-1-1.7l-4.3-2.1a2 2 0 0 0-2 0L7.4 4.3A2 2 0 0 0 6 6v8.3" />
      <path d="m12 13 4.3-2.1a2 2 0 0 1 2 0l2.7 1.4a2 2 0 0 1 1 1.7v4.4a2 2 0 0 1-1 1.7l-4.3 2.1a2 2 0 0 1-2 0l-4.3-2.1a2 2 0 0 1-1-1.7V16a2 2 0 0 1 1-1.7z" />
    </svg>
  );
}

/** lucide `package` — 20×20 / sw2 */
export function PackageIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" />
      <path d="M12 22V12" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 12v-9" />
    </svg>
  );
}

/** lucide `globe` — 20×20 / sw2 */
export function GlobeIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </svg>
  );
}

/** lucide `user` — 20×20 / sw2 */
export function UserIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

/** lucide `clock` — 14×14 / sw1.6 */
export function ClockIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

/**
 * ⚠️ `ChatBubbleIcon` 已删除 (2026-10-27) —— 侧栏对话条目的行首气泡图标是
 *   PC 独有、web 没有 (web ChatItem 第一列直接是标题) ⇒ 按「PC 有 web 没有的
 *   直接删」口径随 A4-D3-01 一起移除, 本导出随之成为死代码, 一并清掉。
 *   (同形不同规格的 `MessageSquarePlusIcon` 也已于 2026-11-12 随「对话列表页」
 *    下线一并删除 —— 全仓无引用。)
 */

/** lucide `log-out` — 14×14 / sw1.6 */
export function LogoutIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" y1="12" x2="9" y2="12" />
    </svg>
  );
}

// ★ [2026-11-12] 原「对话列表页图标」区 (来源: routes/ChatList.tsx) **整段删除** ——
//   「对话列表页」已下线, `PinRowIcon` 随之成为死代码。
//   (同段还有 `MessageSquarePlusIcon`, 也一并删掉 —— 全仓无引用。)

/** 三点菜单 (实心点, fill=currentColor, **无 stroke**) — 14×14 */
export function MoreVertIcon({ className, size = 14 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <circle cx="12" cy="5" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="12" cy="19" r="1.4" />
    </svg>
  );
}

/** lucide `pencil` — 14×14 / sw1.6 */
export function PencilIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
    </svg>
  );
}

/**
 * lucide `trash-2` — 16×16 / sw2
 *
 * 2026-10-26 (图标形状对齐 web): path 换成 lucide-react v0.407.0
 * `dist/esm/icons/trash-2.js` 的真值 (逐字):
 *   `M3 6h18` / `M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6` /
 *   `M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2` + 两条竖线 (`10 11→10 17` / `14 11→14 17`)。
 * ⚠️ 改前是**旧版** lucide path (polyline `3 6 5 6 21 6` + `M19 6l-1 14a2 2 0 0 1-2 2H8…`),
 *    桶身/提手形状跟 web 的 lucide `Trash2` 不一致 ⇒ 6 个调用点一起对齐
 *    (web 调用点: `app/(main)/profile/page.tsx:264` / `library/page.tsx:1150` /
 *     `library/[id]/page.tsx:293` / `chat/page.tsx:220` / `deliveries/page.tsx:708` /
 *     `deliveries/[id]/page.tsx:491`)。
 */
export function TrashIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
      <line x1="10" x2="10" y1="11" y2="17" />
      <line x1="14" x2="14" y1="11" y2="17" />
    </svg>
  );
}

/**
 * lucide `eraser` — 16×16 / sw1.6
 *
 * ★ [批 G19 · 2026-11-12] 新增 —— 浏览器工具栏「清除缓存」按钮。
 *   path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/eraser.js`:
 *   · `m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21`
 *   · `M22 21H7`
 *   · `m5 11 9 9`
 */
export function EraserIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </svg>
  );
}

/** lucide `x` — 20×20 / sw2 (关闭 / 退出多选 / 关闭错误提示) */
export function CloseIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

/** lucide `check-check` — 16×16 / sw2 */
export function CheckCheckIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6 7 17l-5-5" />
      <path d="m22 10-7.5 7.5L13 16" />
    </svg>
  );
}

/** lucide `search` (直线手柄) — 22×22 / sw1.6 (对话列表顶部搜索按钮) */
export function SearchIcon({ className, size = 22, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 对话详情页图标 (来源: routes/ChatDetail.tsx)
// ════════════════════════════════════════════════════════════

/** 三点菜单 (描边点, stroke=currentColor) — 16×16 / sw1.6 (与 MoreVertIcon 不同形) */
export function MoreIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="5" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="12" cy="19" r="1.4" />
    </svg>
  );
}

/** lucide `plus` — 20×20 / sw2 */
export function PlusIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 流式错误 banner 图标 (来源: components/chat/StreamingErrorBanner.tsx)
// ════════════════════════════════════════════════════════════

/** lucide `circle-alert` — 16×16 / sw2 */
export function AlertCircleIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-4 h-4 shrink-0", className].filter(Boolean).join(" ")}
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

/** lucide `rotate-cw` — 12×12 / sw2 */
export function RotateCwIcon({ className, size = 12, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 审批 banner 图标 (来源: components/chat/ApprovalBanner.tsx)
// ════════════════════════════════════════════════════════════

/** lucide `triangle-alert` — 20×20 / sw2 */
export function AlertTriangleIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// Home 域图标 (来源: components/home/LibraryPicker.tsx + EmojiPicker.tsx)
// ════════════════════════════════════════════════════════════

/** lucide `search` (path 手柄) — 16×16 / sw2 (输入框前缀) */
export function SearchFieldIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-fg-muted", className].filter(Boolean).join(" ")}
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

/** lucide `check` (粗) — 14×14 / sw3 (勾选框对勾) */
export function CheckGlyph({ className, size = 14, strokeWidth = 3 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

/** lucide `library` (书脊造型) — 40×40 / sw1.6 (知识库空态) */
export function LibraryIcon({ className, size = 40, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-10 h-10 opacity-40", className].filter(Boolean).join(" ")}
    >
      <path d="m16 6 4 14" />
      <path d="M12 6v14" />
      <path d="M8 8v12" />
      <path d="M4 4v16" />
    </svg>
  );
}

/** 知识库条目类型图标 — image — 20×20 / sw1.6 */
export function ImageTypeIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-5 h-5 text-brand-cyan", className].filter(Boolean).join(" ")}
    >
      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </svg>
  );
}

/** 知识库条目类型图标 — doc — 20×20 / sw1.6 */
export function DocTypeIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-5 h-5 text-brand", className].filter(Boolean).join(" ")}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  );
}

/**
 * 知识库条目类型图标 — link (LibraryPicker 专用, 紫色 `text-cron`) — 20×20 / sw1.6
 *
 * 2026-10-26 (H-56① 对齐 web `components/chat/LibraryPicker.tsx:57`):
 *   web 的 `typeIcon` 对 link 类型用 **`text-cron`** (紫 #a78bfa, web
 *   `src/styles/globals.css:81` `--color-cron`), **不是** 绿。
 *   ⚠️ 但 web 的**知识库列表页** (`app/(main)/library/page.tsx:117-128`) 对 link
 *      用的是 `text-brand-green` —— 两处各有独立 typeIcon, 不可混用。
 *   ⇒ PC 的 `LinkTypeIcon` 保持绿 (给列表页 / LibraryDetail 用), 这里另开一个
 *      紫色的给 LibraryPicker 用 (本文件「同名不同形 → 分开导出」约定).
 */
export function LinkCronIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-5 h-5 text-cron", className].filter(Boolean).join(" ")}
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

/**
 * 知识库条目类型图标 — default (type=text) — lucide `library` — 20×20 / sw1.6
 *
 * 2026-10-26 (H-56② 对齐 web `components/chat/LibraryPicker.tsx:59`):
 *   web 的 default 分支用 lucide **`Library`** (书脊造型:
 *   `m16 6 4 14` / `M12 6v14` / `M8 8v12` / `M4 4v16`), 不是展开的书本.
 *   ⚠️ `M4 4v16` 是真值 (PC `components/home/PlusSheet.tsx` 的 library 图标同款);
 *      旧台账里写的 `M4 6v16` 是错值, 不要照抄.
 *   ⚠️ 不能复用下面的 `LibraryIcon` (空态专用, 40×40 + `w-10 h-10 opacity-40`
 *      内联 class), 按本文件「同名不同形 → 分开导出」约定单独导出.
 *   ⚠️ **className 原样透传** (不内联颜色/尺寸) —— 本图标有两个调用点:
 *      LibraryPicker 要 `w-5 h-5 text-fg-muted` (web `LibraryPicker.tsx:59` 的
 *      调用点写法), Home 的 PlusSheet 要 `w-6 h-6` + **继承按钮的 currentColor**
 *      (web `SheetActionMenu.tsx:94` 的 `Library` 图标不写死颜色).
 */
export function LibraryTypeIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m16 6 4 14" />
      <path d="M12 6v14" />
      <path d="M8 8v12" />
      <path d="M4 4v16" />
    </svg>
  );
}

/**
 * lucide `smile` — 24×24 / sw2 (web `SheetActionMenu.tsx:87` 的 `Smile`)
 *
 * className 原样透传 —— 颜色由调用点的按钮继承 (web 的 ActionButton 用
 * `text-fg-muted hover:text-fg`, 图标是 currentColor).
 */
export function SmileIcon({ className, size = 24, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M8 14s1.5 2 4 2 4-2 4-2" />
      <line x1="9" x2="9.01" y1="9" y2="9" />
      <line x1="15" x2="15.01" y1="9" y2="9" />
    </svg>
  );
}

/**
 * 知识库条目类型图标 — link (绿) — 20×20 / sw1.6
 *
 * ⚠️ 2026-10-26 (H-56①) 之前这里写的是「PC 没有 cron 紫 token ⇒ 取 brand-green」,
 *    那是**只对知识库列表页成立**的结论 (web `app/(main)/library/page.tsx:124`
 *    确实给 link 用绿). web 的**选择器** (`components/chat/LibraryPicker.tsx:57`)
 *    用的是 `text-cron` 紫 ⇒ 现在 PC 补了 `cron` token, 选择器改用 `LinkCronIcon`.
 *    本图标保持绿 (列表页 / LibraryDetail 详情页仍在用).
 */
export function LinkTypeIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-5 h-5 text-brand-green", className].filter(Boolean).join(" ")}
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 执行时间线图标 (来源: components/chat/ExecutionTimeline.tsx)
// ════════════════════════════════════════════════════════════

/**
 * lucide `brain` — 14×14 / sw2
 *
 * ⚠️ 与 `ImageTypeIcon` / `DocTypeIcon` 同形不同规格, 故分开导出
 *    (同本文件顶部约定「同名不同形 → 分开导出」):
 *    - `ImageTypeIcon` = 20×20 / sw1.6 / className 注入 `w-5 h-5 text-brand-cyan`
 *    - `DocTypeIcon`   = 20×20 / sw1.6 / className 注入 `w-5 h-5 text-brand`
 *    - `LinkTypeIcon`  = 20×20 / sw1.6 / className 注入 `w-5 h-5 text-brand-green`
 *      (知识库列表页 / LibraryDetail 详情页用; web `app/(main)/library/page.tsx:124`)
 *    - `LinkCronIcon`  = 20×20 / sw1.6 / className 注入 `w-5 h-5 text-cron`
 *      (LibraryPicker 用; web `components/chat/LibraryPicker.tsx:57`)
 *    - `LibraryTypeIcon` = 20×20 / sw1.6 / **className 原样透传**
 *      (LibraryPicker default 类型, web `components/chat/LibraryPicker.tsx:59`
 *       的调用点是 `w-5 h-5 text-fg-muted`; Home 的 PlusSheet 复用同一个图标但要
 *       继承按钮颜色 ⇒ 不能内联颜色)
 *    - `LibraryIcon`   = 40×40 / sw1.6 / className 注入 `w-10 h-10 opacity-40`
 *      (LibraryPicker 空态; web `components/chat/LibraryPicker.tsx:222`)
 *    - 本文件 `ImageIcon` / `FileTextIcon` = 12×12 / sw2 / className 原样透传
 *    合并会改视觉 (PC 无 tailwind-merge → `.w-5` 产物顺序在 `.w-3` 之后会赢)
 */
export function BrainIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
      <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
      <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
      <path d="M17.599 6.5a3 3 0 0 0 .399-1.375" />
      <path d="M6.003 5.125A3 3 0 0 0 6.401 6.5" />
      <path d="M3.477 10.896a4 4 0 0 1 .585-.396" />
      <path d="M19.938 10.5a4 4 0 0 1 .585.396" />
      <path d="M6 18a4 4 0 0 1-1.967-.516" />
      <path d="M19.967 17.484A4 4 0 0 1 18 18" />
    </svg>
  );
}

/** lucide `chevron-down` — 14×14 / sw2 */
export function ChevronDownIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

/** lucide `wrench` — 12×12 / sw2 */
export function WrenchIcon({ className, size = 12, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  );
}

/** lucide `file-text` — 12×12 / sw2 (同 `DocTypeIcon` 同形不同规格, 见上方说明) */
export function FileTextIcon({ className, size = 12, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  );
}

/** lucide `image` — 12×12 / sw2 (同 `ImageTypeIcon` 同形不同规格, 见上方说明) */
export function ImageIcon({ className, size = 12, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
    </svg>
  );
}

/** 知识库条目类型图标 — text (default) — 20×20 / sw1.6 */
export function TextTypeIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["w-5 h-5 text-fg-muted", className].filter(Boolean).join(" ")}
    >
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
      <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 知识库采集宫格图标 (来源: components/library/CollectSheet.tsx)
// ════════════════════════════════════════════════════════════

/**
 * lucide `type` — 24×24 / sw2 (知识库采集宫格「Text」入口)
 *
 * 2026-10-26 收编自 `components/library/CollectSheet.tsx` 的内联 svg
 * (lucide path 逐字保留: polyline `4 7 4 4 20 4 20 7` + line `9 15 20 20` +
 * line `12 12 4 12 20`).
 */
export function TypeIcon({ className, size = 24, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <polyline points="4 7 4 4 20 4 20 7" />
      <line x1="9" x2="15" y1="20" y2="20" />
      <line x1="12" x2="12" y1="4" y2="20" />
    </svg>
  );
}

/**
 * lucide `camera` — 24×24 / sw2 (知识库采集宫格「Photo」入口 + MediaPicker「拍照」按钮)
 *
 * 2026-10-26 收编自 `components/library/CollectSheet.tsx` 的内联 svg
 * (lucide path 逐字保留: `M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2
 * 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z` + circle `12 13 3`) —— 跟 web
 * `components/common/MediaPicker.tsx:61-80` 的 Camera 图标逐字一致.
 */
export function CameraIcon({ className, size = 24, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
      <circle cx="12" cy="13" r="3" />
    </svg>
  );
}

/**
 * lucide `file` — 24×24 / sw2 (知识库采集宫格「File」入口)
 *
 * 2026-10-26 收编自 `components/library/CollectSheet.tsx` 的内联 svg
 * (lucide path 逐字保留: `M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z`
 * + `M14 2v4a2 2 0 0 0 2 2h4`).
 */
export function FileIcon({ className, size = 24, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 知识库列表图标 (来源: components/library/LibraryRowMenu.tsx + LibraryCard.tsx)
//   2026-10-26 收编: 这两个文件里的 lucide 图形曾是就地手写的内联 svg,
//   跟本文件已有图形重复实现 ⇒ 统一收编, 调用点改成 import (组件意识铁律).
// ════════════════════════════════════════════════════════════

/**
 * lucide `eye` — 16×16 / sw2 (知识库行菜单「详情」)
 *
 * 2026-10-26 收编自 `components/library/LibraryRowMenu.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/eye.js`:
 * `M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z` + circle `12 12 3`.
 * ⚠️ 原实现 svg 用 `width/height="100%"` + 调用点 `w-4 h-4` ⇒ 实际渲染 16px,
 *    与本组件默认 size=16 一致 (svg 的 width/height 属性会被 tailwind 类覆盖,
 *    但两者算出同一个值, 视觉不变).
 */
export function EyeIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/**
 * lucide `external-link` — 16×16 / sw2 (知识库行菜单「在新窗口打开」)
 *
 * 2026-10-26 收编自 `components/library/LibraryRowMenu.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/external-link.js`:
 * `M15 3h6v6` / `M10 14 21 3` / `M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6`.
 */
export function ExternalLinkIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}

/**
 * lucide `tag` — 16×16 / sw2 (知识库行菜单「编辑」)
 *
 * 2026-10-26 收编自 `components/library/LibraryRowMenu.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/tag.js`:
 * `M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704
 * 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z`
 * + circle `7.5 7.5 .5` (⚠️ 这个点是 **fill=currentColor**, 不是描边, 别改成描边).
 */
export function TagIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" />
      <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" />
    </svg>
  );
}

/**
 * lucide `circle-check` (web 的 `CheckCircle2`) — 20×20 / sw2 (知识库卡片多选「已选中」)
 *
 * 2026-10-26 收编自 `components/library/LibraryCard.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/circle-check.js`:
 * circle `12 12 10` + `m9 12 2 2 4-4`.
 * ⚠️ lucide v0.407.0 里 **`check-circle.js` 是别名** (re-export `circle-check-big.js`),
 *    web 用的 `CheckCircle2` 对应的真实源文件是 `circle-check.js` (本组件按它取 path).
 */
export function CircleCheckIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** lucide `circle` — 20×20 / sw2 (知识库卡片多选「未选中」) */
export function CircleIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
    </svg>
  );
}

/**
 * lucide `circle-dot` — 20×20 / sw2 (日程中心看板「标记进行中」菜单项)
 *
 * ⚠️ **与 `CircleIcon` 不是同一个图形** —— 按铁律「同名不同形 → 分开导出」:
 *   `CircleIcon`   = 只有外圈 (circle r10)
 *   `CircleDotIcon` = 外圈 (circle r10) + **中心小点** (circle r1)
 *   菜单里 14px 下能看出差别 (web 用的是 lucide `circle-dot`)。
 *
 * path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
 * `dist/esm/icons/circle-dot.js`:
 *   ["circle", { cx: "12", cy: "12", r: "10" }]
 *   ["circle", { cx: "12", cy: "12", r: "1" }]
 */
export function CircleDotIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="12" r="1" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 2026-10-26 图标收编批次 (重复实现收编)
//   path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端是图标 path 的真值来源。
//   下列图标的「原像素」= 收编处原本实际渲染的尺寸 (本文件约定:
//   默认 size = 该图标原始值, 见上面 GlyphProps.size 的注释)。
// ════════════════════════════════════════════════════════════

/**
 * lucide `layout-grid` — 16×16 / sw2 (知识库列表 tab「全部」)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/layout-grid.js`:
 * 4 个 rect (7×7 / rx=1), 分别在 (3,3) / (14,3) / (14,14) / (3,14)。
 * ⚠️ 原实现 (routes/Library.tsx 本地图标) 用 `width/height="100%"` +
 *    tailwind `w-4 h-4` ⇒ 实际渲染 16px ⇒ 本组件默认 size=16。
 */
export function LayoutGridIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[className].filter(Boolean).join(" ")}
    >
      <rect width="7" height="7" x="3" y="3" rx="1" />
      <rect width="7" height="7" x="14" y="3" rx="1" />
      <rect width="7" height="7" x="14" y="14" rx="1" />
      <rect width="7" height="7" x="3" y="14" rx="1" />
    </svg>
  );
}

/**
 * lucide `construction` (工地围挡 + 工具) — 48×48 / sw2 (空态大图标)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/construction.js`:
 * rect `x=2 y=6 w=20 h=8 rx=1` + `M17 14v7` + `M7 14v7` + `M17 3v3` +
 * `M7 3v3` + `M10 14 2.3 6.3` + `m14 6 7.7 7.7` + `m8 6 8 8`。
 * ⚠️ 原像素 48 (routes/ProfileApps.tsx 本地图标就是 `width="48" height="48"`
 *    + `w-12 h-12`; routes/Library.tsx 本地图标是 `100%` + `w-12 h-12`)
 *    ⇒ 本组件默认 size=48。
 * ⚠️ 收编时**只认 path 逐字相同**: routes/ProfileApps.tsx 的本地图标虽然
 *    注释写着「lucide Construction 同款」, 但它画的是围挡柱 (M2 20h20 /
 *    M4 20V9l6 4V9l6 4V9l4 2v9 / M12 2v4 / M12 6h5), 跟 lucide 的
 *    硬帽子+工具**不是同一个图形** ⇒ 本批**没有**替换它 (形状差异要 PM
 *    单独拍板)。
 */
export function ConstructionIcon({ className, size = 48, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[className].filter(Boolean).join(" ")}
    >
      <rect x="2" y="6" width="20" height="8" rx="1" />
      <path d="M17 14v7" />
      <path d="M7 14v7" />
      <path d="M17 3v3" />
      <path d="M7 3v3" />
      <path d="M10 14 2.3 6.3" />
      <path d="m14 6 7.7 7.7" />
      <path d="m8 6 8 8" />
    </svg>
  );
}

/**
 * lucide `loader-circle` (web 端叫 `Loader2`, 是同一个图标) — 14×14 / sw2 (转圈)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/loader-circle.js`:
 * 单 path `M21 12a9 9 0 1 1-6.219-8.56`。
 * ⚠️ 原像素 14 (routes/Notifications.tsx 本地图标是 `width="14" height="14"`
 *    + `w-3.5 h-3.5`) ⇒ 本组件默认 size=14。
 */
export function LoaderCircleIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[className].filter(Boolean).join(" ")}
    >
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

/**
 * lucide `save` — 16×16 / sw2 (保存按钮)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/save.js`:
 * `M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2
 * 2 0 0 1-2-2V5a2 2 0 0 1 2-2z` + `M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7`
 * + `M7 3v4a1 1 0 0 0 1 1h7`。
 * ⚠️ 原像素 16 (routes/ProfileEdit.tsx 本地图标是 `width="16" height="16"`
 *    + `w-4 h-4`) ⇒ 本组件默认 size=16。
 */
export function SaveIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[className].filter(Boolean).join(" ")}
    >
      <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
      <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
      <path d="M7 3v4a1 1 0 0 0 1 1h7" />
    </svg>
  );
}

/**
 * lucide `calendar` — 16×16 / sw2 (通知分组「日程提醒」类型图标)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/calendar.js`:
 * rect `x=3 y=4 w=18 h=18 rx=2` + `M16 2v4` + `M8 2v4` + `M3 10h18`。
 * ⚠️ 元素顺序跟 lucide 源文件不同 (lucide 先两条竖线 path, 本组件沿用
 *    routes/Notifications.tsx 原实现的顺序 = 先 rect) ⇒ 4 个图形的 path
 *    字符串逐字相同, 渲染结果零差异。
 * ⚠️ 原像素 16 (Notifications 本地图标 `width="16" height="16"` + `w-4 h-4`)
 *    ⇒ 本组件默认 size=16。
 */
export function CalendarIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={[className].filter(Boolean).join(" ")}
    >
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4" />
      <path d="M8 2v4" />
      <path d="M3 10h18" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 2026-10-26 图标形状对齐批次 (PC 图标 ≠ web/lucide v0.407.0)
//   下列 path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端是图标 path 的真值来源。
//   className 一律**原样透传** (不内联定位/尺寸/颜色类):
//   PC 无 tailwind-merge, 内联类无法被调用点的类覆盖 ⇒ 需要自由的调用点
//   必须用「裸」导出。
// ════════════════════════════════════════════════════════════

/**
 * lucide `search` (裸版 — className 原样透传) — 20×20 / sw2
 *
 * 2026-10-26: 共享库原有的两个搜索图标都**不能用**在「圆药丸按钮」这种
 * 非输入框前缀的调用点上:
 *   - `SearchIcon`      = 22px / sw1.6 / 直线手柄 (`<line>`) —— 尺寸/线宽/手柄都不对
 *   - `SearchFieldIcon` = 16px / sw2, 但**内联了输入框前缀专用的类**
 *     (`absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-fg-muted`)
 *     ⇒ 调用点被迫加 5 个 `!important` 类去压掉 (PC 无 tailwind-merge ⇒ 脆)。
 * 本导出 = lucide v0.407.0 `search.js` 真值 (circle `11 11 r8` + `m21 21-4.3-4.3`),
 * 20px / sw2 (对齐 web `app/(main)/library/page.tsx:455` 的 `<Search className="w-5 h-5" />`),
 * 且**不内联任何类** ⇒ 调用点只需要写自己需要的尺寸/颜色。
 */
export function SearchBareIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

/**
 * lucide `bell-ring` — 20×20 / sw2 (通知页「桌面通知已开启」)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/bell-ring.js`:
 * `M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9` + `M10.3 21a1.94 1.94 0 0 0 3.4 0`
 * + `M4 2C2.8 3.7 2 5.7 2 8` + `M22 8c0-2.3-.8-4.3-2-6`。
 * ⚠️ 改前是 PC 本地**老版**图形 (只有钟身 + 半圈, 没有两边的铃舌弧线)
 *    ⇒ 跟 web `app/(main)/notifications/page.tsx:524` 的 `<BellRing className="w-5 h-5 …" />` 不一致。
 * ⚠️ 原像素 20 (本地 svg `width="20" height="20"`, web 调用点也是 `w-5 h-5`)
 *    ⇒ 本组件默认 size=20。
 */
export function BellRingIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="M4 2C2.8 3.7 2 5.7 2 8" />
      <path d="M22 8c0-2.3-.8-4.3-2-6" />
    </svg>
  );
}

/**
 * lucide `bell-off` — 20×20 / sw2 (通知页「系统通知不可用」)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/bell-off.js`:
 * `M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5` + `M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7`
 * + `M10.3 21a1.94 1.94 0 0 0 3.4 0` + `m2 2 20 20`。
 * ⚠️ 改前是 PC 本地**老版**图形 (钟身 + 斜线, 没有铃舌弧线)
 *    ⇒ 跟 web `app/(main)/notifications/page.tsx:476 / :489` 的 `<BellOff … />` 不一致。
 * ⚠️ 原像素 20 ⇒ 本组件默认 size=20。
 */
export function BellOffIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5" />
      <path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

/**
 * lucide `refresh-cw` — 20×20 / sw2 (刷新按钮)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/refresh-cw.js`:
 * `M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8` + `M21 3v5h-5`
 * + `M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16` + `M8 16H3v5`。
 * ⚠️ 改前 PC 本地图标的**末条**是 `M3 21v-5h5` (老版), lucide 是 `M8 16H3v5`
 *    ⇒ 箭头形状不同 ⇒ 对齐 web `app/(main)/library/page.tsx:464` 的 `<RefreshCw … />`。
 * ⚠️ 原像素 20 ⇒ 本组件默认 size=20。
 */
export function RefreshCwIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
      <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
      <path d="M8 16H3v5" />
    </svg>
  );
}

/**
 * lucide `settings` — 20×20 / sw2 (设置入口)
 *
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/settings.js`:
 * 一条长 path (齿轮外形 `M12.22 2h-.44a2 2 0 0 0-2 2v.18…`) + circle `12 12 3`。
 * ⚠️ 改前 PC 本地图标是**老版** lucide settings path (`M19.4 15a1.65 1.65 0 0 0 .33 1.82…`)
 *    ⇒ 齿轮外形与 lucide v0.407.0 不同。
 * ⚠️ web 端**没有**齿轮入口 (PC 独有的「通知设置 / 设置」行) ⇒ 无 web 调用点可对齐,
 *    按本文件约定取 lucide v0.407.0 的规范形状。
 * ⚠️ 原像素 20 ⇒ 本组件默认 size=20。
 */
export function SettingsIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 2026-10-27 chat 域 / toast 域 图标收编批次 (重复实现收编)
//   path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端是图标 path 的真值来源。
//   下列导出里 **3 个是「自定义图形,非 lucide」** (lucide 没有对应图标,
//   或 lucide 同名图标画法不同) ⇒ 它们的 path / 属性逐字保留原实现,
//   注释里已逐个标明。
//   className 一律**原样透传** (不内联定位/尺寸/颜色类):
//   PC 无 tailwind-merge, 内联类无法被调用点的类覆盖 ⇒ 需要自由的调用点
//   必须用「裸」导出 (见 `SearchBareIcon` / `AlertCircleBareIcon` / `LinkBareIcon`)。
// ════════════════════════════════════════════════════════════

/**
 * lucide `info` — 15×15 / sw2 (toast「默认」变体图标)
 *
 * 2026-10-27 收编自 `components/ui/Toast.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/info.js`:
 * circle `12 12 10` + `M12 16v-4` + `M12 8h.01`.
 * ⚠️ 原实现 svg 用 `width/height="100%"` + 调用点 `w-[15px] h-[15px]`
 *    ⇒ 实际渲染 15px ⇒ 本组件默认 size=15.
 */
export function InfoIcon({ className, size = 15, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

/**
 * lucide `circle-check-big` — 15×15 / sw2 (toast「成功」变体图标)
 *
 * 2026-10-27 收编自 `components/ui/Toast.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/circle-check-big.js`:
 * `M22 11.08V12a10 10 0 1 1-5.93-9.14` + `m9 11 3 3L22 4`.
 * ⚠️ 跟本文件已有的 `CircleCheckIcon` (lucide `circle-check`, 小勾 `m9 12 2 2 4-4`)
 *    **不是同一个图形** ⇒ 按本文件「同名不同形 → 分开导出」约定单独导出.
 */
export function CircleCheckBigIcon({ className, size = 15, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
      <path d="m9 11 3 3L22 4" />
    </svg>
  );
}

/**
 * lucide `circle-alert` (裸版 — className 原样透传) — 15×15 / sw2 (toast「危险」变体图标)
 *
 * 2026-10-27 收编自 `components/ui/Toast.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/circle-alert.js`:
 * circle `12 12 10` + line `12 8→12 12` + line `12 16→12.01 16`.
 * ⚠️ **不能**复用本文件已有的 `AlertCircleIcon` —— 它**内联了**
 *    `w-4 h-4 shrink-0` (流式错误 banner 专用), 而 Toast 要 15px
 *    (`w-[15px] h-[15px]`) 且要自己挂变体色 (text-danger 等)
 *    ⇒ PC 无 tailwind-merge, 内联类压不掉 ⇒ 按「裸」导出的既有约定
 *    (见 `SearchBareIcon`) 单独导出.
 */
export function AlertCircleBareIcon({ className, size = 15, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

/**
 * lucide `arrow-up` — 16×16 / sw2 (发送按钮)
 *
 * 2026-10-27 收编自 `components/chat/ChatInputBar.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/arrow-up.js`:
 * `m5 12 7-7 7 7` + `M12 19V5`.
 * ⚠️ 跟 web `gacode-web/src/components/chat/ChatInputBar.tsx:157` 的
 *    `<ArrowUp className="w-4 h-4" />` 同款 (16px / sw2).
 */
export function ArrowUpIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m5 12 7-7 7 7" />
      <path d="M12 19V5" />
    </svg>
  );
}

/**
 * lucide `paperclip` — 22×22 / sw1.6 (拖拽上传 / 附件按钮)
 *
 * 2026-10-27 收编自 `components/chat/ChatInputBar.tsx` (拖拽高亮层) +
 * `components/chat/AttachmentPicker.tsx` (附件按钮) 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/paperclip.js`:
 * `m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48`.
 * ⚠️ 改前是 PC 本地**旧版** lucide path (`l9.19-9.19a4 4 0 0 1 5.66 5.66L9.41 17.41…`)
 *    ⇒ 对齐 lucide v0.407.0 真值 (跟本文件 `TrashIcon` 同一批对齐口径).
 * ⚠️ 两个调用点的原像素不同: ChatInputBar 拖拽高亮层 22px /
 *    AttachmentPicker 附件按钮 18px ⇒ 默认 size=22, AttachmentPicker 显式传 size={18}.
 */
export function PaperclipIcon({ className, size = 22, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

/**
 * lucide `volume-2` — 14×14 / sw1.6 (TTS 朗读按钮)
 *
 * 2026-10-27 收编自 `components/chat/TtsButton.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/volume-2.js`:
 * polygon `11 5 6 9 2 9 2 15 6 15 11 19 11 5` + `M15.54 8.46a5 5 0 0 1 0 7.07`
 * + `M19.07 4.93a10 10 0 0 1 0 14.14`.
 * ⚠️ 改前 PC 把两条弧线拼在**一个** path 里 (`M19.07 4.93…M15.54 8.46…`),
 *    lucide v0.407.0 是两条独立 path ⇒ 按 lucide 真值拆分, 渲染一致.
 */
export function Volume2Icon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
    </svg>
  );
}

/**
 * lucide `volume-x` — 14×14 / sw1.6 (TTS 停止朗读按钮)
 *
 * 2026-10-27 收编自 `components/chat/TtsButton.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/volume-x.js`:
 * polygon `11 5 6 9 2 9 2 15 6 15 11 19 11 5` + line `22 9→16 15` + line `16 9→22 15`.
 */
export function VolumeXIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <line x1="22" y1="9" x2="16" y2="15" />
      <line x1="16" y1="9" x2="22" y2="15" />
    </svg>
  );
}

/**
 * lucide `rotate-ccw` — 16×16 / sw1.8 (重新生成按钮)
 *
 * 2026-10-27 收编自 `components/chat/ChatInputBar.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/rotate-ccw.js`:
 * `M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8` + `M3 3v5h5`.
 * ⚠️ 改前是 PC 本地**旧版** lucide path (`M3 12a9 9 0 1 0 3-6.7` +
 *    polyline `3 4 3 9 8 9`) ⇒ 对齐 lucide v0.407.0 真值
 *    (跟本文件 `TrashIcon` / `RotateCwIcon` 同一批对齐口径).
 * ⚠️ 原像素 16 / 原 strokeWidth 1.8 ⇒ 本组件默认 size=16 / strokeWidth=1.8.
 */
export function RotateCcwIcon({ className, size = 16, strokeWidth = 1.8 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/**
 * lucide `link` (裸版 — className 原样透传) — 14×14 / sw1.6 (web_preview 卡片)
 *
 * 2026-10-27 收编自 `components/chat/RichEventBubble.tsx` 的内联 svg.
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/link.js`:
 * `M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71`
 * + `M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71`.
 * ⚠️ **不能**复用本文件的 `LinkTypeIcon` / `LinkCronIcon` —— 那两个**内联了**
 *    `w-5 h-5` + 固定颜色 (绿 / 紫), 而本调用点要 14px + `text-fg-muted`
 *    ⇒ PC 无 tailwind-merge, 内联类压不掉 ⇒ 按「裸」导出的既有约定
 *    (见 `SearchBareIcon`) 单独导出.
 */
export function LinkBareIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

/**
 * 「停止」实心圆角方块 — 14×14 / sw1.6 (停止生成按钮)
 *
 * 2026-10-27 收编自 `components/chat/ChatInputBar.tsx` 的内联 svg.
 * ⚠️ **自定义图形,非 lucide** —— lucide v0.407.0 的 `square` 是
 *    `rect 18×18 @ (3,3) rx=2` 的**空心**描边方块 (fill=none), 本图标是
 *    **实心**方块 (rect 12×12 @ (6,6) rx=2 + fill=currentColor),
 *    两者渲染不同 ⇒ 原 path / 原属性 (fill + stroke + strokeWidth) 逐字保留,
 *    不套 lucide.
 */
export function StopSquareIcon({ className, size = 14, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      className={className}
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

/**
 * 小号计时钟 — 11×11 / sw1.7 (工具耗时角标)
 *
 * 2026-10-27 收编自 `components/chat/ToolTimingBadge.tsx` 的内联 svg.
 * ⚠️ **自定义图形,非 lucide** —— lucide v0.407.0 的 `clock` 是
 *    `circle r=10` + polyline `12 6 12 12 16 14`, 本图标是 `circle r=9` +
 *    polyline `12 7 12 12 15 14` (表盘更小 / 时针更短), 不是同一个图形
 *    ⇒ 原 path 逐字保留.
 */
export function ClockSmallIcon({ className, size = 11, strokeWidth = 1.7 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </svg>
  );
}

/**
 * 调用链路分支点 — 12×12 / sw1.7 (call tree 卡片头)
 *
 * 2026-10-27 收编自 `components/chat/CallTreeCard.tsx` 的内联 svg.
 * ⚠️ **自定义图形,非 lucide** —— lucide v0.407.0 的 `git-branch` 是
 *    `line 6 3→15` + `circle 18 6 r3` + `circle 6 18 r3` + 曲线 path,
 *    本图标是三个 r=2 的小圆点 + 两条直线 (`M6 8v8` / `M8 12h8`), 画法不同
 *    ⇒ 原 path 逐字保留.
 */
export function BranchIcon({ className, size = 12, strokeWidth = 1.7 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="6" cy="6" r="2" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="12" r="2" />
      <path d="M6 8v8" />
      <path d="M8 12h8" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// W3 · routes 域内联 svg 收编新增 (2026-10-27)
//   来源: routes/Profile.tsx · routes/ProfileEdit.tsx · routes/Browser.tsx ·
//         routes/QrLogin.tsx · components/deliveries/Icons.tsx
//   path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端 = 图标形状真值来源。
//   ⚠️ 本节只**追加**, 不动本文件已有导出 (chat 域那批 worker 同时在改本文件)。
//   ⚠️ 「同名不同形 → 分开导出」沿用本文件顶部约定:
//      下面 4 个是**老版 lucide path 的同一个图标**, 换成 v0.407.0 真值后
//      跟库里已有的老版导出画法不同 ⇒ 不覆盖老导出, 另开一个:
//        ArrowLeftBarIcon ← 库里 `ArrowLeftIcon` (老版只有折角, 无横杆)
//        ArrowRightBarIcon ← 库里没有 arrow-right
//        HouseIcon        ← 库里没有 house/home
//        PackageBoxIcon   ← 库里 `PackageIcon` (老版 path, 服务「我的应用」)
// ════════════════════════════════════════════════════════════

/**
 * lucide `copy` — 14×14 / sw2
 *
 * 2026-10-27 收编自 `routes/Profile.tsx` 的「复制 UID」按钮 +
 * `components/deliveries/Icons.tsx` 的「复制链接」按钮 —— 两处是**同一个
 * lucide 图标**, PC 之前各写一份内联 svg (Profile 那份还是老版 lucide path:
 * rect `x=9 y=9 w=13 h=13 rx=2` + path `M5 15H4a2 2 0 0 1-2-2V4…`)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/copy.js`:
 *   rect `width=14 height=14 x=8 y=8 rx=2 ry=2` +
 *   path `M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2`。
 * ⚠️ 原像素 14 (Profile 复制 UID 按钮 = web `app/(main)/profile/page.tsx:111`
 *    的 `<Copy className="w-3.5 h-3.5" />` 同款) ⇒ 本组件默认 size=14。
 * ⚠️ Profile 那个调用点原本是 sw1.6 ⇒ 调用点显式传 `strokeWidth={1.6}`, 视觉不变。
 */
export function CopyIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

/**
 * lucide `download` — 16×16 / sw2
 *
 * 2026-10-27 收编自 `components/deliveries/Icons.tsx` (交付详情页「导出到下载文件夹」/
 * 交付列表 DocumentCard 下载按钮)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/download.js`:
 *   path `M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4` + polyline `7 10 12 15 17 10`
 *   + line `12 15 → 12 3`。
 * ⚠️ 原像素 16 (调用点 `w-4 h-4`) ⇒ 本组件默认 size=16。
 */
export function DownloadIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </svg>
  );
}

/**
 * lucide `refresh-ccw` — 16×16 / sw2
 *
 * 2026-10-27 收编自 `components/deliveries/Icons.tsx` (交付详情页顶部刷新按钮)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/refresh-ccw.js`:
 *   `M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8` + `M3 3v5h5`
 *   + `M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16` + `M16 16h5v5`。
 * ⚠️ 原像素 16 (调用点 `w-4 h-4`) ⇒ 本组件默认 size=16。
 */
export function RefreshCcwIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  );
}

/**
 * lucide `message-square` — 16×16 / sw2
 *
 * 2026-10-27 收编自 `components/deliveries/Icons.tsx` (交付详情页「跳到源对话」按钮)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/message-square.js`:
 *   单 path `M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z`。
 * ⚠️ 同形不同规格 (库里 `ChatBubbleIcon` 14px/sw1.6 已于 2026-10-27 删除,
 *    `MessageSquarePlusIcon` 24px/sw2 已于 2026-11-12 删除) ⇒ 按本文件
 *    「同名不同形 → 分开导出」约定单独导出。
 * ⚠️ 原像素 16 (调用点 `w-4 h-4`) ⇒ 本组件默认 size=16。
 */
export function MessageSquareIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  );
}

/**
 * lucide `smartphone` — 24×24 / sw2
 *
 * 2026-10-27 收编自 `routes/QrLogin.tsx` 的「打开 Gacode App」提示图标。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/smartphone.js`:
 *   rect `width=14 height=20 x=5 y=2 rx=2 ry=2` + path `M12 18h.01`。
 * ⚠️ web 同款: `app/(auth)/qr-login/page.tsx` 的 `<Smartphone className="h-5 w-5 …" />`。
 * ⚠️ 原像素 24 (调用点 `h-5 w-5` = 20, svg 属性 24) ⇒ 本组件默认 size=24。
 */
export function SmartphoneIcon({ className, size = 24, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
      <path d="M12 18h.01" />
    </svg>
  );
}

/**
 * lucide `lock` — 20×20 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Profile.tsx` 的「修改密码」入口图标。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/lock.js`:
 *   rect `width=18 height=11 x=3 y=11 rx=2 ry=2` + path `M7 11V7a5 5 0 0 1 10 0v4`。
 * ⚠️ 原像素 20 / 原 sw1.6 ⇒ 本组件默认 size=20, strokeWidth=1.6 (不改成 2)。
 */
export function LockIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

/**
 * lucide `square-pen` — 20×20 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Profile.tsx` 的「编辑资料」入口图标 (本地图标名 `EditIcon`)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/square-pen.js`:
 *   path `M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7` +
 *   path `M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z`。
 * ⚠️ 改前是**老版** lucide path (`M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7`
 *    + `M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z`) ⇒ 对齐 lucide v0.407.0 真值。
 * ⚠️ 原像素 20 / 原 sw1.6 ⇒ 本组件默认 size=20, strokeWidth=1.6 (不改成 2)。
 */
export function SquarePenIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
    </svg>
  );
}

/**
 * lucide `package` (v0.407.0 真值) — 20×20 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Profile.tsx` 的「交付中心」入口图标 (本地图标名 `DeliveriesIcon`)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/package.js`:
 *   path `m7.5 4.27 9 5.15` +
 *   path `M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z` +
 *   path `m3.3 7 8.7 5 8.7-5` + path `M12 22V12`。
 * ⚠️ 改前是**老版** lucide path (盒底封口 `…l7-4A2 2 0 0 0 21 16z` + polyline
 *    `3.27 6.96 12 12.01 20.73 6.96` + line `12 22.08 → 12 12`) ⇒ 对齐 v0.407.0 真值。
 * ⚠️ 跟库里 `PackageIcon` (老版 path, 服务侧栏「我的应用」) **不是同一个图形**
 *    ⇒ 按本文件「同名不同形 → 分开导出」约定单独导出, 不覆盖老导出。
 * ⚠️ 原像素 20 / 原 sw1.6 ⇒ 本组件默认 size=20, strokeWidth=1.6 (不改成 2)。
 */
export function PackageBoxIcon({ className, size = 20, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m7.5 4.27 9 5.15" />
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}

/**
 * lucide `arrow-left` (v0.407.0 真值 · 带横杆) — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「后退」按钮。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/arrow-left.js`:
 *   path `m12 19-7-7 7-7` + path `M19 12H5`。
 * ⚠️ 跟库里 `ArrowLeftIcon` (老版 lucide path `m15 18-6-6 6-6`, 只有折角没横杆)
 *    **不是同一个图形** ⇒ 分开导出, 不覆盖老导出。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function ArrowLeftBarIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </svg>
  );
}

/**
 * lucide `arrow-right` (v0.407.0 真值 · 带横杆) — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「前进」按钮。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/arrow-right.js`:
 *   path `M5 12h14` + path `m12 5 7 7-7 7`。
 * ⚠️ 改前本地图标是 line + polyline 写法 (`19 12 → 5 12` + `12 5 19 12 12 19`),
 *    几何完全一致 ⇒ 统一改成 lucide v0.407.0 的 path 写法。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function ArrowRightBarIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  );
}

/**
 * lucide `house` (v0.407.0 `home.js` 现在 re-export `house.js`) — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「主页」按钮。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/house.js`:
 *   path `M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8` +
 *   path `M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z`。
 * ⚠️ 改前是**老版** lucide home path (屋顶 `M3 12L12 3l9 9` + 屋身 `M5 10v10h14V10`,
 *    没有门) ⇒ 对齐 v0.407.0 真值。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function HouseIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
      <path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
  );
}

/**
 * lucide `bookmark` — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「收藏」按钮 (本地图标名 `BookmarkIcon`,
 * 带 `filled` 态: 收藏时 fill=currentColor)。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/bookmark.js`:
 *   单 path `m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z`。
 * ⚠️ 改前是**老版** lucide path (`M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z`,
 *    缺口是 -5/-5) ⇒ 对齐 v0.407.0 真值。
 * ⚠️ **填充态**: 共享组件固定 `fill="none"` (lucide 约定), 「已收藏」态由调用点加
 *    tailwind `fill-current` (CSS 优先级高于 presentation attribute ⇒ 生效, 与改前
 *    `fill="currentColor"` 等价)。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function BookmarkIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
    </svg>
  );
}

/**
 * lucide `folder` — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「收藏夹」按钮。
 * path 逐字取自 lucide-react v0.407.0 `dist/esm/icons/folder.js`:
 *   单 path `M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z`。
 * ⚠️ 改前是**老版** lucide folder path (`M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z`)
 *    ⇒ 对齐 v0.407.0 真值。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function FolderIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}

/**
 * 四角星 (大星 + 小星) — 16×16 / sw1.6
 *
 * 2026-10-27 收编自 `routes/Browser.tsx` 的「AI 总结」按钮。
 * ⚠️ **自定义图形,非 lucide** —— lucide v0.407.0 的 `sparkles` 是圆角四角星
 *    (path `M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962…`)
 *    + 4 条小十字线, 跟本图形的**直线尖角**画法不同 ⇒ 原 path 逐字保留。
 * ⚠️ 原像素 16 / 原 sw1.6 ⇒ 本组件默认 size=16, strokeWidth=1.6 (不改成 2)。
 */
export function SparkleStarIcon({ className, size = 16, strokeWidth = 1.6 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5z" />
      <path d="M19 14l.7 2.1L22 17l-2.3.9L19 20l-.7-2.1L16 17l2.3-.9z" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// 2026-10-27 日程中心 (B3) 新增图标批次
//
//   path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端是图标 path 的真值来源。
//   本批只**追加**, 上面 84 个既有导出一个字都没改。
//
//   默认 size = 该图标在 B3 调用点的实际渲染尺寸 (同本文件既有约定:
//   「默认 size = 该图标原始值」); 调用点仍按既有惯例显式传 size + w/h 类。
// ════════════════════════════════════════════════════════════

/**
 * lucide `list-todo` (方框勾 + 三条横线) — 16×16 / sw2
 *
 * 日程中心 tab 条「今日待办」(web `components/schedule/ScheduleTabs.tsx:27`
 * 的 `<ListTodo className="w-4 h-4" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/list-todo.js`:
 *   rect(3,5,6,6,rx1) + path "m3 17 2 2 4-4" + 3 条 "M13 {6,12,18}h8"。
 */
export function ListTodoIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="3" y="5" width="6" height="6" rx="1" />
      <path d="m3 17 2 2 4-4" />
      <path d="M13 6h8" />
      <path d="M13 12h8" />
      <path d="M13 18h8" />
    </svg>
  );
}

/**
 * lucide `calendar-range` (月历 + 两条横线) — 16×16 / sw2
 *
 * 日程中心 tab 条「日程中心」(web `ScheduleTabs.tsx:28` 的
 * `<CalendarRange className="w-4 h-4" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/calendar-range.js`:
 *   rect(3,4,18,18,rx2) + "M16 2v4" + "M3 10h18" + "M8 2v4" +
 *   "M17 14h-6" + "M13 18H7" + "M7 14h.01" + "M17 18h.01"。
 */
export function CalendarRangeIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4" />
      <path d="M3 10h18" />
      <path d="M8 2v4" />
      <path d="M17 14h-6" />
      <path d="M13 18H7" />
      <path d="M7 14h.01" />
      <path d="M17 18h.01" />
    </svg>
  );
}

/**
 * lucide `square-kanban` (web 端 import 名为 `KanbanSquare`) — 16×16 / sw2
 *
 * 日程中心 tab 条「任务看板」(web `ScheduleTabs.tsx:29` 的
 * `<KanbanSquare className="w-4 h-4" />`)。
 * ⚠️ lucide v0.407.0 的 `kanban-square.js` 只是 `export { default } from './square-kanban.js'`
 *    ⇒ 形状真值在 `square-kanban.js`:
 *    rect(3,3,18,18,rx2) + "M8 7v7" + "M12 7v4" + "M16 7v9"。
 *    (注意: 不是同版本的 `kanban` —— 那个是三根竖条, 无外框。)
 */
export function KanbanSquareIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M8 7v7" />
      <path d="M12 7v4" />
      <path d="M16 7v9" />
    </svg>
  );
}

/**
 * lucide `archive` (箱盖 + 箱体 + 中缝) — 14×14 / sw2
 *
 * 任务树节点 ⋮ 菜单的「归档」项 (web `components/schedule/ScheduleNodeMenu.tsx:82`
 * 的 `<Archive className="w-[14px] h-[14px]" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/archive.js`:
 *   rect(2,3,20,5,rx1) + "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" + "M10 12h4"。
 */
export function ArchiveIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="2" y="3" width="20" height="5" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </svg>
  );
}

/**
 * lucide `bot` (机器人头 + 天线 + 侧耳) — 13×13 / sw2
 *
 * 责任人头像的 Cody 态 (web `components/schedule/OwnerAvatar.tsx:37` 的
 * `<Bot className="w-[13px] h-[13px]" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/bot.js`:
 *   "M12 8V4H8" + rect(4,8,16,12,rx2) + "M2 14h2" + "M20 14h2" +
 *   "M15 13v2" + "M9 13v2"。
 */
export function BotIcon({ className, size = 13, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M12 8V4H8" />
      <rect x="4" y="8" width="16" height="12" rx="2" />
      <path d="M2 14h2" />
      <path d="M20 14h2" />
      <path d="M15 13v2" />
      <path d="M9 13v2" />
    </svg>
  );
}

/**
 * lucide `play` (三角) — 14×14 / sw2
 *
 * 定时任务 ⋮ 菜单的「启用」项 (web `components/schedule/CronGroup.tsx:53` 的
 * `<Play className="w-[14px] h-[14px]" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/play.js`:
 *   polygon "6 3 20 12 6 21 6 3" (描边, 不填充 —— 与 lucide 一致)。
 */
export function PlayIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <polygon points="6 3 20 12 6 21 6 3" />
    </svg>
  );
}

/**
 * lucide `pause` (双竖条) — 14×14 / sw2
 *
 * 定时任务 ⋮ 菜单的「暂停」项 (web `CronGroup.tsx:53` 的
 * `<Pause className="w-[14px] h-[14px]" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/pause.js`:
 *   rect(14,4,4,16,rx1) + rect(6,4,4,16,rx1)。
 */
export function PauseIcon({ className, size = 14, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect x="14" y="4" width="4" height="16" rx="1" />
      <rect x="6" y="4" width="4" height="16" rx="1" />
    </svg>
  );
}

/**
 * lucide `timer` (秒表) — 13×13 / sw2
 *
 * 定时任务行首的圆标 (web `CronGroup.tsx:87` 的
 * `<Timer className="w-[13px] h-[13px]" />`)。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/timer.js`:
 *   line(10,2→14,2) + line(12,14→15,11) + circle(12,14,r8)。
 */
export function TimerIcon({ className, size = 13, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <line x1="10" y1="2" x2="14" y2="2" />
      <line x1="12" y1="14" x2="15" y2="11" />
      <circle cx="12" cy="14" r="8" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// B4 新增 (日程中心 · 日历页) —— 同样只**追加**, 上面 92 个既有导出一个字都没改。
//
//   path 逐字取自 gacode-web/node_modules/lucide-react@0.407.0
//   `dist/esm/icons/<name>.js` —— web 端是图标 path 的真值来源。
// ════════════════════════════════════════════════════════════

/**
 * lucide `chevron-left` (左尖括号) — 16×16 / sw2
 *
 * 日程中心 · 日历页工具条的「上一个」(翻周 / 翻月)。
 * web `components/schedule/CalendarView.tsx:299` 的
 * `<ChevronLeft className="w-4 h-4" />`。
 *
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/chevron-left.js`:
 *   path "m15 18-6-6 6-6" (跟已有的 `ChevronRightIcon` = "m9 18 6-6-6-6" 严格镜像)。
 *
 * ⚠️ className 处理跟既有 `ChevronRightIcon` 保持一致 (追加 transition-transform),
 *    保证这对左右箭头在工具条里挨着时行为完全相同。
 */
export function ChevronLeftIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={["transition-transform duration-150", className].filter(Boolean).join(" ")}
    >
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

// ════════════════════════════════════════════════════════════
// B6 日程中心 · 表单 / 详情页用的三个新图标 (2026-10-27)
// ════════════════════════════════════════════════════════════

/**
 * lucide `calendar-clock` — 20×20 / sw2
 *
 * 日程中心 · 表格「改 DDL」菜单项的图标 (web `components/schedule/ScheduleRow.tsx:91`
 * 与 `form/ScheduleFormSheet.tsx` 的 `BellIcon` 替身都用 lucide `CalendarClock`)。
 *
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/calendar-clock.js`:
 *   "M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5" ·
 *   "M16 2v4" · "M8 2v4" · "M3 10h5" · "M17.5 17.5 16 16.3V14" · circle(16,16,r6)。
 *
 * ⚠️ **同名不同形 → 分开导出**: 既有 `CalendarIcon` (纯日历, 无时钟指针) 保持不动,
 *    本图标多一圈时钟 + 指针 —— 两者不能合并 (合并会改视觉)。
 */
export function CalendarClockIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5" />
      <path d="M16 2v4" />
      <path d="M8 2v4" />
      <path d="M3 10h5" />
      <path d="M17.5 17.5 16 16.3V14" />
      <circle cx="16" cy="16" r="6" />
    </svg>
  );
}

/**
 * lucide `check-square` — 20×20 / sw2
 *
 * 日程中心 · 表单「通知渠道」里 `in_app` 渠道的图标
 * (web `components/schedule/form/ScheduleFormSheet.tsx:620` 的
 *  `<CheckSquare className="w-[13px] h-[13px]" />`)。
 *
 * ⚠️ lucide v0.407.0 的 `check-square.js` 是**转发文件**:
 *   `export { default } from './square-check-big.js';`
 *   ⇒ path 取自 `dist/esm/icons/square-check-big.js`:
 *   "m9 11 3 3L22 4" + "M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"。
 *
 * ⚠️ 既有 `CheckGlyph` 是**实心勾 + 勾选圈**语义 (strokeWidth 默认 3, 形状不同),
 *    不能拿来顶替本图标 (同名不同形 → 分开导出)。
 */
export function CheckSquareIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="m9 11 3 3L22 4" />
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
    </svg>
  );
}

/**
 * lucide `calendar-days` — 20×20 / sw2
 *
 * 日程中心 · 表单日期选择器触发器右侧的图标
 * (web `components/schedule/form/DatePickerField.tsx:136` 的
 *  `<CalendarDays className="w-[14px] h-[14px]" />`)。
 *
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/calendar-days.js`:
 *   "M8 2v4" · "M16 2v4" · rect(3,4,18,18,rx2) · "M3 10h18" ·
 *   "M8 14h.01" · "M12 14h.01" · "M16 14h.01" ·
 *   "M8 18h.01" · "M12 18h.01" · "M16 18h.01"。
 *
 * ⚠️ **同名不同形 → 分开导出**: 既有 `CalendarIcon` (纯日历, 无格子) 保持不动。
 */
export function CalendarDaysIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M8 2v4" />
      <path d="M16 2v4" />
      <rect width="18" height="18" x="3" y="4" rx="2" />
      <path d="M3 10h18" />
      <path d="M8 14h.01" />
      <path d="M12 14h.01" />
      <path d="M16 14h.01" />
      <path d="M8 18h.01" />
      <path d="M12 18h.01" />
      <path d="M16 18h.01" />
    </svg>
  );
}


// ═══════════════════════════════════════════════════════════════════════════
// ★ [B3 · 2026-12-02] Cody Today 聚合页需要的图标
//
//   安卓那边用 Material Icons（Outlined 系列）；PC 不引 lucide-react
//   （AGENTS.md 红线：不许动 package.json）⇒ 这里手写 path。
//   path 逐字取自 lucide v0.407.0 `dist/esm/icons/<name>.js`。
// ═══════════════════════════════════════════════════════════════════════════

/**
 * lucide `file-text` — 20×20 / sw2
 *
 * Cody Today 的「晨报」「会话回复」「邮箱」三类卡的图标
 * （安卓 `Icons.Outlined.Description` / `Icons.Filled.Email` 归到文档类）。
 * path: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" +
 *   "M14 2v4a2 2 0 0 0 2 2h4" + "M10 9H8" + "M16 13H8" + "M16 17H8"。
 */
export function DocumentIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </svg>
  );
}

/**
 * lucide `mail` — 20×20 / sw2
 *
 * Cody Today 的「邮箱」tab 图标（安卓 `Icons.Filled.Email`）。
 * path: rect(2,4,20,16,rx2) + "m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"。
 */
export function MailIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}

/**
 * lucide `trending-up` — 20×20 / sw2
 *
 * Cody Today 的「股票」tab / 股票卡图标
 * （安卓 `Icons.Outlined.ShowChart`）。
 * path: "M22 7 13.5 15.5 8.5 10.5 2 17" + "M16 7h6v6"。
 */
export function StockIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M22 7 13.5 15.5 8.5 10.5 2 17" />
      <path d="M16 7h6v6" />
    </svg>
  );
}

/**
 * lucide `footprints` — 20×20 / sw2
 *
 * Cody Today 的「运动」tab / 运动卡图标
 * （安卓 `Icons.Outlined.DirectionsRun`）。
 * path: "M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z" +
 *   "M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z" +
 *   "M16 17h4" + "M4 13h4"。
 */
export function RunIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 0 1-4 0Z" />
      <path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 0 0 4 0Z" />
      <path d="M16 17h4" />
      <path d="M4 13h4" />
    </svg>
  );
}

/**
 * lucide `bed` — 20×20 / sw2
 *
 * Cody Today 的「睡眠」tab / 睡眠卡图标
 * （安卓 `Icons.Outlined.Bedtime`）。
 * path: "M2 4v16" + "M2 8h18a2 2 0 0 1 2 2v10" +
 *   "M4 12h6v4h8" + "M10 12v-2a2 2 0 0 0-2-2H4"。
 */
export function BedtimeIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M2 4v16" />
      <path d="M2 8h18a2 2 0 0 1 2 2v10" />
      <path d="M4 12h6v4h8" />
      <path d="M10 12v-2a2 2 0 0 0-2-2H4" />
    </svg>
  );
}


// ════════════════════════════════════════════════════════════
// T-288 · 机器信来源分类图标 (2026-12-01)
// ════════════════════════════════════════════════════════════
//
// 契约 `docs/design/machine-notice-render-contract-2026-12-01.md` §3 要求
// 「按 notice_kind 选图标」：
//
//   · ⚡ Bolt   —— claude_code / background_task / machine_event
//   · 🤖 Robot  —— my_cody / other_cody_session
//   · ⏰ Clock —— cron  (复用既有的 `ClockIcon`)
//
// ⚠️ **抽取铁律照旧**：path 逐字取自 lucide v0.407.0，尺寸 / strokeWidth 各自独立
//    （同名不同形 → 分开导出；这里两个是新形，不与既有图标合并）。

/**
 * lucide `zap` — 16×16 / sw2
 *
 * 机器信来源图标 · ⚡（claude_code / background_task / machine_event）。
 *
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/zap.js`:
 *   "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"。
 */
export function BoltIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
    </svg>
  );
}

/**
 * lucide `bot` — 16×16 / sw2
 *
 * 机器信来源图标 · 🤖（my_cody / other_cody_session）。
 *
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/bot.js`:
 *   rect(4,2,16,16,rx2) · "M12 8v4" · "M8 12h.01" · "M16 12h.01" ·
 *   "M2 13h2" · "M20 13h2" · "M4 6V4a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2"。
 */
export function RobotIcon({ className, size = 16, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="16" height="16" x="4" y="2" rx="2" />
      <path d="M12 8v4" />
      <path d="M8 12h.01" />
      <path d="M16 12h.01" />
      <path d="M2 13h2" />
      <path d="M20 13h2" />
      <path d="M4 6V4a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ★ [B7a · 2026-12-02] 「我的电脑」设备状态卡图标
//
//   安卓那张卡用 `Icons.Rounded.Computer`；PC 不引 lucide-react
//   (AGENTS.md 红线：不许动 package.json) ⇒ 这里手写 path。
//   path 逐字取自 lucide v0.407.0 `dist/esm/icons/computer.js`
//   (取自 gacode-web/node_modules/lucide-react@v0.407.0 —— 仓内唯一的权威副本)。
// ═══════════════════════════════════════════════════════════════════════════

/**
 * lucide `computer` — 20×20 / sw2
 *
 * 「我的电脑」设备状态卡的图标（安卓 `Icons.Rounded.Computer` 同款）。
 * path 逐字取自 lucide v0.407.0 `dist/esm/icons/computer.js`:
 *   rect(14×8, x=5, y=2, rx=2) · rect(20×8, x=2, y=14, rx=2) ·
 *   "M6 18h2" · "M12 18h6"。
 */
export function ComputerIcon({ className, size = 20, strokeWidth = 2 }: GlyphProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <rect width="14" height="8" x="5" y="2" rx="2" />
      <rect width="20" height="8" x="2" y="14" rx="2" />
      <path d="M6 18h2" />
      <path d="M12 18h6" />
    </svg>
  );
}
