/**
 * electron/client-tools/ccResultCollector.ts —— 「端侧兜底」采集器（T-154-cc）
 *
 * ## 它补的是哪个洞（2026-11-25 事故）
 *
 * gaclaw 业务会话 1192 用 `pc_cc_new` 开了个常驻 Claude Code 会话 `b0f8568c…`，
 * 那条会话**确实查完了**，20:17:14 在自己的 transcript 里输出了完整的结果块
 * （`===GACLAW_RESULT_START===`，`task_id=307b819a`）——
 * **但这个结果从没送到服务端**：307b819a 在 gaclaw `out.log` / `audit/*.jsonl` /
 * unified-api 日志里 **0 命中**，1192 的消息流停在 20:14:49。
 *
 * 断链有三条（详见 TASK_BOARD.md `T-154-cc`）：
 *
 *   1. `pc_cc_control(notify_when_idle)` 注册的是 **diagnostic** 订阅 ——
 *      `claudeCodePeerInbox.ts` 的 diagnostic 分支只打一行日志就 `return`，
 *      **永远不会去 transcript 取结果回传**。
 *   2. 注入契约里承诺的「输出标准结果块，**由端侧兜底**」**根本没有实现** ——
 *      `findResultBlockByTaskId` 全仓只有一个调用点（`deviceClient.ts` 的
 *      `peerJobManager`），而 peerJobManager **只有 `pc_cc_send` 才会 track/bind**。
 *   3. `pc_cc_append` 按设计就是 fire-and-forget（不订阅回报、不回传）。
 *
 * ⇒ 本模块就是那条**缺失的兜底采集器**。
 *
 * ## 语义：inbox 回投（不是 D3）
 *
 * 采集到结果后，**投回业务会话的收件箱**（`POST /api/v1/devices/cc/messages`），
 * 由服务端**另起一轮**把结论送进同一个会话 —— 与 `pc_cc_send` 的用户可见效果一致
 * （「结果会在新的一轮里读到」），但**不占用服务端 pending**：
 *
 * - `pc_cc_send` 的 pending 由服务端持有，结果走 D3（`reportJobResult`）；
 * - `notify_when_idle` / `pc_cc_new` 是**同步**工具 ⇒ 服务端 pending 在工具返回时
 *   就已结清（端侧会收到「结果已结过（409）」）⇒ **不能再走 D3**。
 *
 * ⇒ 本模块走 inbox（`kind=agent_message` / `fromKind=agent`）⇒
 *   **不冒用户气泡、不授权、只是协作消息**（服务端固定写这层身份，客户端不可伪造）。
 *
 * ⚠️ 任务号（`taskId`）若命中服务端**未结**的 dispatch/work unit，
 *    服务端会把它判成 `work_unit_result`（`fromKind=work_unit`）—— 那更好，
 *    本模块照常投即可，不必区分。
 *
 * ## 为什么必须**轮询**而不是只等 notice
 *
 * 实测（2026-11-25）：端侧 peer inbox 在**整个 12 天**的 `client-tools.log` 里
 * **0 条 `[cc-peer-inbox]` 日志** ⇒ CLI 的 `peer_idle_notice` 压根没来过
 * （inbox 自己是正常发布的：key 文件在、管道在）。
 * ⇒ 只靠 notice 触发 ⇒ 结果永远采不到 ⇒ **必须自己轮询 transcript**。
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readAssistantTextInFile, findResultBlockInFile } from './claudeCodeResultWatcher.ts';
import { parseGaclawResultBlocks } from './claudeResultFormat.ts';
import { findSession } from './claudeCodePeer.ts';
import { transcriptPath } from './claudeCodeSession.ts';
import { peerLog } from './peerLog.ts';

/**
 * 找这个会话的 transcript 文件。
 *
 * ⚠️ **会话可能已经没了**（被关掉 / 被空闲巡检回收）⇒ `~/.claude/sessions/<pid>.json`
 *   随进程退出一起消失 ⇒ 按登记项算路径的路走不通。
 * ⇒ 兜底：全盘扫 `~/.claude/projects/<任意目录名>/<sessionId>.jsonl`
 *   ⇒ **会话死了也捞得到结论**（这正是 T-154-cc 事故里最关键的一步）。
 */
export function resolveTranscript(sessionId: string): string | null {
  if (!sessionId) return null;
  try {
    const rec = findSession(sessionId);
    if (rec) {
      const p = transcriptPath(rec);
      if (p) return p;
    }
  } catch { /* 登记项读不到 ⇒ 走兜底 */ }
  try {
    const dir = path.join(os.homedir(), '.claude', 'projects');
    for (const d of fs.readdirSync(dir)) {
      const p = path.join(dir, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* 扫不到 ⇒ 没有 transcript */ }
  return null;
}

/** 轮询间隔（毫秒）。 */
export const COLLECTOR_POLL_MS = Number(process.env.CC_COLLECTOR_POLL_MS ?? 10_000);

/** 单条采集的最长等待（毫秒）—— 超时也要回一条「没拿到结果」，不许让对端干等。
 *
 * ★ [T-175] **2 小时 → 24 小时**（对齐服务端派单账 TTL / peer job deadline）。
 *
 *   ## 为什么改
 *
 *     原值 2 小时 ⇒ 超长任务（跑超过 2 小时）在**结果块还没出来**时，
 *     采集器就超时回一条「未回结果」⇒
 *       · 横幅清了，但 Cody 收到的是**失败摘要**而不是真结论；
 *       · 真结论还躺在 transcript 里，得手动去捞。
 *     ⇒ 而服务端那侧的窗口都是 24 小时（派单账 TTL / peer job deadline）
 *     ⇒ 端侧 2 小时比服务端短 ⇒ **端侧先放弃** ⇒ 口径不一致。
 *
 *   ⚠️ 仍是 env 可配（`CC_COLLECTOR_TIMEOUT_MS`）⇒ 线上要临时调短/调长不用发版。
 *   ⚠️ 超时**依然会回一条**（`settleWithNotice`）⇒ 横幅照样会清 ⇒ 不会永远挂着。
 */
export const COLLECTOR_DEFAULT_TIMEOUT_MS = Number(
  process.env.CC_COLLECTOR_TIMEOUT_MS ?? 24 * 60 * 60 * 1000,
);

/**
 * 「会话登记项暂时找不到」的宽限期（毫秒）。
 *
 * `claude --bg` 返回后，daemon worker 是异步拉起来的：
 * `claude agents --json` 可能已能看到会话（`pc_cc_new` 据此登记采集器），
 * 但 `~/.claude/sessions/<pid>.json` 要等 worker 真正启动后才写出来。
 * 2026-12-15 实测（pendingId 4e20493e…）：登记后 2 秒采集器 tick，`findSession()`
 * 为空 ⇒ 立刻发「未回结果」⇒ 该消息把 unified 的 sync 派单结算成 succeeded
 * ⇒ 真实 D3 结果回来拿 409、不再转发 gaclaw ⇒ gaclaw waiter 120s 超时判 error。
 * ⇒ 单次为空不能立刻判「会话没了」：要连续缺失超过宽限期才收场。
 * 可用 `CC_COLLECTOR_MISSING_GRACE_MS` 覆盖。
 */
export const COLLECTOR_MISSING_GRACE_MS = Number(
  process.env.CC_COLLECTOR_MISSING_GRACE_MS ?? 60_000,
);

/** 服务端收件箱单条上限（unified-api `inbox.MAX_CONTENT`）。 */
const MAX_CONTENT = 20000;

/** 一条待采集的登记。 */
export interface CollectorJob {
  /** 登记 key。 */
  key: string;
  /** 目标 Claude Code 会话 id。 */
  sessionId: string;
  /** 结果块里必须带的 task_id。 */
  taskId: string;
  /** transcript 基线字节偏移。 */
  sinceOffset: number;
  /** 回投到哪个 gaclaw 业务会话。 */
  businessSessionId: string;
  /** 供服务端 fromId 用的 CC 会话 id（可空）。 */
  ccSessionId: string | null;
  /** 起始时刻。 */
  startedAt: number;
  /** 截止时刻。 */
  deadlineAt: number;
  /** 已经投递过？ */
  settled: boolean;
  /** 最近一次增量读到的正文（兜底用）。 */
  lastText: string;
  /** 第一次发现会话登记项缺失的时刻（ms epoch）；会话在 ⇒ 重置为 null。 */
  missingSince: number | null;
  /** 会话缺失宽限期（毫秒）—— 连续缺失超过它才判「会话没了」。 */
  missingGraceMs: number;
}

/** 一次回投的内容。 */
export interface CollectorDelivery {
  /** 目标业务会话 id。 */
  businessSessionId: string;
  /** 正文。 */
  content: string;
  /** 任务号（服务端据此判 work_unit_result / agent_message）。 */
  taskId: string;
  /** 幂等键（服务端按 session 隔离）。 */
  idempotencyKey: string;
  /** 来源 CC 会话 id。 */
  ccSessionId: string | null;
}

/** 回投回执（T-166 · D2）：`duplicate=true` 表示同 task_id 的 MCP 回报已落 inbox，服务端幂等吞掉了本次投递。 */
export interface CollectorDeliveryReceipt {
  /** 服务端收下了（或幂等命中）？ */
  ok: boolean;
  /** 幂等命中：同 (session, task_id) 已有信 ⇒ 本次被吞，正文没变。 */
  duplicate: boolean;
}

/** 回投函数（由主进程注入 —— 端侧要拿设备 token 才能调服务端）。 */
export type CollectorDeliverer = (d: CollectorDelivery) => Promise<CollectorDeliveryReceipt>;

/** 登记入参。 */
export interface CollectorOptions {
  /** 目标 Claude Code 会话 id。 */
  sessionId: string;
  /** 结果块里必须带的 task_id。 */
  taskId: string;
  /** transcript 基线（不传 = 0 ⇒ 从头扫）。 */
  sinceOffset?: number;
  /** 回投到哪个 gaclaw 业务会话（必填 —— 没有它就无处可投）。 */
  businessSessionId: string;
  /** 供 fromId 用的 CC 会话 id。 */
  ccSessionId?: string | null;
  /** 最长等待（毫秒）。 */
  timeoutMs?: number;
  /** 会话缺失宽限期（毫秒）—— 测试可传 0 恢复「缺失即通知」。 */
  missingGraceMs?: number;
}

/** 采集器（单例）。 */
class CcResultCollector {
  private jobs = new Map<string, CollectorJob>();
  private deliver: CollectorDeliverer | null = null;
  private timer: NodeJS.Timeout | null = null;
  /**
   * ★ [T-174-ccreport] 已经投递过的**结论指纹**（同一会话内）。
   *
   * ## 它治的是哪一种重复投递（生产实证）
   *
   *   同一个常驻会话上会**同时挂着多条采集登记**（实测单会话最多 8 条并发未结）。
   *   当目标会话把**同一份结论**分别按不同 `task_id` 各写一个结果块
   *   （实测：`pc_bash` 结论一条本地版、一条已上线版，正文完全相同；
   *    另一个会话里同一段正文出现 5 个不同 task_id）⇒
   *   每条登记都会命中「自己的」那块 ⇒ **同一份结论投多封**（用户看到 T-171 那种 4 封）。
   *
   *   ⚠️ 服务端幂等键是 `sessionId:idempotencyKey`，而采集器的键是 task_id
   *     ⇒ 服务端**吞不掉**这种「同正文、不同 task_id」的重复 ⇒ 只能端侧挡。
   *
   * ## 判据：正文指纹完全相同（保守）
   *
   *   只挡「summary + result 逐字相同」的投递；正文有任何差异都照常投
   *   ⇒ 不会把「补充版 / 修正版」误吞。键里带会话 + 业务会话
   *   ⇒ 不同会话/不同业务会话之间互不影响。
   */
  private deliveredFingerprints = new Map<string, { taskId: string; at: number }>();

  /**
   * 指纹记忆的有效期（毫秒）。
   *
   * ⚠️ 必须有 TTL：采集器是**进程级单例**，长跑几天不清就会一直涨。
   *   取 6h —— 足够覆盖「同一会话同一结论被不同 task_id 重复补投」的窗口，
   *   又不会把一周前的旧结论拿来挡住新派单。
   */
  private static readonly FINGERPRINT_TTL_MS = 6 * 60 * 60 * 1000;

  /** 结论指纹（会话 + 业务会话 + 正文；正文逐字相同才算同一个）。 */
  private fingerprintOf(job: CollectorJob, body: string): string {
    return `${job.sessionId}\u0000${job.businessSessionId}\u0000${body}`;
  }

  /** 清掉过期指纹（每次登记/投递时顺手做，避免无界增长）。 */
  private pruneFingerprints(now = Date.now()): void {
    for (const [k, v] of this.deliveredFingerprints) {
      if (now - v.at > CcResultCollector.FINGERPRINT_TTL_MS) this.deliveredFingerprints.delete(k);
    }
  }

  /** 清空指纹记忆（**只给测试用**：单例跨用例共享，需要隔离）。 */
  resetDedupeForTest(): void {
    this.deliveredFingerprints.clear();
  }

  /** 注入回投函数（主进程启动时接线）。 */
  start(deliver: CollectorDeliverer): void {
    this.deliver = deliver;
    this.ensureTimer();
  }

  /**
   * 立刻跑一轮采集。
   *
   * ⚠️ 正常运行时由定时器驱动；这个口子给**测试**用（单测里等 10s 不现实），
   *    顺带也能当「立刻催一次」的手动闸门用。
   */
  async tickNow(): Promise<void> {
    await this.tick();
  }

  /** 当前登记条数（诊断用）。 */
  get size(): number {
    return this.jobs.size;
  }

  /**
   * ★ [T-302] 查这个 Claude Code 会话是由哪个业务会话在管。
   *
   * ## ⚠️ 这只是**兜底**，不是绑定账的真相
   *   · 采集登记**结算后即删** ⇒ 长跑的常驻会话往往已经查不到 ⇒ 路由会漏。
   *   · 真正的绑定账是 `ccSessionBinding.ts`（独立、持久）⇒ 这里只作补充。
   *   · 两者都查不到 ⇒ 返回 null ⇒ hook **不转题** ⇒ 交回 VC 原卡片
   *     （绝不把不相干的提问塞给 Cody）。
   */
  boundBusinessSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;
    const key = String(sessionId);
    let hit: CollectorJob | null = null;
    for (const job of this.jobs.values()) {
      if (job.sessionId !== key && job.ccSessionId !== key) continue;
      if (!job.businessSessionId) continue;
      if (!hit || job.startedAt >= hit.startedAt) hit = job;
    }
    return hit ? hit.businessSessionId : null;
  }

  /**
   * 登记一条采集。
   *
   * @returns 登记 key（取消时用）。
   */
  register(opts: CollectorOptions): string {
    if (!opts || !opts.sessionId || !opts.taskId || !opts.businessSessionId) {
      throw new Error('采集登记缺 sessionId / taskId / businessSessionId');
    }
    const now = Date.now();
    const key = `cc-collect:${opts.sessionId}:${opts.taskId}`;
    const job: CollectorJob = {
      key,
      sessionId: opts.sessionId,
      taskId: opts.taskId,
      sinceOffset: Number(opts.sinceOffset) || 0,
      businessSessionId: opts.businessSessionId,
      ccSessionId: opts.ccSessionId ?? opts.sessionId,
      startedAt: now,
      deadlineAt: now + (Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : COLLECTOR_DEFAULT_TIMEOUT_MS),
      settled: false,
      lastText: '',
      missingSince: null,
      missingGraceMs: Number.isFinite(Number(opts.missingGraceMs)) && Number(opts.missingGraceMs) >= 0
        ? Number(opts.missingGraceMs)
        : COLLECTOR_MISSING_GRACE_MS,
    };
    this.jobs.set(key, job);
    this.ensureTimer();
    peerLog('cc-collect', '登记采集 ' + JSON.stringify({
      key, session_id: job.sessionId, task_id: job.taskId,
      business_session_id: job.businessSessionId, since_offset: job.sinceOffset,
    }));
    return key;
  }

  /** 取消一条采集（用户停止 / 会话被显式关闭）。 */
  cancel(key: string): boolean {
    if (!key) return false;
    const had = this.jobs.delete(key);
    if (had) peerLog('cc-collect', '取消采集 ' + key);
    return had;
  }

  /**
   * 这个 Claude Code 会话**还有没有没回传的结果**。
   *
   * ⚠️ 空闲巡检（`claudeBgSession.sweepIdleBackgroundSessions`）靠它决定
   *    「能不能回收这个常驻会话」—— **还有未回传的结果 ⇒ 不许停**
   *    （否则结论随会话一起被封，见 T-154-cc 事故）。
   */
  hasPendingForSession(sessionId: string): boolean {
    if (!sessionId) return false;
    for (const job of this.jobs.values()) {
      if (job.sessionId === sessionId && !job.settled) return true;
    }
    return false;
  }

  /** 当前所有未回传的采集 key（诊断用）。 */
  pendingKeys(): string[] {
    return [...this.jobs.keys()];
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, COLLECTOR_POLL_MS);
    // ⛔ 绝不吊住主进程（用户关掉 Gacode ⇒ 进程要能干净退出）。
    try { (this.timer as any).unref?.(); } catch { /* ignore */ }
  }

  /** 一轮：扫所有登记，找结果块 ⇒ 回投。 */
  private async tick(): Promise<void> {
    if (this.jobs.size === 0) return;
    for (const job of [...this.jobs.values()]) {
      if (job.settled) continue;
      try {
        await this.tickOne(job);
      } catch (e) {
        peerLog('cc-collect', '采集异常 ' + job.key + ': ' + (e as Error).message);
      }
    }
  }

  private async tickOne(job: CollectorJob): Promise<void> {
    const now = Date.now();

    // ① 结果块（主路径）：按 task_id 在 transcript 里精确反查。
    //    ⚠️ 用「按文件」的版本 ⇒ 会话已经没了也照样能捞到（见 resolveTranscript）。
    const file = resolveTranscript(job.sessionId);
    const hit = file ? findResultBlockInFile(file, job.taskId) : null;
    if (hit) {
      await this.settleWithResult(job, hit);
      return;
    }

    // ② 增量读（顺带记住正文，供「没出结果块」时兜底）。
    if (file) {
      const { text, newOffset } = readAssistantTextInFile(file, job.sinceOffset);
      if (newOffset > job.sinceOffset) job.sinceOffset = newOffset;
      if (text) {
        job.lastText = job.lastText ? `${job.lastText}\n${text}` : text;
        // ★ [T-174-ccreport] 一条补全里可能有多个 task_id 的结果块 ⇒ 按本登记的 task_id 精确挑。
        // ⚠️ 挑不到就**继续等**，不许退回「第一个块」（那会把别的任务的结论当成自己的）。
        const parsed = parseGaclawResultBlocks(text).find((b) => b.task_id === job.taskId);
        if (parsed) {
          await this.settleWithResult(job, parsed);
          return;
        }
      }
    }

    // ③ 会话没了（被外部关掉 / 被回收）⇒ 收场，别让对端干等到超时。
    //    ⚠️ 但**先确认 transcript 里确实没有结果块**（见 ①）⇒
    //    「结论就在 transcript 里」的情况不会被误判成「没结果」。
    //    ⚠️ 单次找不到**不能**立刻收场（会话刚建/worker 还没写登记项的窗口）——
    //    要连续缺失超过 `missingGraceMs` 才判「会话没了」。
    if (!findSession(job.sessionId)) {
      if (job.missingSince == null) job.missingSince = now;
      if (now - job.missingSince >= job.missingGraceMs) {
        await this.settleWithNotice(job, '会话已不在本机运行中（被关闭或被回收）');
        return;
      }
    } else {
      job.missingSince = null;
    }

    // ④ 超时 ⇒ 也要回一条「没拿到结果块」，并给出 transcript 路径。
    if (now >= job.deadlineAt) {
      await this.settleWithNotice(job, `等待 ${Math.round((now - job.startedAt) / 1000)}s 仍未出现 task_id 匹配的结果块`);
    }
  }

  private async settleWithResult(job: CollectorJob, hit: { status?: string; summary?: string; result?: string }): Promise<void> {
    job.settled = true;
    const head = `【端侧 Claude Code 结果 · task_id=${job.taskId} · 会话 ${job.sessionId}】`;
    const body = [
      hit.status ? `status: ${hit.status}` : 'status: completed',
      hit.summary ? `summary: ${hit.summary}` : '',
      'result:',
      hit.result || job.lastText || '(结果块正文为空)',
    ].filter(Boolean).join('\n');
    // ★ [T-174-ccreport] 同一份结论（正文逐字相同）只投一次 —— 见 deliveredFingerprints 的注释。
    const fp = this.fingerprintOf(job, body);
    this.pruneFingerprints();
    const prior = this.deliveredFingerprints.get(fp);
    if (prior) {
      peerLog('cc-collect', '同一结论已投过（正文相同、task_id 不同）⇒ 不再重复投递 ' + JSON.stringify({
        key: job.key,
        task_id: job.taskId,
        already: prior.taskId,
      }));
      this.jobs.delete(job.key);
      return;
    }
    const receipt = await this.push(job, `${head}\n${body}`);
    // ⚠️ 只在**真的投出去**之后才记账：投递失败（ok:false）不记 ⇒ 下一拍还能重试。
    if (receipt.ok) this.deliveredFingerprints.set(fp, { taskId: job.taskId, at: Date.now() });
    peerLog('cc-collect', '结果已回投 ' + JSON.stringify({ key: job.key, ok: receipt.ok, duplicate: receipt.duplicate }));
    this.jobs.delete(job.key);
  }

  private async settleWithNotice(job: CollectorJob, reason: string): Promise<void> {
    job.settled = true;
    const rec = findSession(job.sessionId);
    const file = resolveTranscript(job.sessionId);
    const pathHint = file
      ? `结论可能还在 transcript 里：${file}`
      : (rec ? `会话仍在（status=${rec.status || 'unknown'}）` : '会话已不在本机运行中，且没找到 transcript');
    const content = [
      `【端侧 Claude Code 未回结果 · task_id=${job.taskId} · 会话 ${job.sessionId}】`,
      `原因：${reason}。${pathHint}。`,
      '如需重试，请重新派单；如结论已在 transcript 里，可直接读取。',
    ].join('\n');
    // ★ [T-166 · D2] 失败摘要也按 task_id 走幂等回投：
    //   MCP 回报（mcp__gaclaw__send）用的幂等键**就是 task_id**（生产库 1193:849 实证）。
    //   ⇒ 若目标会话已经用 MCP 报过结果，本次「未回结果」摘要会被服务端幂等吞掉 ⇒
    //     用户看到的是**正确的 MCP 回报**，而不是这条失败摘要；采集器也照常销账。
    //   ⇒ 只改端侧、不动服务端、不加查询端点。
    const receipt = await this.push(job, content);
    if (receipt.duplicate) {
      peerLog('cc-collect', 'MCP 回报已落 inbox，失败摘要被幂等吞掉 ⇒ 静默销账 ' + JSON.stringify({ key: job.key, task_id: job.taskId }));
    } else {
      peerLog('cc-collect', '未回结果已通知 ' + JSON.stringify({ key: job.key, reason, ok: receipt.ok }));
    }
    this.jobs.delete(job.key);
  }

  /** 回投（截断到服务端上限；幂等键固定 ⇒ 重投不会重复投递）。 */
  private async push(job: CollectorJob, content: string): Promise<CollectorDeliveryReceipt> {
    if (!this.deliver) {
      peerLog('cc-collect', '未接线（deliver 为空）⇒ 丢弃 ' + job.key);
      return { ok: false, duplicate: false };
    }
    const text = content.length > MAX_CONTENT ? `${content.slice(0, MAX_CONTENT - 20)}\n…(已截断)` : content;
    try {
      return await this.deliver({
        businessSessionId: job.businessSessionId,
        content: text,
        taskId: job.taskId,
        // ⚠️ 幂等键**就用 task_id 本身**（不加前缀）——
        //   契约里明确要求对方主动回报时也用 task_id 当 idempotencyKey
        //   ⇒ 对方自报 与 端侧兜底采集 **共用一个键** ⇒ 服务端幂等命中 ⇒ **不会重复投递**。
        //   （2026-11-25 实测踩过：对方自报 + 端侧兜底 = 同一个任务投了两次。）
        idempotencyKey: job.taskId,
        ccSessionId: job.ccSessionId,
      });
    } catch (e) {
      peerLog('cc-collect', '回投异常 ' + job.key + ': ' + (e as Error).message);
      return { ok: false, duplicate: false };
    }
  }
}

/** 单例（主进程共享）。 */
export const ccResultCollector = new CcResultCollector();

/** 造一个登记 key（测试 / 外部复用）。 */
export function newCollectorKey(): string {
  return randomUUID();
}
