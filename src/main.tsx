import React from "react";
import { createRoot } from "react-dom/client";
// ★ [T-206] 全局兜底: 任一渲染异常不再让整棵树卸载成纯黑屏, 并落盘取证。
import { ErrorBoundary } from "./components/ui/ErrorBoundary";
import { diagLog } from "./lib/diag";
import { App } from "./App";
import "./styles/globals.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root container #root not found in index.html");
}

// ★ [T-206] 非 React 抛错 / 未处理 Promise 拒绝也要落盘。
//   只在入口安装一次; 只记错误类型/消息/来源, 绝不记用户正文或请求体。
window.addEventListener("error", (event) => {
  const msg = String(event.message ?? "").slice(0, 500);
  const src = String(event.filename ?? "").slice(0, 300);
  diagLog("window-error", `msg=${msg} src=${src} line=${event.lineno ?? 0}`);
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason as { name?: string; message?: string } | undefined;
  diagLog(
    "unhandled-rejection",
    `name=${reason?.name ?? "Unknown"} msg=${String(reason?.message ?? reason ?? "").slice(0, 500)}`,
  );
});

const root = createRoot(container);
root.render(
  <React.StrictMode>
    <ErrorBoundary
      title="页面出错了"
      description="请点下方重试; 若反复出现, 请反馈给开发者"
    >
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
