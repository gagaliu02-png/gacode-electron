/**
 * T-296 · **AskUserQuestion 代点卡片** 的回归钉。
 *
 * ## 覆盖断言
 *
 *   T296-1  ★ 认出 AskUserQuestion 载荷（tool_name + tool_input.questions）
 *   T296-2  ★ 拿到答案 ⇒ hook 应答带 `updatedInput.answers`（**必须带** updatedInput）
 *   T296-3  ★ `questions` 原样带回（CLI 靠它做问题↔答案配对）
 *   T296-4  ★ 拿不到答案 ⇒ **不给** updatedInput ⇒ 交回 VC 原卡片（不卡死）
 *   T296-5  ★ 问答端点没配 ⇒ 走老行为（照旧转发）
 *   T296-6  ★ 等答案超上限 ⇒ 不给答案（不无限等）
 *
 * 运行: node --test test/t296-hook-answer.test.mjs   (完全离线)
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const {
  startHookBridge, isAskUserQuestion, extractQuestions, withAnswers, QUESTION_WAIT_MS,
} = await import('../electron/client-tools/claudeCodeHookBridge.ts');

/** 假上游：记录调用，返回指定应答。 */
function fakeUpstream(status, body) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init && init.body ? JSON.parse(init.body) : null });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  fn.calls = calls;
  return fn;
}

/** AskUserQuestion 的 hook 原始载荷（Claude Code 2.1.334 实测形状）。 */
function askPayload() {
  return {
    session_id: 'sess-abc',
    hook_event_name: 'PermissionRequest',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [
        {
          question: '用哪个方案?',
          header: '方案',
          multiSelect: false,
          options: [
            { label: 'A 方案', description: '快' },
            { label: 'B 方案', description: '稳' },
          ],
        },
      ],
    },
  };
}

/** 打本机桥。 */
async function callBridge(port, token, body) {
  const res = await fetch(`http://127.0.0.1:${port}/hook/permission?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text };
}

// ═══════════════════════════════════════════════════════════════════════

test('T296-1 · ★ 认出 AskUserQuestion 载荷', () => {
  assert.ok(isAskUserQuestion(askPayload()), '★ 必须认出');
  assert.strictEqual(isAskUserQuestion({ tool_name: 'Bash', tool_input: { command: 'ls' } }), false);
  assert.strictEqual(isAskUserQuestion({ tool_name: 'AskUserQuestion' }), false, '没有 questions 不算');
  assert.strictEqual(isAskUserQuestion({ tool_name: 'AskUserQuestion', tool_input: { questions: [] } }), false);
  assert.strictEqual(isAskUserQuestion(null), false);
  const qs = extractQuestions(askPayload());
  assert.strictEqual(qs.length, 1);
  assert.strictEqual(qs[0].question, '用哪个方案?');
  assert.strictEqual(qs[0].options.length, 2);
});

test('T296-2 · ★ 拿到答案 ⇒ hook 应答带 updatedInput.answers', async () => {
  const permission = fakeUpstream(200, {
    ok: true,
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { ok: true, answers: { '用哪个方案?': 'B 方案' } });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    assert.strictEqual(r.status, 200);
    const d = r.json.hookSpecificOutput.decision;
    assert.strictEqual(d.behavior, 'allow');
    // ★ 必须有 answers —— 否则 CLI 丢弃这个 allow（requiresUserInteraction）
    assert.deepStrictEqual(d.updatedInput.answers, { '用哪个方案?': 'B 方案' });
    // ★ **不能**带 questions —— CLI 的 admitCardAnswer 会判 "changed_shown_field" ⇒ 整个答案被拒
    assert.strictEqual(d.updatedInput.questions, undefined, '★ 不能回传 questions（会触发 changed_shown_field）');
  } finally {
    await h.close();
  }
});

test('T296-3 · ★ 不回传 questions（原样展示过的字段一个都不动）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { answers: { '用哪个方案?': 'A 方案' } });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    const ui = r.json.hookSpecificOutput.decision.updatedInput;
    assert.deepStrictEqual(Object.keys(ui), ['answers'], '★ updatedInput 里只该有 answers');
    assert.deepStrictEqual(ui.answers, { '用哪个方案?': 'A 方案' });
  } finally {
    await h.close();
  }
});

test('T296-3b · ★ 答案值必须是合法 option label（非法的一律丢掉）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, {
    answers: { '用哪个方案?': '不存在的选项', '别的问题?': 'X' },
  });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    // ★ 非法 label + 不认识的问题 ⇒ 全部丢掉 ⇒ 不给答案（交回 VC 原卡片）
    assert.strictEqual(r.json.hookSpecificOutput.decision.updatedInput, undefined);
  } finally {
    await h.close();
  }
});

test('T296-3c · ★ 多选题的答案必须是数组', async () => {
  const payload = {
    session_id: 's',
    hook_event_name: 'PermissionRequest',
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [{
        question: '选哪些?',
        multiSelect: true,
        options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
      }],
    },
  };
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { answers: { '选哪些?': ['A', 'C'] } });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
  });
  try {
    const r = await callBridge(h.port, h.token, payload);
    assert.deepStrictEqual(r.json.hookSpecificOutput.decision.updatedInput.answers, { '选哪些?': ['A', 'C'] });
  } finally {
    await h.close();
  }
});

test('T296-4 · ★ 拿不到答案 ⇒ 不给 updatedInput（交回 VC 原卡片）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { ok: true, answers: {} }); // 空答案
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    assert.strictEqual(r.status, 200);
    const d = r.json.hookSpecificOutput.decision;
    assert.strictEqual(d.behavior, 'allow');
    // ★ 没有 answers ⇒ 不带 updatedInput ⇒ CLI 会丢弃 allow ⇒ 卡片照弹给用户
    assert.strictEqual(d.updatedInput, undefined, '★ 没有答案就不能有 updatedInput');
  } finally {
    await h.close();
  }
});

test('T296-5 · ★ 问答端点没配 ⇒ 走老行为（照旧转发，不问 Cody）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const h = await startHookBridge({ endpoint: 'http://up.invalid/permission', fetchImpl: permission });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(permission.calls.length, 1, '★ 只转发一次');
    assert.strictEqual(r.json.hookSpecificOutput.decision.updatedInput, undefined);
  } finally {
    await h.close();
  }
});

test('T296-6 · ★ 等答案超上限 ⇒ 不给答案（不无限等）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  // 问答端点永远不返回（模拟 Cody 没人回）
  const question = async (url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    // ★ [T-302] 测试里显式声明这个 CC 会话由业务会话 'biz-1' 在管。
    resolveTargetSession: () => 'biz-1',
    questionWaitMs: 120,
  });
  try {
    const started = Date.now();
    const r = await callBridge(h.port, h.token, askPayload());
    const spent = Date.now() - started;
    assert.strictEqual(r.status, 200);
    assert.ok(spent < 3000, `★ 不能无限等（实际 ${spent}ms）`);
    assert.strictEqual(r.json.hookSpecificOutput.decision.updatedInput, undefined);
  } finally {
    await h.close();
  }
});

test('T296-7 · withAnswers 保持原有字段不丢，且只加 answers', () => {
  const out = withAnswers(
    { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }, extra: 'keep' },
    [{ question: 'Q1', options: [{ label: 'A' }] }],
    { Q1: 'A' },
  );
  assert.strictEqual(out.extra, 'keep', '★ 别的字段逐字保留');
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PermissionRequest');
  assert.strictEqual(out.hookSpecificOutput.decision.behavior, 'allow');
  assert.deepStrictEqual(out.hookSpecificOutput.decision.updatedInput.answers, { Q1: 'A' });
  // ★ 不能凭空多出 questions（CLI 会判 changed_shown_field）
  assert.strictEqual(out.hookSpecificOutput.decision.updatedInput.questions, undefined);
});

test('T296-8 · 等答案上限必须小于 hook 的 timeout（T-298 后为 24h）', () => {
  // ★ [T-298] 用户 2026-12-03 拍板：题目挂 24 小时（不再 45s 超时）。
  //   契约不变，只是两层都放大了：hook 24h > 桥 23h50m。
  assert.ok(QUESTION_WAIT_MS < 24 * 3600_000, '★ 必须小于 hook 的 24h timeout，否则 hook 先超时');
  assert.ok(QUESTION_WAIT_MS > 60 * 60_000, '★ T-298 后应是小时级（挂一整天等用户回）');
});

// ═══════════════════════════════════════════════════════════════════════
// [T-302] 按 CC session → 业务会话绑定路由（不再所有提问都发固定 Cody）
// ═══════════════════════════════════════════════════════════════════════

test('T302-1 · ★ 没有会话绑定 ⇒ 不转给 Cody（交回 VC 原卡片）', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { ok: true, answers: { '用哪个方案?': 'A 方案' } });
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    resolveTargetSession: () => null, // ★ 用户自己开的会话，没有 Cody 在管
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    assert.strictEqual(r.status, 200);
    assert.strictEqual(question.calls.length, 0, '★ 没绑定就绝不发 Cody');
    assert.strictEqual(r.json.hookSpecificOutput.decision.updatedInput, undefined,
      '★ 交回原卡片，不代点');
  } finally {
    await h.close();
  }
});

test('T302-2 · ★ 有绑定 ⇒ 只把 targetSessionId + ccSessionId 转给服务端', async () => {
  const permission = fakeUpstream(200, {
    hookResponse: { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } },
  });
  const question = fakeUpstream(200, { ok: true, answers: { '用哪个方案?': 'B 方案' } });
  const seen = [];
  const h = await startHookBridge({
    endpoint: 'http://up.invalid/permission',
    fetchImpl: permission,
    questionEndpoint: 'http://up.invalid/question',
    questionFetchImpl: question,
    resolveTargetSession: (cc) => { seen.push(cc); return 'biz-777'; },
  });
  try {
    const r = await callBridge(h.port, h.token, askPayload());
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(seen, ['sess-abc'], '★ resolver 必须拿到 hook 的真实 session_id');
    assert.strictEqual(question.calls.length, 1);
    const body = question.calls[0].body;
    assert.strictEqual(body.targetSessionId, 'biz-777', '★ 服务端只按目标会话路由');
    assert.strictEqual(body.ccSessionId, 'sess-abc');
    assert.strictEqual(body.sessionId, undefined, '★ 不再发旧 sessionId 字段（防误用）');
    assert.deepStrictEqual(r.json.hookSpecificOutput.decision.updatedInput.answers, { '用哪个方案?': 'B 方案' });
  } finally {
    await h.close();
  }
});
