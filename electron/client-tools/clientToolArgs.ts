/**
 * [T-111] 端侧工具参数 fail-fast。
 *
 * 原则：端侧只接受工具公开参数；服务端内部字段（delivery_id/envelope/receipt/reply_to 等）
 * 不允许出现在模型传给工具的 args 里。任何参数错误必须在副作用前返回。
 */
export interface ArgValidationResult {
  ok: boolean
  missing: string[]
  unknown: string[]
  invalid: string[]
  message?: string
  hint?: string
}

type Rule = {
  required?: string[]
  string?: string[]
  bool?: string[]
  number?: string[]
  enum?: Record<string, readonly unknown[]>
  intRange?: Record<string, [number, number]>
  minLength?: Record<string, number>
  maxLength?: Record<string, number>
  /** 服务端 schema 的 anyOf：列出的键至少给一个（目前仅 pc_mcode_read 用）。 */
  anyOf?: string[][]
  /**
   * ★ [T-506-S5 M11 ocr Medium] 端侧**永不接收**的字段：出现即判非法（fail-fast）。
   *   例：`nodeId`（画布本地引用节点）由服务端 `client-execution.js` 解析成 path 后删除才派单，
   *   端侧收到它 ⇒ 链路违约（旧版/绕过服务端），应报错而不是静默放过。
   */
  forbidden?: string[]
  /** string | boolean 这类联合类型（目前仅 pc_mcode_send.resume 用）。 */
  stringOrBool?: string[]
  /** string[] 类型（目前仅 pc_mcode_send.files 用）。 */
  stringArray?: string[]
  /**
   * ★ [T-119] **服务端注入**的传输字段（不是模型传的）⇒ 允许出现在 args 里。
   *
   * 为什么放行：模型伪造这些字段在**服务端派单前**就被 fail-fast 拒了
   * （gaclaw `client-execution.js` 的 T-111 闸门：内部字段进 args ⇒ 不派单），
   * ⇒ 端侧看到的这些字段**只可能**是服务端自己注入的 ⇒ 再拒一次是误伤。
   * （生产实证：整族 `pc_cc_*` 因这条误判全挂 —— 274+51+26 次失败。）
   *
   * ⚠️ 仍然拒：**不在**本表里的内部字段（delivery_id/envelope/receipt/…）
   *   —— 那才是模型塞进来的污染。
   */
  transport?: string[]
}

const COMMON_INTERNAL_FIELDS = new Set([
  'delivery_id', 'deliveryId', 'envelope', 'receipt', 'origin', 'from_id', 'fromId',
  'to_session', 'toSession', 'reply_to', 'replyTo', 'reply_to_business_session_id',
  'reply_to_cc_session_id', 'reply_channel', 'pending_id', 'user_id',
  'senderRole', 'sent_at', 'task_notification',
]);

const RULES: Record<string, Rule> = {
  // [client-mcp-poc] 端侧 MCP runner：服务端只传 providerId/toolName/input。
  pc_mcp_call: {
    required: ['providerId', 'toolName'],
    string: ['providerId', 'toolName'],
    minLength: { providerId: 1, toolName: 1 },
    maxLength: { providerId: 200, toolName: 200 },
  },
  pc_cc_sessions: { bool: ['only_vscode'] },  pc_cc_read: { required: ['session_id'], string: ['session_id'], intRange: { max_turns: [1, 50] }, minLength: { session_id: 1 }, maxLength: { session_id: 200 } },
  pc_cc_send: {
    required: ['session_id', 'text'], string: ['session_id', 'text', 'task_id'],
    enum: { priority: ['now', 'next', 'later'] }, minLength: { session_id: 1, text: 1 },
    maxLength: { session_id: 200, text: 100000, task_id: 200 },
    // ★ [T-119] 服务端注入的回信地址 + 派单身份（模型伪造的已在服务端被拒）。
    transport: ['reply_to_business_session_id', 'reply_to_cc_session_id', 'reply_channel', 'pending_id'],
  },
  // [T-111] fire-and-forget；不接受 priority（固定 next），不接受内部字段。
  pc_cc_append: {
    required: ['session_id', 'text'], string: ['session_id', 'text', 'task_id'],
    minLength: { session_id: 1, text: 1 },
    maxLength: { session_id: 200, text: 100000, task_id: 200 },
  },
  pc_cc_control: {
    required: ['session_id', 'action'], string: ['session_id', 'action', 'name'],
    enum: { action: ['rename', 'notify_when_idle'] }, minLength: { session_id: 1 },
    maxLength: { session_id: 200, action: 64, name: 200 },
    // ★ [T-119] notify_when_idle 的回信地址由服务端注入（模型伪造的已在服务端被拒）。
    transport: ['reply_to_business_session_id', 'reply_to_cc_session_id', 'reply_channel'],
  },
  // ★ [T-306-mcode] 本机 MCode worker 三件套。口径对齐服务端 client-tools.js 的 JSON schema；
  //   `task_id` / `pending_id` / `reply_to_*` 是服务端注入的派单字段（对齐 pc_cc_send），不是模型参数。
  pc_mcode_send: {
    required: ['text'],
    string: [
      'text', 'worker_id', 'cwd', 'model', 'effort', 'task_id',
      // `resume` 服务端 schema 是 string|boolean ⇒ 这里只做非 enum 的宽松类型校验（见 validate 分支）。
    ],
    number: ['timeout_ms', 'max_steps'],
    enum: { effort: ['low', 'medium', 'high'], permission: ['full'] },
    intRange: { timeout_ms: [1, 86400000], max_steps: [1, 100000] },
    minLength: { text: 1, worker_id: 1, cwd: 1, model: 1, task_id: 1 },
    maxLength: {
      text: 100000, worker_id: 200, cwd: 1000, model: 200, effort: 16,
      permission: 16, task_id: 200,
    },
    stringOrBool: ['resume'],
    stringArray: ['files'],
    transport: [
      'reply_to', 'reply_to_business_session_id', 'reply_to_cc_session_id',
      'reply_channel', 'pending_id',
    ],
  },
  pc_mcode_read: {
    string: ['worker_id', 'job_id'],
    anyOf: [['worker_id', 'job_id']],
    intRange: { since_seq: [0, 2147483647], limit: [1, 1000] },
    minLength: { worker_id: 1, job_id: 1 },
    maxLength: { worker_id: 200, job_id: 200 },
  },
  pc_mcode_control: {
    required: ['worker_id', 'action'],
    string: ['worker_id', 'action'],
    number: ['grace_sec'],
    enum: { action: ['interrupt', 'close'] },
    minLength: { worker_id: 1 },
    maxLength: { worker_id: 200, action: 32 },
  },
  pc_claude: { required: ['task'], string: ['task', 'cwd'], intRange: { max_turns: [1, 1000] }, minLength: { task: 1 }, maxLength: { task: 100000, cwd: 1000 } },
  pc_cc_new: { required: ['task'], string: ['task', 'cwd'], intRange: { max_turns: [1, 1000] }, minLength: { task: 1 }, maxLength: { task: 100000, cwd: 1000 } },
  pc_job_start: { required: ['command'], string: ['command', 'cwd'], minLength: { command: 1 }, maxLength: { command: 100000, cwd: 1000 } },
  pc_job_status: { required: ['job_id'], string: ['job_id'], minLength: { job_id: 1 } },
  pc_job_stop: { required: ['job_id'], string: ['job_id'], minLength: { job_id: 1 } },
  pc_shell: { required: ['command'], string: ['command', 'cwd'], minLength: { command: 1 }, maxLength: { command: 100000, cwd: 1000 } },
  // ★ [T-506-S2] 文件类工具：只新增 with_meta / encoding / with_sha256 规则；
  //   既有参数（max_bytes / overwrite / recursive / max_entries）的校验口径逐字不变。
  // ★ [T-506-S5 M11] nodeId 契约：画布本地引用节点的 `nodeId` 由服务端
  //   `gaclaw/src/llm/client-execution.js` 先解析成节点绑定的本机 path 并删掉 nodeId 后才派单，
  //   端侧**永不收 nodeId**（所以这里 required 是 ['path']，不放 nodeId；端侧若真收到 nodeId，
  //   会因缺 path 判 missing —— 那是链路违约，应当 fail-fast 暴露而不是静默放行）。
  //   同批补齐 max_bytes / recursive / max_entries 的类型校验（对应 gaclaw client-tools.js 的 schema）。
  pc_read_file: {
    required: ['path'],
    string: ['path', 'encoding'],
    bool: ['with_meta'],
    number: ['max_bytes'],
    // ★ [T-506-S5 M11 ocr Medium] 范围校验：0/负数/NaN/'abc' 会被 fileMeta 静默回退或截成 1 字节 ⇒ 副作用前拒
    intRange: { max_bytes: [1, 104857600] },
    enum: { encoding: ['utf8', 'base64'] },
    forbidden: ['nodeId'],
    minLength: { path: 1 },
  },
  pc_write_file: {
    required: ['path', 'content'],
    string: ['path', 'content'],
    bool: ['with_meta'],
    forbidden: ['nodeId'],
    minLength: { path: 1 },
  },
  pc_list_dir: {
    required: ['path'],
    string: ['path'],
    bool: ['recursive', 'with_sha256'],
    number: ['max_entries'],
    intRange: { max_entries: [1, 10000] },
    forbidden: ['nodeId'],
    minLength: { path: 1 },
  },
  // ★ [T-517] 服务端通道「刷新元信息」（只 stat + 流式 sha256，不回正文）：
  //   只认 path；nodeId 由服务端解析成 path 后派单，端侧收到即 fail-fast（与 pc_read_file 同口径）。
  pc_file_meta: {
    required: ['path'],
    string: ['path'],
    minLength: { path: 1 },
    maxLength: { path: 4096 },
    forbidden: ['nodeId'],
  },
  // ★ [T-520] 画布「从电脑选择」原生文件选择框（服务端内部调度器专用，零参数）。
  //   不声明任何公开参数 ⇒ 服务端内部字段（delivery_id / receipt / reply_* / envelope …）出现即 fail-fast；
  //   `forbidden: ['nodeId']` 与 pc_read_file / pc_write_file / pc_list_dir / pc_file_meta 同口径
  //   （nodeId 只给服务端用，端侧收到即链路违约）。⚠️ 普通未知键按本 DSL 现有口径**不**判 unknown
  //   （见 validateClientToolArgs 里 unknown 的过滤条件），本工具也不读 args ⇒ 多余的键无副作用。
  pc_pick_file: { forbidden: ['nodeId'] },
  pc_project: { string: ['path'] },
  pc_screenshot: { string: ['path'], bool: ['full_page'] },
  pc_open_path: { required: ['path'], string: ['path'], minLength: { path: 1 } },
  // ★ [T-338 Step1] 加载诊断：只认同 tabId / url（跟 pc_browser_snapshot 的选 tab 语义一致）。
  //   ⚠️ 不设 required —— 两个都不给就走「本会话兜底选 tab」。
  pc_browser_diagnose: {
    string: ['tabId', 'url'],
    maxLength: { tabId: 200, url: 2000 },
  },
  // ★ [T-338] 列标签：**只读、零参数** ⇒ 不声明任何公开入参
  //   （⚠️ 留空表只让服务端内部字段 delivery_id / receipt / reply_* / envelope 之类 fail-fast；
  //   普通未知键按本 DSL 现有口径**不**判 unknown —— 见 validateClientToolArgs 里 unknown 的过滤条件）。
  pc_browser_tabs: {},
  pc_system_info: {},
  pc_process_list: {},
};

function allowedKeys(rule: Rule): Set<string> {
  const keys = new Set<string>();
  for (const group of [rule.required, rule.string, rule.bool, rule.number]) {
    for (const k of group || []) keys.add(k);
  }
  for (const k of Object.keys(rule.enum || {})) keys.add(k);
  for (const k of Object.keys(rule.intRange || {})) keys.add(k);
  for (const k of Object.keys(rule.minLength || {})) keys.add(k);
  for (const k of Object.keys(rule.maxLength || {})) keys.add(k);
  for (const group of rule.anyOf || []) for (const k of group) keys.add(k);
  for (const k of rule.stringOrBool || []) keys.add(k);
  for (const k of rule.stringArray || []) keys.add(k);
  // ★ [T-119] 服务端注入的传输字段也算「允许的键」⇒ 不被当成模型污染。
  for (const k of rule.transport || []) keys.add(k);
  return keys;
}

export function validateClientToolArgs(tool: string, args: Record<string, unknown> | null): ArgValidationResult {
  const rule = RULES[tool];
  if (!rule) return { ok: true, missing: [], unknown: [], invalid: [] }; // 未知工具由 executor 原路径拒绝
  const a = args && typeof args === 'object' ? args : {};
  const allowed = allowedKeys(rule);
  const missing = (rule.required || []).filter((k) => {
    const v = a[k];
    return v === undefined || v === null || (typeof v === 'string' && !v.trim());
  });
  for (const group of rule.anyOf || []) {
    if (!group.some((k) => {
      const v = a[k];
      return v !== undefined && v !== null && !(typeof v === 'string' && !v.trim());
    })) {
      missing.push(group.join('|'));
    }
  }
  const unknown = Object.keys(a).filter((k) => !allowed.has(k) && (
    COMMON_INTERNAL_FIELDS.has(k) || k.includes('reply') || k.includes('receipt') || k.includes('envelope')
  ));
  const invalid: string[] = [];
  // ★ [T-506-S5 M11 ocr Medium] 按「键是否存在」判（含 null/''/undefined 也算违约出现），与 qmtBridge 的 forbidden 口径一致
  for (const k of rule.forbidden || []) {
    if (Object.prototype.hasOwnProperty.call(a, k)) invalid.push(k);
  }
  for (const k of rule.string || []) if (a[k] !== undefined && typeof a[k] !== 'string') invalid.push(k);
  for (const k of rule.bool || []) if (a[k] !== undefined && typeof a[k] !== 'boolean') invalid.push(k);
  for (const k of rule.number || []) if (a[k] !== undefined && typeof a[k] !== 'number' && typeof a[k] !== 'string') invalid.push(k);
  for (const k of rule.stringOrBool || []) {
    if (a[k] !== undefined && typeof a[k] !== 'string' && typeof a[k] !== 'boolean') invalid.push(k);
  }
  for (const k of rule.stringArray || []) {
    if (a[k] !== undefined && (!Array.isArray(a[k]) || (a[k] as unknown[]).some((v) => typeof v !== 'string'))) {
      invalid.push(k);
    }
  }
  for (const [k, values] of Object.entries(rule.enum || {})) {
    if (a[k] !== undefined && !values.includes(a[k])) invalid.push(k);
  }
  for (const [k, [min, max]] of Object.entries(rule.intRange || {})) {
    if (a[k] === undefined) continue;
    const n = typeof a[k] === 'number' ? a[k] : Number(a[k]);
    if (!Number.isFinite(n) || n < min || n > max) invalid.push(k);
  }
  for (const [k, min] of Object.entries(rule.minLength || {})) {
    if (typeof a[k] === 'string' && a[k].trim().length < min) invalid.push(k);
  }
  for (const [k, max] of Object.entries(rule.maxLength || {})) {
    if (typeof a[k] === 'string' && a[k].length > max) invalid.push(k);
  }
  const ok = missing.length === 0 && unknown.length === 0 && invalid.length === 0;
  return {
    ok,
    missing,
    unknown,
    invalid,
    message: ok ? undefined : `端侧工具 ${tool} 参数不合法`,
    hint: ok ? undefined : '只传工具公开参数；delivery_id/envelope/receipt/reply_to 等是服务端内部字段，不能出现在工具参数里。',
  };
}
