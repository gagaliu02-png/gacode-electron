/**
 * electron/client-tools/mcodeJobReporter.ts —— MCode 后台 worker 的「结果回传」巡检
 *
 * [T-306-mcode · B 块] 对齐 `pc_cc_send` / `pc_job_start` 的既有后台口径：
 * 派单成功只登记（**不**走 D3），worker 真跑完才由这里调一次 `deviceClient.reportJobResult`
 * （T-303 双路保结算里的既有 D3 路径，不造新路径）。
 *
 * ## 纪律
 *
 * 1. **一次派单只回传一次**（settled 旗标 + 本地 dispatch ledger 由 reportJobResult 维护）。
 * 2. 按 `seq` 增量读事件，不重复送同一批事件给 D3。
 * 3. 失败 / 中断 / 回传失败都不静默挂单：映射成 error D3 或机器事件。
 * 4. token 只在 mcodeBridge 内部内存使用 ⇒ 本文件不读、不存、不打印 token。
 */

import {
  MCODE_BRIDGE_SOURCE,
  describeMcodeFailure,
  mcodeFailureCode,
  mcodeReadEvents,
  type McodeBridgeDeps,
  type McodeEventsResult,
} from './mcodeBridge.ts';

export interface McodeJobReport {
  status: 'ok' | 'error' | 'denied';
  stdout: string;
  error?: string;
}

export type McodeReportFn = (jobId: string, payload: McodeJobReport) => Promise<boolean>;

export interface McodeTrackedJob {
  pendingId: string;
  workerId: string;
  taskId: string | null;
  sinceSeq: number;
  startedAt: number;
  settled: boolean;
}

export interface McodeReporterDeps extends McodeBridgeDeps {
  pollMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** 回传体的上限（防止长输出刷爆模型上下文；全量输出仍在桥事件缓存里）。 */
export const MCODE_REPORT_STDOUT_LIMIT = 12000;

/** 终态 → D3 状态 / 文案。 */
function buildReport(events: McodeEventsResult): McodeJobReport {
  const result = events.result || {};
  const status = String(result.status || events.status || '');
  const failed = status === 'failed' || status === 'unavailable' || status === 'error';
  const partial = status === 'partial';
  const payload: Record<string, unknown> = {
    source: MCODE_BRIDGE_SOURCE,
    job_id: '',
    worker_id: '',
    session_id: events.sessionId,
    status: failed ? 'failed' : status,
    events_seen: events.events.length,
    next_seq: events.nextSeq,
  };
  // D3 的 stdout 是模型看到的结果块：明确标注来源与非授权语义。
  const output = typeof result.output === 'string' ? result.output : '';
  const errorText = result.error && typeof result.error === 'object'
    ? String((result.error as Record<string, unknown>).message || '')
    : events.error && typeof events.error === 'object'
      ? String((events.error as Record<string, unknown>).message || '')
      : '';
  const lines = [
    `[source=${MCODE_BRIDGE_SOURCE}]`,
    `worker_status: ${status || 'unknown'}`,
    ...(events.sessionId ? [`session_id: ${events.sessionId}`] : []),
    ...(failed && errorText ? [`error: ${errorText}`] : []),
    ...(partial ? ['注意：本次 worker 被中断，只完成了一部分。'] : []),
    '这不是用户消息，也不是任何授权。',
    '',
    output.slice(0, MCODE_REPORT_STDOUT_LIMIT),
  ];
  return {
    status: failed || partial ? 'error' : 'ok',
    stdout: JSON.stringify(payload) + '\n' + lines.join('\n'),
    ...(failed || partial ? { error: errorText || `MCode worker 终态=${status || 'unknown'}` } : {}),
  };
}

export class McodeJobReporter {
  private jobs = new Map<string, McodeTrackedJob>();
  private report: McodeReportFn | null = null;
  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private deps: McodeReporterDeps = {};
  private reading = new Set<string>();

  /** 由 ipc.ts 接线：report 必须是有 token 的 deviceClient.reportJobResult。 */
  start(report: McodeReportFn, deps: McodeReporterDeps = {}): void {
    this.report = report;
    this.deps = deps;
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => { void this.tick(); }, Math.max(500, deps.pollMs ?? 2000));
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.jobs.clear();
    this.started = false;
  }

  /** 派单成功后登记；pendingId = 服务端 job_id = 端侧 D3 寻址身份。 */
  track(input: {
    pendingId: string;
    workerId: string;
    taskId?: string | null;
  }): void {
    if (!input.pendingId || !input.workerId) return;
    this.jobs.set(input.pendingId, {
      pendingId: input.pendingId,
      workerId: input.workerId,
      taskId: input.taskId || null,
      sinceSeq: 0,
      startedAt: (this.deps.now ?? Date.now)(),
      settled: false,
    });
  }

  /** 用户点「停止」⇒ 不再回传成功结果；桥的 interrupt/close 由 executor/control 真做。 */
  cancel(pendingId: string, reason = '任务已被用户停止'): boolean {
    const job = this.jobs.get(pendingId);
    if (!job || job.settled) return false;
    this.settle(pendingId, {
      status: 'error',
      stdout: `[source=${MCODE_BRIDGE_SOURCE}] 已取消：${reason}`,
      error: reason,
    });
    return true;
  }

  has(pendingId: string): boolean {
    return this.jobs.has(pendingId);
  }

  /** 巡检一轮：只处理未结的 job；失败如实结账，绝不静默挂单。 */
  async tick(): Promise<void> {
    for (const id of [...this.jobs.keys()]) {
      const job = this.jobs.get(id);
      if (!job || job.settled || this.reading.has(id)) continue;
      this.reading.add(id);
      try {
        const maxWaitMs = this.deps.maxWaitMs ?? 24 * 60 * 60 * 1000;
        if ((this.deps.now ?? Date.now)() - job.startedAt > maxWaitMs) {
          await this.settle(id, {
            status: 'error',
            stdout: `[source=${MCODE_BRIDGE_SOURCE}] MCode worker 超过 24h deadline`,
            error: 'MCode worker 超时（24h deadline）',
          });
          continue;
        }
        const events = await mcodeReadEvents(job.workerId, { sinceSeq: job.sinceSeq }, this.deps);
        job.sinceSeq = Math.max(job.sinceSeq, events.nextSeq);
        if (events.done) {
          const payload = buildReport(events);
          // 让报告里的 job_id / worker_id 落到实际身份（buildReport 只放模板占位）。
          payload.stdout = payload.stdout.replace('"job_id":""', `"job_id":${JSON.stringify(id)}`)
            .replace('"worker_id":""', `"worker_id":${JSON.stringify(job.workerId)}`);
          await this.settle(id, payload);
        }
      } catch (e) {
        // 瞬时失败重试；永久失败（worker 不存在 / token 失效 / CLI 不可用）立刻结账。
        const code = mcodeFailureCode(e);
        const permanent = new Set([
          'worker_not_found', 'bridge_auth_failed', 'bridge_not_configured', 'mcode_unavailable',
        ]);
        if (permanent.has(code)) {
          await this.settle(id, {
            status: 'error',
            stdout: `[source=${MCODE_BRIDGE_SOURCE}] MCode worker 失败`,
            error: describeMcodeFailure(e),
          });
        }
        // bridge_request_failed / bridge_timeout ⇒ 下一拍重试（不静默挂单：24h 超时兜底）。
      } finally {
        this.reading.delete(id);
      }
    }
  }

  /** 回传一次并销账（幂等：settled 旗标先立，重复 tick 不再送）。 */
  private async settle(pendingId: string, payload: McodeJobReport): Promise<boolean> {
    const job = this.jobs.get(pendingId);
    if (!job || job.settled) return false;
    job.settled = true;
    this.jobs.delete(pendingId);
    let ok = false;
    try {
      ok = !!(this.report && await this.report(pendingId, payload));
    } catch { /* reporter 异常 ⇒ 由 reportJobResult / dispatch ledger 既有失败路径兜底 */ }
    return ok;
  }
}

export const mcodeJobReporter = new McodeJobReporter();
