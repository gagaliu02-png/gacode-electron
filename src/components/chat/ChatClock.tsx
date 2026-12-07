/**
 * 统一的「当前时间」心跳（PC-20261207-05 · 阶段 5）
 *
 * 病根：每个 assistant 气泡各自开 `setInterval(…, 1000)` 来推进「已运行 N 秒」的秒表。
 * 一个长会话里有 N 条在跑/曾跑过的气泡 ⇒ N 个定时器,每个都触发一次组件重渲染。
 *
 * 修法：**一个** `ChatClockProvider` 每秒 tick 一次, 通过 context 下发 `nowMs`;
 * 只有真正需要秒表的气泡消费它。没有 provider 时（单元测试 / 独立渲染）消费方拿到
 * `null` ⇒ 回落成「不自动推进」的静态值, 不会自己开定时器。
 *
 * 为兼容既有调用方式, 这一步**不要求**调用方立刻接 provider: `useChatNow()` 在无
 * provider 时返回 `null`, 气泡据此退回旧行为（只是不再每秒刷新, 秒表停住）。
 * 父层（ChatDetail / MessageList）接 provider 后, 秒表恢复每秒刷新, 但全局只有 1 个定时器。
 */
import * as React from "react";

const ChatClockContext = React.createContext<number | null>(null);

export interface ChatClockProviderProps {
  /** 是否推进时钟（一般 = 页面里有流式消息）。false 时不挂定时器。 */
  running: boolean;
  /** 推进间隔（毫秒），默认 1000。 */
  intervalMs?: number;
  children: React.ReactNode;
}

/**
 * 提供全页面统一的时间心跳。
 *
 * ⚠️ `running` 为 false 时**不创建**定时器（空闲会话零开销）; 从 false→true 时立刻
 * 对齐一次当前时间, 避免第一秒显示旧值。
 */
export function ChatClockProvider({
  running,
  intervalMs = 1000,
  children,
}: ChatClockProviderProps): React.ReactElement {
  const [nowMs, setNowMs] = React.useState<number>(() => Date.now());
  React.useEffect(() => {
    if (!running) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [running, intervalMs]);
  return (
    <ChatClockContext.Provider value={running ? nowMs : null}>
      {children}
    </ChatClockContext.Provider>
  );
}

/**
 * 读统一的当前时间。
 * @returns 毫秒时间戳; 无 provider 或 provider 未运行时为 `null`。
 */
export function useChatNow(): number | null {
  return React.useContext(ChatClockContext);
}
