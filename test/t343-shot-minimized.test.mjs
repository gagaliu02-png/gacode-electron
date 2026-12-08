/**
 * test/t343-shot-minimized.test.mjs —— 窗口最小化时截图 0×0 的修复
 *
 * ## 用户实测（2026-12-08）
 *
 * pc_browser_shot 连着 3 次拿到 0×0；pc_browser_snapshot 能读文本但截不到图。
 * pc_browser_window(front) + pc_browser_focus 都救不回来，最后用户手动把窗口拉前台才恢复。
 *
 * ## 根因
 *
 * T-340 实测过「窗口在前台、tab 停泊时 capturePage 正常」⇒ 删掉了截图流程里所有
 * bringToFront。但那个实测**没覆盖窗口最小化**：最小化时渲染层不上报矩形 ⇒ 0×0。
 *
 * ## 修复
 *
 * 1. capture() 只有拿到 0×0 才 bringToFront（restore+show+focus+relayout）后重试
 *    —— 正常停泊场景不打扰用户，最小化场景自动恢复
 * 2. pc_browser_window(front) 补 relayoutBrowserTabs，让 BrowserView 真正重新落位
 * 3. 错误文案不再误导「用 pc_browser_focus 重试」（它救不了最小化）
 *
 * ## 测试性质
 *
 * 静态断言为主（真实最小化行为只能真机验）。关键：断言「bringToFront 只在 0×0 分支里」，
 * 防止以后有人图省事改回「无条件拉前台」（那是 T-340 修掉的抢焦点问题）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'electron/main.ts'), 'utf8');
const BROWSER = fs.readFileSync(path.join(ROOT, 'electron/client-tools/browser.ts'), 'utf8');

/** 从 main.ts 里切出 capture: 那个对象属性块（按花括号配平）。 */
function extractCapture() {
  const key = 'capture: async (tabId)';
  const start = MAIN.indexOf(key);
  assert.ok(start >= 0, '找不到 capture: async (tabId) 实现');
  const brace = MAIN.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < MAIN.length; i += 1) {
    const ch = MAIN[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return MAIN.slice(start, i + 1);
    }
  }
  assert.fail('capture 块花括号没配平');
}

/** 从 main.ts 切出 bringToFront: 那个对象属性块。 */
function extractBringToFront() {
  const key = 'bringToFront: () =>';
  const start = MAIN.indexOf(key);
  assert.ok(start >= 0, '找不到 bringToFront 实现');
  const brace = MAIN.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < MAIN.length; i += 1) {
    const ch = MAIN[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return MAIN.slice(start, i + 1);
    }
  }
  assert.fail('bringToFront 块花括号没配平');
}

// ── capture 的按需拉前台 ──────────────────────────────────────────────────

test('SHOT-1 capture 里有 capturePage 和 0×0 判定', () => {
  const cap = extractCapture();
  assert.match(cap, /capturePage\(\)/, 'capture 必须调 capturePage');
  assert.match(cap, /size\.width/, '必须判 0×0');
});

test('SHOT-2 ★ 拉前台只在 0×0 分支里（不能无条件抢焦点）', () => {
  const cap = extractCapture();

  // capturePage 第一次调用的位置（在拉前台之前）
  const firstCapture = cap.indexOf('capturePage()');
  const bringIdx = cap.indexOf('mainWindow.restore()');
  assert.ok(firstCapture >= 0, 'capture 里没有 capturePage');
  assert.ok(bringIdx >= 0, 'capture 里没有自动拉前台（最小化场景会 0×0）');
  assert.ok(
    bringIdx > firstCapture,
    '自动拉前台必须发生在**第一次 capturePage 之后** —— '
    + '无条件在截图前拉前台等于把 T-340 修掉的「抢焦点」问题改回来',
  );

  // 拉前台前必须有 0×0 判断（处于 if (!size.width || !size.height) 分支中）
  const before = cap.slice(0, bringIdx);
  const lastIf = before.lastIndexOf('!size.width');
  assert.ok(
    lastIf >= 0 && lastIf > firstCapture,
    '拉前台之前必须先判 0×0 —— 只有截图真的失败才救，不能每次都抢焦点',
  );
});

test('SHOT-3 capture 的拉前台包含 restore + show + focus + relayout', () => {
  const cap = extractCapture();
  assert.match(cap, /isMinimized\(\)\s*\)\s*mainWindow\.restore\(\)/, '必须 restore 最小化窗口');
  assert.match(cap, /mainWindow\.show\(\)/, '必须 show');
  assert.match(cap, /mainWindow\.focus\(\)/, '必须 focus');
  assert.match(
    cap,
    /relayoutBrowserTabs\(mainWindow\)/,
    '必须重放矩形 —— 只 restore/show 不足以让 BrowserView 恢复落位（用户实测 front 失效的根因）',
  );
});

test('SHOT-4 拉前台后还会再截一次（不是拉完就返回空）', () => {
  const cap = extractCapture();
  const bringIdx = cap.indexOf('mainWindow.restore()');
  const after = cap.slice(bringIdx);
  const captures = (after.match(/capturePage\(\)/g) || []).length;
  assert.ok(
    captures >= 1,
    '拉前台之后必须再调一次 capturePage —— 否则自动恢复没有意义',
  );
});

// ── pc_browser_window(front) 有效性 ──────────────────────────────────────

test('SHOT-5 bringToFront 工具也补了 relayoutBrowserTabs', () => {
  const fn = extractBringToFront();
  assert.match(fn, /mainWindow\.restore\(\)/);
  assert.match(fn, /mainWindow\.show\(\)/);
  assert.match(fn, /mainWindow\.focus\(\)/);
  assert.match(
    fn,
    /relayoutBrowserTabs\(mainWindow\)/,
    'pc_browser_window(front) 只 restore/show/focus 不够 —— '
    + '用户实测它救不回 0×0，必须重放矩形',
  );
});

// ── 错误文案 ──────────────────────────────────────────────────────────────

test('SHOT-6 错误文案不再误导「用 pc_browser_focus 重试」', () => {
  // 找截图失败的那条 error
  const idx = BROWSER.indexOf('截不到图：这个标签页的渲染区尺寸持续为 0');
  assert.ok(idx >= 0, '找不到截图失败的新错误文案');
  const seg = BROWSER.slice(idx, idx + 350);
  assert.match(seg, /手动把 Gacode 窗口拉到前台/, '要给用户可操作的建议');
  assert.match(
    seg,
    /pc_browser_focus 不解决此问题/,
    '必须明确说明 focus 无效 —— 旧文案建议用它重试，白折腾',
  );
  assert.doesNotMatch(
    seg,
    /用 pc_browser_focus 让渲染层重新报一次矩形/,
    '旧的错误建议必须删掉',
  );
});
