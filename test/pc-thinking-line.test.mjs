// [PC-20261207-06] thinking/tool 过程行「无背景细线」契约（离线源码断言）。
//
// 防止回退成用户截图里的浅蓝底边框卡片：
//   F1 外层容器不含 rounded-*/bg-*/border 卡片组合
//   F2 四种文案分支都在（思考/工具/两者/兜底）
//   F3 data-testid 与 208px 限高仍保留
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const src = readFileSync(join(HERE, "..", "src/components/chat/ExecutionTimeline.tsx"), "utf8");

test("F1 外层容器不是浅底边框卡片", () => {
  // 取 return 后第一个外层 div（data-testid 所在那一行附近的 className）
  const idx = src.indexOf('data-testid="execution-timeline"');
  assert.ok(idx > 0, "找不到 data-testid=execution-timeline");
  const around = src.slice(Math.max(0, idx - 400), idx + 200);
  for (const bad of ["rounded-md", "bg-bg-sunken", "border border-border", "overflow-hidden"]) {
    assert.ok(!around.includes(bad), `外层又出现了卡片样式：${bad}`);
  }
  assert.ok(around.includes("text-xs text-fg-muted"), "外层应是无背景细线行容器");
});

test("F1b 思考行与正文之间有明确空隙", () => {
  const idx = src.indexOf('data-testid="execution-timeline"');
  const around = src.slice(Math.max(0, idx - 400), idx + 200);
  // 正文（Markdown）自己不带上边距 ⇒ 间距只能由思考行给。
  // 没有底部间距时，思考行会紧贴正文，看起来像正文的第一行（用户报障）。
  assert.ok(/\bmb-\d/.test(around), "思考行外层必须带底部间距（mb-*），否则会贴住正文");
});

test("F2 四种文案分支都在（对齐 MiniMax 观感）", () => {
  for (const tpl of [
    "已深度思考（${thinking} 次）· 调用了 ${tool} 个工具",
    "已深度思考（${thinking} 次）",
    "调用了 ${tool} 个工具",
    "个步骤",
  ]) {
    assert.ok(src.includes(tpl), `缺少文案分支：${tpl}`);
  }
  // 旧文案不许残留
  assert.ok(!src.includes("思考 ${thinking} 次 · 工具 ${tool} 次"), "旧卡片文案仍残留");
});

test("F3 关键 hook 与限高仍保留", () => {
  assert.ok(src.includes('data-testid="execution-timeline"'), "端到端冒烟 hook 丢失");
  assert.ok(/maxHeight:\s*208/.test(src), "208px 限高丢失");
  assert.ok(src.includes("overflow-y-auto"), "限高容器必须可滚动");
  assert.ok(src.includes("border-l border-border/40"), "展开区应有左侧细竖线体现层级");
});

test("F4 折叠态不渲染明细（T-156 懒挂载）", () => {
  assert.ok(src.includes("{expanded && loading ?"), "loading 占位仍应只在 expanded 时挂载");
  assert.ok(src.includes(") : expanded ? ("), "明细仍应只在 expanded 时挂载");
});
