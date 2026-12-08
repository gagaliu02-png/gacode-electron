/**
 * routes/Browser.tsx — 浏览器**旧路由薄壳**（T-335-pc）
 *
 * 浏览器完整实现已抽到 `components/browser/BrowserPane.tsx`（侧边栏 `browser`
 * tab 也渲染同一个组件）—— 这里只留 `<BrowserPane />`，保证旧 `/browser` 链接
 * 还能用，且不会有两份实现漂移。
 */

import { BrowserPane } from "../components/browser/BrowserPane";

export function Browser() {
  return <BrowserPane />;
}
