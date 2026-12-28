import test from 'node:test';
import assert from 'node:assert/strict';
import { validateClientToolArgs } from '../electron/client-tools/clientToolArgs.ts';

test('pc_cc_sessions 拒绝服务端内部字段', () => {
  const r = validateClientToolArgs('pc_cc_sessions', { delivery_id: 'd1', origin: 'gaclaw', receipt: {} });
  assert.equal(r.ok, false);
  assert.ok(r.unknown.includes('delivery_id'));
  assert.ok(r.unknown.includes('origin'));
});

test('pc_cc_send 缺 text / 错 priority 被拦', () => {
  const missing = validateClientToolArgs('pc_cc_send', { session_id: 'abc' });
  assert.equal(missing.ok, false);
  assert.ok(missing.missing.includes('text'));
  const bad = validateClientToolArgs('pc_cc_send', { session_id: 'abc', text: 'x', priority: 'bad' });
  assert.equal(bad.ok, false);
  assert.ok(bad.invalid.includes('priority'));
});

test('pc_cc_send 合法参数通过', () => {
  const r = validateClientToolArgs('pc_cc_send', { session_id: 'abc', text: 'hello', priority: 'later' });
  assert.equal(r.ok, true);
});

// ═══════════════════════════════════════════════════════════════════════════
// [T-119] 服务端注入的传输字段 ≠ 模型污染
//   生产实证（session 1138）：服务端把信封字段塞进派单 args ⇒ 端侧 fail-fast
//   误判成「参数不合法」⇒ 整族 pc_cc_* 全挂（274+51+26 次失败）。
// ═══════════════════════════════════════════════════════════════════════════

test('T-119-1 · pc_cc_send 放行服务端注入的回信地址/派单身份', () => {
  const r = validateClientToolArgs('pc_cc_send', {
    session_id: 'abc', text: 'hi',
    reply_to_business_session_id: '1138',
    reply_to_cc_session_id: 'cc-1',
    reply_channel: 'peer',
    pending_id: 'pending-1',
  });
  assert.equal(r.ok, true, `不该被拒：unknown=${JSON.stringify(r.unknown)}`);
});

test('T-119-2 · pc_cc_control 放行服务端注入的回信地址', () => {
  const r = validateClientToolArgs('pc_cc_control', {
    session_id: 'abc', action: 'notify_when_idle',
    reply_to_business_session_id: '1138',
    reply_channel: 'inbox',
  });
  assert.equal(r.ok, true, `不该被拒：unknown=${JSON.stringify(r.unknown)}`);
});

test('T-119-3 · 仍然拒模型塞进来的信封字段（防线不放宽）', () => {
  const r = validateClientToolArgs('pc_cc_send', {
    session_id: 'abc', text: 'hi',
    delivery_id: 'forged', envelope: { __gacode_internal: true }, receipt: {},
  });
  assert.equal(r.ok, false, '模型伪造的信封字段必须仍被拒');
  assert.ok(r.unknown.includes('delivery_id'));
  assert.ok(r.unknown.includes('envelope'));
  assert.ok(r.unknown.includes('receipt'));
});

test('T-119-4 · pc_cc_sessions/read/append 不放行任何传输字段（服务端已不注入）', () => {
  for (const [tool, args] of [
    ['pc_cc_sessions', { delivery_id: 'd' }],
    ['pc_cc_read', { session_id: 's', pending_id: 'p' }],
    ['pc_cc_append', { session_id: 's', text: 't', receipt: {} }],
  ]) {
    const r = validateClientToolArgs(tool, args);
    assert.equal(r.ok, false, `${tool} 不得放行内部字段`);
    assert.ok(r.unknown.length > 0);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// [T-506-S5 M11] pc_read_file / pc_list_dir 补齐类型校验 + nodeId 契约注释
//   契约：gaclaw client-execution.js 先把 nodeId 解析成 path 并删掉 nodeId 才派单，
//   端侧永不收 nodeId ⇒ required 仍是 ['path']（无 nodeId 时按缺 path 拒，暴露链路违约）。
// ═══════════════════════════════════════════════════════════════════════════

test('T-506-S5-M11-1 · pc_read_file max_bytes / with_meta / encoding 类型校验与范围校验', () => {
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', max_bytes: 1024 }).ok, true,
    'max_bytes number 应通过');
  const badNum = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', max_bytes: true });
  assert.equal(badNum.ok, false, 'max_bytes bool 应被拒');
  assert.ok(badNum.invalid.includes('max_bytes'));
  const okStrNum = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', max_bytes: '1024' });
  assert.equal(okStrNum.ok, true, '与 number 规则同口径：数字字符串放行（fileMeta.num 会 parse）');
  const badBool = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', with_meta: 'yes' });
  assert.equal(badBool.ok, false);
  assert.ok(badBool.invalid.includes('with_meta'));
  // ★ [T-506-S5 M11 ocr Medium] max_bytes 范围校验：0 / 负数 / NaN / 非数字串 副作用前拒
  for (const badMax of [0, -1, NaN, 'abc', Infinity]) {
    const r = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', max_bytes: badMax });
    assert.equal(r.ok, false, `max_bytes=${String(badMax)} 应被拒`);
    assert.ok(r.invalid.includes('max_bytes'));
  }
  assert.equal(validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', max_bytes: 104857601 }).ok, false, '超上限应被拒');
  // encoding 非法类型 / 非法枚举值
  const badEncType = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', encoding: 123 });
  assert.equal(badEncType.ok, false, 'encoding 非字符串应被拒');
  assert.ok(badEncType.invalid.includes('encoding'));
  const badEncVal = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', encoding: 'hex' });
  assert.equal(badEncVal.ok, false, 'encoding 非枚举值应被拒');
  assert.ok(badEncVal.invalid.includes('encoding'));
});

test('T-506-S5-M11-2 · pc_list_dir recursive(bool) / max_entries(number) 类型校验', () => {
  assert.equal(validateClientToolArgs('pc_list_dir', { path: 'C:\\d', recursive: true, max_entries: 50 }).ok, true);
  assert.equal(validateClientToolArgs('pc_list_dir', { path: 'C:\\d', recursive: 'true' }).ok, false,
    'recursive 传字符串应被拒');
  const badMax = validateClientToolArgs('pc_list_dir', { path: 'C:\\d', max_entries: false });
  assert.equal(badMax.ok, false, 'max_entries bool 应被拒');
  assert.ok(badMax.invalid.includes('max_entries'));
  // ★ [T-506-S5 M11 ocr Medium] max_entries 范围校验：0 / 负数 / 'abc' 副作用前拒
  for (const bad of [0, -5, 'abc', NaN]) {
    const r = validateClientToolArgs('pc_list_dir', { path: 'C:\\d', max_entries: bad });
    assert.equal(r.ok, false, `max_entries=${String(bad)} 应被拒`);
    assert.ok(r.invalid.includes('max_entries'));
  }
  assert.equal(validateClientToolArgs('pc_list_dir', { path: 'C:\\d', max_entries: 10001 }).ok, false, '超上限应被拒');
});

test('T-506-S5-M11-3 · nodeId 由服务端解析，端侧永不收：出现即判非法（fail-fast 暴露链路违约）', () => {
  const r = validateClientToolArgs('pc_read_file', { nodeId: '21' });
  assert.equal(r.ok, false);
  assert.ok(r.missing.includes('path'), '缺 path 应判 missing（端侧不认 nodeId）');
  assert.ok(r.invalid.includes('nodeId'), 'nodeId 出现即判非法（端侧永不收）');
  // ★ [T-506-S5 M11 ocr Medium] 带 path 的违约也同样拒（注释契约：端侧永不收 nodeId）
  const both = validateClientToolArgs('pc_read_file', { path: 'C:\\a.txt', nodeId: '21' });
  assert.equal(both.ok, false, 'path + nodeId 同时出现 ⇒ 判非法');
  assert.ok(both.invalid.includes('nodeId'));
  const bothWrite = validateClientToolArgs('pc_write_file', { path: 'C:\\a.txt', content: 'x', nodeId: '21' });
  assert.equal(bothWrite.ok, false, 'pc_write_file 同样永不收 nodeId');
  assert.ok(bothWrite.invalid.includes('nodeId'));
  // ★ [T-506-S5 M11 ocr r2] pc_list_dir 同样加 forbidden；nodeId 出现即判非法（含 null / 空串，按「键存在」判）
  for (const v of ['21', '', null]) {
    const r2 = validateClientToolArgs('pc_list_dir', { path: 'C:\\d', nodeId: v });
    assert.equal(r2.ok, false, `pc_list_dir nodeId=${JSON.stringify(v)} 应判非法`);
    assert.ok(r2.invalid.includes('nodeId'));
  }
  // 不传 nodeId ⇒ 正常通过
  assert.equal(validateClientToolArgs('pc_list_dir', { path: 'C:\\d' }).ok, true);
});
