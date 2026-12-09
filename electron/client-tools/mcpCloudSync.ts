/**
 * electron/client-tools/mcpCloudSync.ts —— [MCP 云端绑定] 端侧上报 / 回读
 *
 * 原则：端侧是唯一真值源。安装、改白名单、删除之后，由本机把 provider 清单
 * （只含 providerId / 工具 schema / 白名单）推给 unified-api，由它转发 gaclaw
 * 对账到 `gaclaw.mcp_user_servers`。云端不承担首次录入。
 *
 * ⛔ 安全边界：command / args / env / cwd 永远不进上报体；服务端拿不到可执行字段。
 * ⛔ 失败不阻断本机安装/删除；下次操作或手动同步会重试。
 * ⚠️ deviceClient 延迟加载：本机快照生成不依赖 electron；测试可直接 import。
 */

import { listProviderTools, readProviders } from './mcpProviders.ts';
import type { McpToolInfo } from './mcpProviders.ts';

export interface McpCloudProvider {
  providerId: string;
  enabled: boolean;
  toolAllowlist: string[];
  tools: McpToolInfo[];
}

export interface McpCloudSnapshot {
  deviceId: string;
  providers: McpCloudProvider[];
}

export interface McpCloudSyncResult {
  ok: boolean;
  error?: string;
  synced?: number;
  bindings?: McpCloudBinding[];
}

export interface McpCloudBinding {
  serverName: string;
  providerId: string;
  enabled: boolean;
  lastStatus: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

const SNAPSHOT_PATH = '/devices/mcp-bindings';

export interface SnapshotDeps {
  getDeviceId: () => string;
}

/** 读本机配置并探测工具，生成可上报快照（fail-closed：无白名单不暴露）。 */
export async function buildMcpCloudSnapshot(deps?: SnapshotDeps): Promise<McpCloudSnapshot> {
  const getDeviceId = deps?.getDeviceId || (() => '');
  const providers: McpCloudProvider[] = [];
  const configured = readProviders();
  for (const [providerId, cfg] of Object.entries(configured || {})) {
    if (!cfg || cfg.enabled === false) continue;
    const allow = Array.isArray(cfg.toolAllowlist) ? cfg.toolAllowlist : [];
    if (allow.length === 0) continue;
    let tools: McpToolInfo[] = [];
    try {
      tools = await listProviderTools(providerId);
    } catch (_) {
      tools = []; // 探测失败 ⇒ 不伪造 schema，云端不会注册工具
    }
    const allowed = new Set(allow);
    providers.push({
      providerId,
      enabled: true,
      toolAllowlist: allow,
      tools: tools.filter((t) => allowed.has(t.name)).map((t) => ({
        name: t.name,
        description: typeof t.description === 'string' ? t.description : '',
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
      })),
    });
  }
  providers.sort((a, b) => a.providerId.localeCompare(b.providerId));
  return { deviceId: getDeviceId(), providers };
}

/** 把本机 provider 快照推到云端（走设备通道 Bearer token，401 自动续期）。 */
export async function syncMcpBindingsToCloud(): Promise<McpCloudSyncResult> {
  const dc = await import('./deviceClient.ts');
  if (!dc.deviceClient.getAccessToken()) return { ok: false, error: '设备未连接（无 access token）' };
  try {
    const snapshot = await buildMcpCloudSnapshot({ getDeviceId: dc.getDeviceId });
    const res = await dc.deviceClient.authFetch(
      `${dc.apiBase()}${SNAPSHOT_PATH}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': snapshot.deviceId },
        body: JSON.stringify(snapshot),
      },
      'MCP 绑定上报',
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const data = (await res.json().catch(() => ({}))) as { synced?: number };
    return { ok: true, synced: Number(data?.synced || 0) };
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) };
  }
}

/** 回读云端当前记录（一致性校验 / UI 显示用）。 */
export async function readMcpBindingsFromCloud(): Promise<McpCloudSyncResult> {
  const dc = await import('./deviceClient.ts');
  if (!dc.deviceClient.getAccessToken()) return { ok: false, error: '设备未连接（无 access token）' };
  try {
    const deviceId = dc.getDeviceId();
    const res = await dc.deviceClient.authFetch(
      `${dc.apiBase()}${SNAPSHOT_PATH}?deviceId=${encodeURIComponent(deviceId)}`,
      { headers: { 'X-Device-Id': deviceId } },
      'MCP 绑定回读',
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const data = (await res.json().catch(() => ({}))) as { bindings?: McpCloudBinding[] };
    return { ok: true, bindings: Array.isArray(data?.bindings) ? data.bindings : [] };
  } catch (e) {
    return { ok: false, error: (e as Error).message || String(e) };
  }
}
