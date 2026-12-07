/**
 * lib/markdown/parser.ts — PC 端自研 Markdown 语法解析层
 *
 * ## 定位
 *
 * 三端 markdown 渲染统一到**安卓基准**（gaga 2026-10-26 拍板「全都要自研，我们要全栈自研」）
 * ⇒ 本文件是 PC 端**不依赖任何第三方 markdown 库**的自研解析层。
 *
 * 行为依据（唯一输入源）：`docs/md-android-behavior-spec.md`
 * —— 那里每条规格都带安卓 `file:line`，本文件的每段实现都对应其中的一条。
 *
 * ## AST 形态 —— **两层模型**（与安卓同构）
 *
 * 安卓的块级**只有 5 种**（`MarkdownParser.kt:789-809` 的 `splitMarkdownBlocks`）：
 * `Text` / `Table` / `Image` / `HR` / `CodeBlock`。
 * 标题 / 列表 / 引用 / `:::` **不是块级** —— 它们是 `MdBlock.Text` **块内部**的行
 * （行级分派见 `MarkdownParser.kt:394-438` 的 `when`）。
 *
 * ```
 * MdBlock[]                 ← 顶层：text / table / image / hr / codeBlock
 *  └─ text                  ← MdTextBlock：一个或多个**段落**
 *      └─ paragraphs[]      ← MdParagraph：**连续的非空行**（空行 = 段落边界）
 *          └─ lines[]       ← MdLine：行级 kind（text / heading / listItem / quote / extension）
 * ```
 *
 * ⇒ **空行被吃掉**：空行只作段落边界，**本身不产生任何行、任何渲染**
 * （安卓 `splitParagraphs`，`MarkdownParser.kt:896-899`）。
 * ⇒ **块边界**（text ↔ table/image/hr/codeBlock）与**段落边界**（text 块内部的段落之间）
 * 是两件事 —— 间距由渲染层表达，解析层不管间距。
 *
 * ## 硬约束
 *
 * 1. **纯 TypeScript** —— 零 React / 零第三方依赖
 *    （不 import `react-markdown` / `remark-*` / `rehype-*` / `react`）。
 * 2. **纯函数** —— 输入 markdown 文本，输出结构化 AST；
 *    不碰 DOM / 不读环境变量 / 不抛异常。
 * 3. **不渲染 HTML** —— AST 里没有「原始 HTML」节点，HTML 标签按纯文本处理 ⇒ **天然无 XSS**。
 * 4. **逐条对齐安卓** —— 包括看起来「不优雅」的部分（见规格文档 §9 的 D1–D10）。
 *
 * ## 用法
 *
 * ```ts
 * import { parseMarkdown } from "@/lib/markdown/parser";
 *
 * // chat 场景：围栏留在文本里 → 行内等宽（安卓 cutCodeBlocks = false）
 * const blocks = parseMarkdown(text);
 * // 知识库/阅读场景：围栏切成卡片块（安卓 cutCodeBlocks = true）
 * const kbBlocks = parseMarkdown(text, { cutCodeBlocks: true });
 * ```
 *
 * 断言脚本：`scripts/verify-md-parser.mjs`（纯 node，零依赖）。
 */

/* eslint-disable no-useless-escape */

// ============================================================================
// 类型
// ============================================================================

/** 表格列对齐 —— 对齐安卓 `MdAlign`（`MarkdownParser.kt:104`）。 */
export type MdAlign = "left" | "center" | "right";

/** 整行 / 整段级样式标记（安卓等价）。 */
export interface MdStyleFlags {
  /** 整段加粗 —— 安卓 `MdStyles.bold` = `FontWeight.ExtraBold`（`MarkdownParser.kt:45`）。 */
  bold?: boolean;
  /** 整段斜体。 */
  italic?: boolean;
  /** 整段删除线 —— 安卓 `styles.del` / `styles.taskChecked`（`MarkdownParser.kt:87-98`）。 */
  strikethrough?: boolean;
}

/** 代码块正文里的 URL 区间（安卓 `appendCodeRun` 的 "URL" 字符串注解）。 */
export interface MdUrlSpan {
  /** 在 `codeRun.text` 里的起始下标（含）。 */
  start: number;
  /** 结束下标（不含）—— 覆盖**原文**（含尾部标点），与安卓一致。 */
  end: number;
  /** 可点击地址（已 trim + 归一化）。 */
  url: string;
}

/**
 * 行内节点。
 *
 * ⚠️ 安卓的 `renderInlineLine`（`MarkdownParser.kt:536-545`）只处理
 * bold / em / del / code / link / cite —— **没有 image 分支** ⇒ 本 union **没有 inline image**。
 */
export type MdInline =
  /** 普通文本。 */
  | { type: "text"; text: string }
  /** 粗体 —— `**x**` / `__x__`；`weight` 固定 800（ExtraBold）。 */
  | { type: "strong"; text: string; weight: 800 }
  /** 斜体 —— `*x*`（单 `_` 不认）。 */
  | { type: "em"; text: string }
  /** 删除线 —— `~~x~~`（实色 `#9ca3af`，无透明度）。 */
  | { type: "del"; text: string }
  /** 行内 code —— `` `x` ``（反引号被剥掉，内容原样）。 */
  | { type: "inlineCode"; text: string }
  /** 链接 —— `bare = false` 是 `[text](url)`，`bare = true` 是裸 URL 自动识别。 */
  | { type: "link"; url: string; text: string; bare: boolean }
  /** 引用角标 —— `[#1]`（文本含方括号）。 */
  | { type: "cite"; text: string; number: number }
  /** 围栏代码块正文（chat 形态：行内等宽）。 */
  | { type: "codeRun"; text: string; urls: MdUrlSpan[] };

// ---------------------------------------------------------------------------
// 行级（段落内部）
// ---------------------------------------------------------------------------

/**
 * 段落里的一行 —— **行级**节点。
 *
 * ⚠️ **行级 ≠ 块级** —— 安卓的**块级只有 5 种**（`Text` / `Table` / `Image` / `HR` /
 * `CodeBlock`，`MarkdownParser.kt:789-809`），而标题 / 列表 / 引用 / `:::` 全都活在
 * `MdBlock.Text` **块内部**（行级分派见 `MarkdownParser.kt:394-438` 的 `when`）。
 */
export type MdLine =
  /** 普通文本行（含表格退化行 `emEnabled = false`）。 */
  | MdTextLine
  /** 标题行（只有 1–3 级）。 */
  | MdHeadingLine
  /** 列表项行（ordered / unordered / task）。 */
  | MdListItemLine
  /** 引用行。 */
  | MdQuoteLine
  /** `:::` 扩展卡片标记行。 */
  | MdExtensionLine;

/** 普通文本行。 */
export interface MdTextLine {
  kind: "text";
  /** 行内节点。 */
  inline: MdInline[];
  /**
   * 该行是否禁用单星号斜体。
   * 表格退化行（`|` 开头但没被识别成表格）为 `false`（安卓 `emEnabled = false`）。
   */
  emEnabled: boolean;
}

/** 标题行 —— **只有 1–3 级**（安卓只判 `# ` / `## ` / `### `）。 */
export interface MdHeadingLine {
  kind: "heading";
  level: 1 | 2 | 3;
  /**
   * 标题内容 —— 安卓**原样 append，不走行内解析**（`MarkdownParser.kt:396/399/402`）
   * ⇒ 正常情况下只有一个 `text` 节点（**D1**）。
   */
  inline: MdInline[];
}

/** 列表类型 —— 决定列表项的**归组**（ordered / unordered / task 各自分组）。 */
export type MdListKind = "ordered" | "unordered" | "task";

/** 列表项行 —— **无 children / 无层级**（安卓不支持嵌套列表）。 */
export interface MdListItemLine {
  kind: "listItem";
  /** 列表类型（渲染层据此把**连续的同类**列表项归成一组）。 */
  listKind: MdListKind;
  /** 列表项本体。 */
  item: MdListItem;
}

/** 引用行。 */
export interface MdQuoteLine {
  kind: "quote";
  /** 层级 = 行首 `>` 的个数（`MarkdownParser.kt:386`）。 */
  level: number;
  /** 行首缩进前缀 = `"  ".repeat(level)`（`MarkdownParser.kt:388`）。 */
  prefix: string;
  /** 行内节点（引用体不再识别块级语法）。 */
  inline: MdInline[];
}

/** `:::` 扩展卡片标记行 —— 安卓输出 `\u0000<type>\u0000`（`MarkdownParser.kt:433-437`）。 */
export interface MdExtensionLine {
  kind: "extension";
  /** `:::` 之后整行的 trim 结果。 */
  marker: string;
}

/** 列表项 —— **无 children / 无层级**（安卓不支持嵌套列表）。 */
export interface MdListItem {
  /**
   * 行首文本前缀（安卓等价）：
   * - 无序 `"  • "`（`MarkdownParser.kt:416`）
   * - 有序 `"  N. "`（`MarkdownParser.kt:408`）
   * - task `"[X] "` / `"[ ] "`（`MarkdownParser.kt:361`，**无 2 空格缩进**）
   */
  prefix: string;
  /** 行内节点。 */
  inline: MdInline[];
  /** 整行级样式（已勾选 task = 删除线）。 */
  style: MdStyleFlags;
  /** 仅 task 列表项有值：勾选状态（`checked = true` ⇒ `style.strikethrough = true`）。 */
  checked?: boolean;
}

// ---------------------------------------------------------------------------
// 段落（文本块内部）
// ---------------------------------------------------------------------------

/**
 * 段落 —— **连续的非空行**。
 *
 * 段落由**空行**切出（安卓 `splitParagraphs`，`MarkdownParser.kt:896-899`）：
 * 空行本身**不产生任何行**（被吃掉），只是段落与段落之间的**边界标记**。
 */
export interface MdParagraph {
  /** 段落里的行（每行保留自己的行级 kind）。 */
  lines: MdLine[];
}

/**
 * 文本块 —— 顶层块之一（安卓 `MdBlock.Text`），承载 **1 个或多个段落**。
 *
 * ⚠️ 块级**只有 5 种**：`text` / `table` / `image` / `hr` / `codeBlock`
 * —— 标题 / 列表 / 引用 / `:::` **不是**顶层块（它们是段落内部的行）。
 */
export interface MdTextBlock {
  type: "text";
  /** 段落列表（空行切分）。 */
  paragraphs: MdParagraph[];
}

/** 表格单元格 —— `text` 是原文（安卓解析层不剥壳），`inline` 是渲染用的行内解析结果。 */
export interface MdTableCell {
  text: string;
  inline: MdInline[];
}

export interface MdTableBlock {
  type: "table";
  /** 表头单元格（= 表格第一行）。 */
  header: MdTableCell[];
  /** 表体行（每行按表头列数对齐：多了截断，少了补空串）。 */
  rows: MdTableCell[][];
  /** 表体列对齐（来自分隔行）。长度可能 ≠ 列数（安卓 `getOrNull` 兜底为 left）。 */
  alignments: MdAlign[];
  /** 表头**恒居中** —— 与 markdown 的 `:---:` 无关（安卓 `resolveCellTextAlign`）。 */
  headerAlign: "center";
}

/** 围栏代码块 —— 仅 `cutCodeBlocks = true` 时产出。 */
export interface MdCodeBlock {
  type: "codeBlock";
  /** info string 的第一个词；没有则 `null`（UI 显示 `code` 兜底）。 */
  lang: string | null;
  /** 围栏之间的原始正文。 */
  raw: string;
}

/** 块级图片 —— **只支持独占一行的图片**。 */
export interface MdImageBlock {
  type: "image";
  /** 绝对 http/https URL（`www.` 已补 `https://`）。 */
  url: string;
  /** alt 为空时是 `null`。 */
  alt: string | null;
}

/** 水平分隔线 —— `---` / `***` / `___`。 */
export interface MdHrBlock {
  type: "hr";
}

/** 块级节点 —— **只有 5 种**（对齐安卓 `MdBlock`，`MarkdownParser.kt:128-172`）。 */
export type MdBlock =
  | MdTextBlock
  | MdTableBlock
  | MdCodeBlock
  | MdImageBlock
  | MdHrBlock;

/** 解析参数。 */
export interface MdParseOptions {
  /**
   * 是否把围栏代码块切成独立卡片块 —— 对齐安卓 `cutCodeBlocks`（`MarkdownParser.kt:789`）。
   *
   * - `false`（默认，**chat 场景**）：围栏留在文本里，渲染成**行内等宽文本**
   *   （安卓 KDoc `MarkdownParser.kt:167-171`：这是历史决定，几十万条历史消息都这么画）。
   * - `true`（**知识库 / 阅读场景**）：切成 `codeBlock` 块（语言徽章 + 复制按钮）。
   */
  cutCodeBlocks?: boolean;
}

/** 流式「升级判定」三态（见规格文档 §4.1）。 */
export type MdTableUpgradeState = "none" | "pending" | "upgraded";

/** 流式「升级判定」结果。 */
export interface MdTableUpgrade {
  state: MdTableUpgradeState;
  /** `state === "upgraded"` 时有值。 */
  table?: MdTableBlock;
}

// ============================================================================
// 常量 —— 逐条抄安卓
// ============================================================================

/**
 * URL 的终止字符集（排除集）—— 安卓 `MarkdownParser.kt:215`。
 *
 * 刻意**不排** ASCII 的 `,` `;` `?` `&` `=` `%` `+`（query string 合法字符）。
 */
const URL_TERMINATORS = '\\s<>"，。、；：？！…—～·「」『』【】（）〔〕《》〈〉“”‘’';

/** 裸 URL 正则 —— 安卓 `MarkdownParser.kt:227-229`。 */
const URL_SOURCE =
  "\\b(?:https?://[^" +
  URL_TERMINATORS +
  "]+|www\\.[^" +
  URL_TERMINATORS +
  "]+|(?:[a-zA-Z0-9-]+\\.)+[a-zA-Z]{2,}(?:/[^" +
  URL_TERMINATORS +
  "]*)?)";

/** 预编译（`g` 标志的 `lastIndex` 在每次使用前复位）。 */
const URL_RE = new RegExp(URL_SOURCE, "g");

/**
 * 文件 / 文档扩展名黑名单 —— 安卓 `MarkdownParser.kt:245-258`。
 *
 * 命中就当普通文本，不当网址（只对**裸域名**那一支生效，见 `isFilenameMatch`）。
 */
const FILE_EXT_BLACKLIST = new Set([
  // 文档 / 配置
  "md", "markdown", "txt", "text", "log", "csv", "tsv", "rst", "adoc",
  "json", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "properties", "xml",
  // 代码
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "go", "rs", "java", "kt", "kts",
  "c", "h", "cpp", "cc", "hpp", "cs", "swift", "m", "mm", "php", "pl", "lua", "dart",
  "vue", "svelte", "sh", "bash", "zsh", "ps1", "bat", "sql", "gradle", "cmake", "make",
  // 前端资源
  "html", "htm", "css", "scss", "sass", "less", "map",
  // 二进制 / 媒体 / 压缩包
  "apk", "aab", "ipa", "exe", "dll", "so", "dylib", "zip", "tar", "gz", "rar",
  "png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "pdf", "mp3", "mp4", "mov", "wav",
]);

/** 任务列表正则 —— 安卓 `MarkdownParser.kt:453`（**允许前导空白**）。 */
const TASK_LIST_REGEX = /^[\s]*[-*]\s\[([xX ])\]\s+(.+)/;

/** 嵌套引用块正则 —— 安卓 `MarkdownParser.kt:465`（`>` 后至少 1 个空白）。 */
const BQ_REGEX = /^(>+\s+)(.*)/;

/** 有序列表正则 —— 安卓 `MarkdownParser.kt:406`（锚定行首）。 */
const ORDERED_LIST_REGEX = /^(\d+)\.\s(.*)/;

/** 分隔行里单个格子的样子 —— 安卓 `MarkdownParser.kt:681`。 */
const SEPARATOR_CELL = /^:?-+:?$/;

/** 水平分隔线 —— 安卓 `MarkdownParser.kt:697`。 */
const HR_LINE_REGEX = /^[ ]{0,3}(-{3,}|\*{3,}|_{3,})[ ]*$/;

/** 独占一行的 `![alt](url)` —— 安卓 `MarkdownParser.kt:976`。 */
const IMAGE_LINE_REGEX = /^\s*!\[([^\]]*)\]\(([^()\s]+)\)\s*$/;

/** 围栏前缀 —— 安卓 `MarkdownParser.kt:332`（`line.trim().startsWith("```")`）。 */
const FENCE_PREFIX = "```";

// ============================================================================
// 小工具
// ============================================================================

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function countChar(s: string, ch: string): number {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

/** 追加纯文本，并合并相邻的 text 节点（安卓是连续 append，合并后语义一致）。 */
function pushText(out: MdInline[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.type === "text") {
    last.text += text;
    return;
  }
  out.push({ type: "text", text });
}

/** 空文本块 —— 安卓 `MdBlock.Text("")`（`MarkdownParser.kt:791`）。 */
function emptyTextBlock(): MdTextBlock {
  return { type: "text", paragraphs: [] };
}

// ============================================================================
// 记忆化基础设施（PC-P0 · 2026-12-07 阶段 3）
//
// 流式场景下每一帧都要重跑整段解析；真正的成本在**逐行**的 `classifyLine`
// （内部 `parseInline` 每个字符位置都跑一次 URL 正则）与整块 AST 的重建。
// 下面把**纯函数**的结果按输入全文缓存：
//   · 键 = 输入全文 ⇒ 命中即等价，未命中重算 ⇒ **任何淘汰策略都不改变解析结果**；
//   · 命中返回**同一个对象引用** ⇒ 渲染层的 memo 比较才能挡住「历史段落跟着流式行重渲染」。
// 缓存只被当作「加速层」：清空 / 淘汰 / 换机器都只是变慢，不会变错。
// ============================================================================

/**
 * 有界记忆化缓存（两代轮换）。
 *
 * - 命中 hot 零写入；命中 cold 提升回 hot；hot 溢出时整体降级为 cold
 *   ⇒ 内存上界 = `2 × max` 条，淘汰的只会是「两代都没人用」的条目。
 * - `maxKeyLen` 以上的键直接不进缓存（防单条巨型行 / 巨型代码块撑爆内存）。
 */
class MdMemo<V> {
  private hot = new Map<string, V>();
  private cold = new Map<string, V>();
  private readonly max: number;
  private readonly maxKeyLen: number;

  constructor(max: number, maxKeyLen = 4096) {
    this.max = max;
    this.maxKeyLen = maxKeyLen;
  }

  get(key: string): V | undefined {
    const hit = this.hot.get(key);
    if (hit !== undefined) return hit;
    const stale = this.cold.get(key);
    if (stale !== undefined) {
      this.set(key, stale);
      return stale;
    }
    return undefined;
  }

  set(key: string, value: V): void {
    if (key.length > this.maxKeyLen) return;
    this.hot.set(key, value);
    if (this.hot.size > this.max) {
      this.cold = this.hot;
      this.hot = new Map<string, V>();
    }
  }

  clear(): void {
    this.hot = new Map<string, V>();
    this.cold = new Map<string, V>();
  }

  get size(): number {
    return this.hot.size + this.cold.size;
  }
}

/** 行对象 → 稳定 id（不进对象本身 ⇒ 不影响任何深比较）。 */
const LINE_IDS = new WeakMap<object, number>();
let lineIdSeq = 1;

function lineIdOf(line: MdLine): number {
  let id = LINE_IDS.get(line);
  if (id === undefined) {
    id = lineIdSeq++;
    LINE_IDS.set(line, id);
  }
  return id;
}

/** 行级记忆：`classifyLine(line)` 的结果按行文本缓存。 */
const LINE_MEMO = new MdMemo<MdLine>(3000);
/** 围栏代码正文行（chat 形态）：按正文缓存；键可能很长 ⇒ 条数与键长都收紧。 */
const CODE_LINE_MEMO = new MdMemo<MdLine>(8, 32768);
/** 段落记忆：键 = 段落内各行的 id 串 ⇒ 同样的行序列拿到同一个段落对象。 */
const PARA_MEMO = new MdMemo<MdParagraph>(1500);
/** 表格单元格记忆：键 = 单元格原文。 */
const CELL_MEMO = new MdMemo<MdTableCell>(2000);
/** 表格块记忆：键 = (表头, 表体, 分隔行) 的 JSON。 */
const TABLE_MEMO = new MdMemo<MdTableBlock>(120);
/** 图片块记忆：键 = 那一行原文（含「不是图片」的负结果）。 */
const IMAGE_MEMO = new MdMemo<MdImageBlock | null>(200);

/** 水平分隔线块 —— 无状态常量（所有 HR 共享同一个不可变对象）。 */
const HR_BLOCK: MdHrBlock = { type: "hr" };
/** 围栏开启行：安卓在开启处补一个空文本行（`MarkdownParser.kt:342`）。 */
const FENCE_OPEN_LINE: MdTextLine = { kind: "text", inline: [], emEnabled: true };

function memoClassifyLine(line: string): MdLine {
  const hit = LINE_MEMO.get(line);
  if (hit !== undefined) return hit;
  const made = classifyLine(line);
  LINE_MEMO.set(line, made);
  return made;
}

function memoCodeRunLine(raw: string): MdLine {
  const hit = CODE_LINE_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const made: MdTextLine = {
    kind: "text",
    inline: [{ type: "codeRun", text: raw, urls: collectCodeUrls(raw) }],
    emEnabled: true,
  };
  CODE_LINE_MEMO.set(raw, made);
  return made;
}

function memoParagraph(key: string, lines: MdLine[]): MdParagraph {
  const hit = PARA_MEMO.get(key);
  if (hit !== undefined) return hit;
  const made: MdParagraph = { lines };
  PARA_MEMO.set(key, made);
  return made;
}

/** 仅供测试：清空全部记忆缓存（验证「缓存只影响速度、不影响结果」）。 */
export function __resetMdMemoForTest(): void {
  LINE_MEMO.clear();
  CODE_LINE_MEMO.clear();
  PARA_MEMO.clear();
  CELL_MEMO.clear();
  TABLE_MEMO.clear();
  IMAGE_MEMO.clear();
}

// ============================================================================
// URL 相关 —— 逐条抄安卓
// ============================================================================

/**
 * 修剪 URL 末尾的中英文标点 + 不平衡的右括号 —— 安卓 `MarkdownParser.kt:289-307`。
 */
export function trimUrlTrailing(s: string): string {
  let result = s;
  const trailing = ".,;:!?。，；：！?*~_`";
  while (result.length > 0 && trailing.includes(result[result.length - 1])) {
    result = result.slice(0, -1);
  }
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  while (result.length > 0) {
    const last = result[result.length - 1];
    const open = pairs[last];
    if (!open) break;
    if (countChar(result, last) > countChar(result, open)) result = result.slice(0, -1);
    else break;
  }
  return result;
}

/**
 * 这次匹配是不是「文件名」而不是网址 —— **只对裸域名那一支生效** —— 安卓 `MarkdownParser.kt:270-279`。
 *
 * 三个放行条件：带 `http(s)://` scheme / `www.` 开头 / 带 `/` 路径。
 */
export function isFilenameMatch(raw: string): boolean {
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://")) return false;
  if (lower.startsWith("https://")) return false;
  if (lower.startsWith("www.")) return false;
  if (raw.includes("/")) return false;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return false;
  return FILE_EXT_BLACKLIST.has(raw.slice(dot + 1).toLowerCase());
}

/**
 * 归一化成可点击的 URL —— 安卓 `MarkdownParser.kt:506-510`。
 * `www.` 开头和裸域名一律补 `https://`。
 */
export function normalizeClickUrl(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) return raw;
  return "https://" + raw;
}

/**
 * 在文本里找第一个符合条件的 URL —— 对应安卓 `MarkdownParser.kt:639-643` 的
 * `URL_REGEX.findAll(remaining).firstOrNull { ... }`。
 *
 * @param text      待扫描文本（= 原始行的剩余部分）
 * @param accept    绝对下标判定（相对 `text` 的下标 + 偏移量）
 */
function findFirstUrl(
  text: string,
  accept: (relativeIndex: number) => boolean,
): { value: string; index: number } | null {
  URL_RE.lastIndex = 0;
  let m = URL_RE.exec(text);
  while (m !== null) {
    if (m[0].length === 0) {
      URL_RE.lastIndex++;
    } else if (accept(m.index)) {
      return { value: m[0], index: m.index };
    }
    m = URL_RE.exec(text);
  }
  return null;
}

// ============================================================================
// 行内解析 —— 对应安卓 `renderInlineLine`（`MarkdownParser.kt:536-674`）
// ============================================================================

/**
 * 把**一行**的 markdown 解析成行内节点序列。
 *
 * 分支顺序严格对齐安卓（顺序本身就是行为）：
 * `~~del~~` → `**bold**` → `__bold__` → `*em*` → `` `code` `` → `[text](url)` → `[#N]` → 裸 URL → 普通字符。
 *
 * @param line      一行原文
 * @param emEnabled 单星号斜体是否生效（表格退化行为 `false`）
 */
export function parseInline(line: string, emEnabled = true): MdInline[] {
  const out: MdInline[] = [];
  let i = 0;
  while (i < line.length) {
    // ① `~~del~~` —— 安卓 :552-559
    if (i + 1 < line.length && line[i] === "~" && line[i + 1] === "~") {
      const end = line.indexOf("~~", i + 2);
      if (end > i + 2) {
        out.push({ type: "del", text: line.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }
    // ② `**bold**` —— 安卓 :561-568
    if (i + 1 < line.length && line[i] === "*" && line[i + 1] === "*") {
      const end = line.indexOf("**", i + 2);
      if (end > 0) {
        out.push({ type: "strong", text: line.slice(i + 2, end), weight: 800 });
        i = end + 2;
        continue;
      }
    }
    // ③ `__bold__` —— 安卓 :569-576
    if (i + 1 < line.length && line[i] === "_" && line[i + 1] === "_") {
      const end = line.indexOf("__", i + 2);
      if (end > 0) {
        out.push({ type: "strong", text: line.slice(i + 2, end), weight: 800 });
        i = end + 2;
        continue;
      }
    }
    // ④ `*em*` —— 安卓 :578-585（`_` 单个不认）
    if (
      emEnabled &&
      i + 1 < line.length &&
      line[i] === "*" &&
      line[i + 1] !== "*" &&
      (i === 0 || line[i - 1] !== "*")
    ) {
      const end = line.indexOf("*", i + 1);
      if (end > i + 1) {
        out.push({ type: "em", text: line.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    // ⑤ `` `code` `` —— 安卓 :587-594
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end > i + 1) {
        out.push({ type: "inlineCode", text: line.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    // ⑥ `[text](url)` —— 安卓 :597-619（`[#` 开头的让给角标分支）
    if (line[i] === "[" && (i === 0 || line[i - 1] !== "#")) {
      const closeBracket = line.indexOf("]", i + 1);
      if (closeBracket > 0 && closeBracket + 1 < line.length && line[closeBracket + 1] === "(") {
        const closeParen = line.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket) {
          out.push({
            type: "link",
            url: normalizeClickUrl(line.slice(closeBracket + 2, closeParen)),
            text: line.slice(i + 1, closeBracket),
            bare: false,
          });
          i = closeParen + 1;
          continue;
        }
      }
    }
    // ⑦ `[#N]` 引用角标 —— 安卓 :621-628
    if (i + 2 < line.length && line[i] === "[" && line[i + 1] === "#" && isDigit(line[i + 2])) {
      const end = line.indexOf("]", i);
      if (end > 0) {
        const digits = line.slice(i + 2, end);
        const num = /^\d+/.exec(digits);
        out.push({ type: "cite", text: line.slice(i, end + 1), number: num ? Number(num[0]) : 0 });
        i = end + 1;
        continue;
      }
    }
    // ⑧ 裸 URL 自动识别 —— 安卓 :629-670
    //    ⚠️ 扫描器在**每个位置**都会往前找 URL ⇒ 它会抢在反引号之前命中
    //    （安卓单测 `MarkdownParserTest.kt:326-337` 锁死了这个现状，见规格 §9-D8）。
    const remaining = line.slice(i);
    const urlMatch = findFirstUrl(remaining, (rel) => {
      const abs = i + rel;
      // 跳过紧跟在 `](` 后面的那个 URL（它属于 markdown 链接）—— 安卓 :641-642
      return !(abs >= 2 && line[abs - 1] === "(" && line[abs - 2] === "]");
    });
    if (urlMatch) {
      const urlStart = urlMatch.index;
      if (urlStart > 0) {
        pushText(out, remaining.slice(0, urlStart));
        i += urlStart;
      }
      const raw = trimUrlTrailing(urlMatch.value);
      if (raw.length > 0 && !isFilenameMatch(raw)) {
        out.push({ type: "link", url: normalizeClickUrl(raw), text: raw, bare: true });
        // 用 raw.length 推进 ⇒ 被 trim 掉的末尾标点走下一轮按普通字符 append（安卓 :666-667）
        i += raw.length;
        continue;
      }
      // 命中文件名黑名单 ⇒ 不推进 i，一个字符都不会被吞（安卓 :652-654）
    }
    pushText(out, line[i]);
    i++;
  }
  return out;
}

// ============================================================================
// 表格工具 —— 逐条抄安卓
// ============================================================================

/** 一行是不是「表格行」—— 首个非空白字符是 `|`（安卓 `MarkdownParser.kt:684`）。 */
export function isTableRowLine(line: string): boolean {
  return line.replace(/^[ \t]+/, "").startsWith("|");
}

/**
 * 按 `|` 切一行的单元格，去掉首尾空元素，逐个 trim —— 安卓 `MarkdownParser.kt:707-734`。
 * 转义竖线 `\|` 不当分隔符（原样留在格子里）。
 */
export function splitTableCells(line: string): string[] {
  const s = line.trim();
  const cells: string[] = [];
  let buf = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && s[i + 1] === "|") {
      buf += c + "|";
      i += 2;
    } else if (c === "|") {
      cells.push(buf.trim());
      buf = "";
      i++;
    } else {
      buf += c;
      i++;
    }
  }
  if (buf.length > 0) cells.push(buf.trim());
  if (cells.length > 0 && cells[0] === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

/** 分隔行判定 —— 每个非空格子都只能是 `-` / `:---` / `---:` / `:---:`（安卓 `:737-741`）。 */
export function isSeparatorRow(cells: string[]): boolean {
  if (cells.length === 0) return false;
  if (!cells.some((c) => c !== "")) return false;
  return cells.every((c) => c === "" || SEPARATOR_CELL.test(c));
}

/** 从分隔行解析对齐方式 —— 前冒号 = 左，后冒号 = 右，两个都有 = 居中（安卓 `:744-753`）。 */
export function parseAlignments(cells: string[]): MdAlign[] {
  return cells.map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":") && cell.length > 1;
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

/** 行格子数对齐表头：多了截断，少了补空串（安卓 `:756-757`）。 */
function alignRow(cells: string[], columns: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < columns; i++) out.push(cells[i] ?? "");
  return out;
}

function memoCell(text: string): MdTableCell {
  const hit = CELL_MEMO.get(text);
  if (hit !== undefined) return hit;
  const made: MdTableCell = { text, inline: parseInline(text, true) };
  CELL_MEMO.set(text, made);
  return made;
}

function toCell(text: string): MdTableCell {
  return memoCell(text);
}

function buildTableBlock(
  headerCells: string[],
  bodyLines: string[],
  separatorCells: string[],
): MdTableBlock {
  // 表格块只取决于这三组输入 ⇒ 按它们的 JSON 记忆化（流式逐行到齐时未变的表格直接复用引用）。
  const key = JSON.stringify([headerCells, bodyLines, separatorCells]);
  const hit = TABLE_MEMO.get(key);
  if (hit !== undefined) return hit;
  const made: MdTableBlock = {
    type: "table",
    header: headerCells.map(toCell),
    rows: bodyLines.map((l) => alignRow(splitTableCells(l), headerCells.length).map(toCell)),
    alignments: parseAlignments(separatorCells),
    headerAlign: "center",
  };
  TABLE_MEMO.set(key, made);
  return made;
}

/** 表格扫描结果。 */
interface MdTableScan {
  /** 表格起始行下标。 */
  start: number;
  /** 表头单元格。 */
  columns: string[];
  /** 表体行（原文）。 */
  body: string[];
  /** 分隔行切出来的格子（用于解析对齐）。 */
  separatorCells: string[];
}

/**
 * 从第 `i` 行开始扫一张表 —— 对应安卓 `splitBlocksCore` 的升级判定
 * （`MarkdownParser.kt:1051-1055`）：**第 i 行是表格行 + 第 i+1 行是分隔行**。
 *
 * ⚠️ 判定是**逐行**做的 ⇒ 表格可以从文本的任意一行开始（不要求分隔行是整个文本的第二行）。
 */
function scanTableAt(lines: string[], i: number): MdTableScan | null {
  if (i + 1 >= lines.length) return null;
  if (!isTableRowLine(lines[i]) || !isTableRowLine(lines[i + 1])) return null;
  const separatorCells = splitTableCells(lines[i + 1]);
  if (!isSeparatorRow(separatorCells)) return null;
  const columns = splitTableCells(lines[i]);
  const body: string[] = [];
  let j = i + 2;
  while (j < lines.length && isTableRowLine(lines[j])) {
    body.push(lines[j]);
    j++;
  }
  return { start: i, columns, body, separatorCells };
}

/**
 * 流式「升级判定」入口 —— 对应安卓 `splitBlocksCore` 的表格升级条件
 * （`MarkdownParser.kt:1051-1055`）。
 *
 * - `"upgraded"`：当前文本里**已经**成型出一张表（与 `parseMarkdown` 的结果一致）。
 * - `"pending"`：还没有表，但**末尾是表格行** ⇒ 分隔行可能马上到（流式「即将升级」信号）。
 * - `"none"`：没有表，且末尾不是表格行（当前文本无表格）。
 *
 * ⚠️ 安卓的升级规则是「**任意一行**是表格行 + **它的下一行**是分隔行」，
 * 并不是「分隔行必须是整个文本的第二行」—— 见 `splitBlocksCore` 的逐行扫描。
 *
 * 调用方（流式渲染）对**累积文本**重跑 `parseMarkdown` 即可自动升级；
 * 本函数用于「要不要重解析 / 现在能不能升级」的显式判定。
 */
export function detectTableUpgrade(lines: string[]): MdTableUpgrade {
  for (let i = 0; i < lines.length; i++) {
    const scanned = scanTableAt(lines, i);
    if (scanned) {
      return {
        state: "upgraded",
        table: buildTableBlock(scanned.columns, scanned.body, scanned.separatorCells),
      };
    }
  }
  const last = lines[lines.length - 1];
  if (last !== undefined && isTableRowLine(last)) return { state: "pending" };
  return { state: "none" };
}

// ============================================================================
// 其它块级工具 —— 逐条抄安卓
// ============================================================================

/** 水平分隔线判定 —— 安卓 `MarkdownParser.kt:697-699`。 */
export function isHorizontalRule(line: string): boolean {
  return HR_LINE_REGEX.test(line) && !isTableRowLine(line);
}

/** 围栏开头的语言标记 —— ```kotlin → "kotlin"，``` → null（安卓 `:882-886`）。 */
export function parseFenceLang(line: string): string | null {
  const info = line.trim().replace(/^```/, "").trim();
  if (!info) return null;
  const first = info.split(/\s+/)[0];
  return first && first.length > 0 ? first : null;
}

/**
 * 图片 URL 归一化，不合格返回 `null`（= 不切块）—— 安卓 `MarkdownParser.kt:982-994`。
 * 只放行绝对 http/https；`www.` 开头补 https://。
 */
export function normalizeImageUrl(raw: string): string | null {
  const u = raw.trim();
  if (!u) return null;
  if (u.toLowerCase().startsWith("data:")) return null;
  if (u.toLowerCase().startsWith("https://")) return u;
  if (u.toLowerCase().startsWith("http://")) return u;
  if (u.toLowerCase().startsWith("www.")) return "https://" + u;
  return null;
}

/**
 * 按**空行**把一段文本切成段落 —— 安卓 `MarkdownParser.kt:896-899` 的**逐字镜像**。
 * 段内的换行保留（列表项的续行不能被拆开）。
 *
 * ⚠️ 这是安卓 UI 层（阅读场景 `MarkdownTextSection`）的入口，**含 trim**。
 * PC 解析层**内部**的段落切分（`parseTextLines` 里的空行切段）**不做 trim** ——
 * trim 会把 `  - sub` 变成 `- sub`，安卓「普通列表缩进不识别 / task-list 缩进识别」的
 * 不对称（规格 §3.2 / §3.3）就破了。
 */
export function splitParagraphs(text: string): string[] {
  return text
    .split(/(?:\r?\n){2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 代码块正文里的 URL 区间 —— 对应安卓 `appendCodeRun`（`MarkdownParser.kt:481-500`）。
 * 只加「可点」注解，**不加 link 样式**；字符一个都不动。
 */
function collectCodeUrls(text: string): MdUrlSpan[] {
  const spans: MdUrlSpan[] = [];
  URL_RE.lastIndex = 0;
  let m = URL_RE.exec(text);
  while (m !== null) {
    const raw = m[0];
    if (raw.length === 0) {
      URL_RE.lastIndex++;
      m = URL_RE.exec(text);
      continue;
    }
    // 命中文件名黑名单 ⇒ 不当网址（安卓 :486-487）
    if (!isFilenameMatch(raw)) {
      const clickable = trimUrlTrailing(raw);
      if (clickable.length > 0) {
        spans.push({
          start: m.index,
          end: m.index + raw.length,
          url: normalizeClickUrl(clickable),
        });
      }
    }
    m = URL_RE.exec(text);
  }
  return spans;
}

// ============================================================================
// 行级分派 —— 对应安卓 `toAnnotatedString` 的每行分派（`MarkdownParser.kt:330-441`）
// ============================================================================

/**
 * 一行的分派 —— 顺序严格对齐安卓：
 * 任务列表（`?.let` 早退）→ 引用（`?.let` 早退）→ 标题 → 有序列表 → 无序列表 → 表格行 → `:::` → else。
 *
 * ⚠️ 产出的是**行级**节点（`MdLine`），**不是**块级节点 ——
 * 安卓的块级只有 5 种（`MarkdownParser.kt:789-809`），标题 / 列表 / 引用 / `:::`
 * 全都活在 `MdBlock.Text` 块内部（行级分派见 `MarkdownParser.kt:394-438`）。
 */
function classifyLine(line: string): MdLine {
  // ① 任务列表 —— 必须先于有序/无序列表（安卓 :351-356）
  const task = TASK_LIST_REGEX.exec(line);
  if (task) {
    const marker = task[1];
    const body = task[2];
    const checked = marker.toLowerCase() === "x";
    const item: MdListItem = {
      prefix: checked ? "[X] " : "[ ] ",
      inline: parseInline(body, true),
      style: checked ? { strikethrough: true } : {},
      checked,
    };
    return { kind: "listItem", listKind: "task", item };
  }

  // ② 引用 —— `>` 后至少 1 个空白，每层 2 空格缩进（安卓 :385-392）
  const bq = BQ_REGEX.exec(line);
  if (bq) {
    const level = countChar(bq[1], ">");
    return {
      kind: "quote",
      level,
      prefix: "  ".repeat(level),
      inline: parseInline(bq[2], true),
    };
  }

  // ③ 标题 —— **只有 H1/H2/H3**；内容**原样**（不走行内解析）（安卓 :394-403）
  if (line.startsWith("### ")) {
    return { kind: "heading", level: 3, inline: [{ type: "text", text: line.slice(4) }] };
  }
  if (line.startsWith("## ")) {
    return { kind: "heading", level: 2, inline: [{ type: "text", text: line.slice(3) }] };
  }
  if (line.startsWith("# ")) {
    return { kind: "heading", level: 1, inline: [{ type: "text", text: line.slice(2) }] };
  }

  // ④ 有序列表 —— 锚定行首，前缀 `"  N. "`（安卓 :405-413）
  const ordered = ORDERED_LIST_REGEX.exec(line);
  if (ordered) {
    return {
      kind: "listItem",
      listKind: "ordered",
      item: { prefix: "  " + ordered[1] + ". ", inline: parseInline(ordered[2], true), style: {} },
    };
  }

  // ⑤ 无序列表 —— `startsWith("- ")` / `startsWith("* ")`，前缀 `"  • "`（安卓 :415-422）
  if (line.startsWith("- ") || line.startsWith("* ")) {
    return {
      kind: "listItem",
      listKind: "unordered",
      item: { prefix: "  • ", inline: parseInline(line.slice(2), true), style: {} },
    };
  }

  // ⑥ 表格行退化路径 —— `emEnabled = false`（安卓 :429-431）
  if (line.startsWith("|")) {
    return { kind: "text", inline: parseInline(line, false), emEnabled: false };
  }

  // ⑦ `:::` 扩展卡片标记（安卓 :433-437）
  if (line.startsWith(":::")) {
    return { kind: "extension", marker: line.slice(3).trim() };
  }

  // ⑧ else（安卓 :438）
  return { kind: "text", inline: parseInline(line, true), emEnabled: true };
}

/** 空行判定 —— **只有真空行**才算段落边界（安卓按 `\n{2,}` 切，`MarkdownParser.kt:897`）。 */
function isBlankLine(line: string): boolean {
  return line === "" || line === "\r";
}

/**
 * 一个文本段 → 文本块（安卓 `MdBlock.Text`）。
 *
 * ⚠️ 围栏处理：chat 形态（`cutCodeBlocks = false`）下围栏**留在文本里**，
 * 渲染成行内等宽（安卓 `MarkdownParser.kt:332-349` + `appendCodeRun` `:481-500`）。
 * 未闭合围栏的缓冲区**永远不会被 flush** ⇒ 内容丢失（安卓现状，见规格 §9-D3）。
 *
 * 空行在**行单元层**就被标成 `blank`（段落边界）⇒ 不会被当成内容行，
 * 也不会把围栏内容里的空行误当段落边界（围栏内容进的是 `codeBuf`，不参与切段）。
 *
 * ★ [PC-P0 · 2026-12-07] 行与段落走记忆化：未变的行 / 段落拿到**同一个对象引用**
 *   ⇒ 流式每帧只为新增的尾行付解析成本，渲染层 memo 也能挡住历史段落重渲染。
 *   行为与原先的「行单元 → 段落」逐字等价（段落 = 空行切出的连续非空行序列）。
 */
function parseTextLines(text: string): MdTextBlock {
  const lines = text.split("\n");
  const paragraphs: MdParagraph[] = [];
  let current: MdLine[] = [];
  let currentKey = "";
  const flushParagraph = (): void => {
    if (current.length === 0) return;
    paragraphs.push(memoParagraph(currentKey, current));
    current = [];
    currentKey = "";
  };
  const pushLine = (line: MdLine): void => {
    current.push(line);
    const id = String(lineIdOf(line));
    currentKey = currentKey === "" ? id : currentKey + "," + id;
  };
  let inCode = false;
  let codeBuf: string[] = [];

  for (const line of lines) {
    if (line.trim().startsWith(FENCE_PREFIX)) {
      if (!inCode) {
        // 围栏开启行：安卓在 :342 补了一个 "\n" ⇒ 这里落一个空行（**不是**段落边界）
        pushLine(FENCE_OPEN_LINE);
        inCode = true;
        codeBuf = [];
      } else {
        pushLine(memoCodeRunLine(codeBuf.join("\n")));
        inCode = false;
        codeBuf = [];
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    // 空行 = 段落边界（本身不产生任何行）
    if (isBlankLine(line)) {
      flushParagraph();
      continue;
    }
    pushLine(memoClassifyLine(line));
  }
  // 未闭合围栏：缓冲区不 flush（安卓同款行为，规格 §9-D3）
  flushParagraph();
  return { type: "text", paragraphs };
}

// ============================================================================
// 块级切分 —— 对应安卓 `splitMarkdownBlocks` / `splitBlocksCore` / `splitBlocksWithImages`
// ============================================================================

/** 一行是不是「独占一行的图片」—— 安卓 `MarkdownParser.kt:956-963`。 */
function parseImageLine(line: string): MdImageBlock | null {
  const m = IMAGE_LINE_REGEX.exec(line);
  if (!m) return null;
  // 整行必须被吃完 —— 有前后杂字符说明是行内图片，不切（安卓 :959）
  if (m.index !== 0 || m.index + m[0].length !== line.length) return null;
  const alt = m[1].trim();
  const url = normalizeImageUrl(m[2]);
  if (!url) return null;
  return { type: "image", url, alt: alt.length > 0 ? alt : null };
}

/** 图片行记忆化（含「不是图片」的负结果）—— `parseImageLine` 是纯函数。 */
function memoImageLine(line: string): MdImageBlock | null {
  const hit = IMAGE_MEMO.get(line);
  if (hit !== undefined) return hit;
  const made = parseImageLine(line);
  IMAGE_MEMO.set(line, made);
  return made;
}

// ---------------------------------------------------------------------------
// 块区间记录（增量复用的唯一依据）
// ---------------------------------------------------------------------------

/** 一个块在原文里占的区间 —— 行区间 + 字符区间（`[start, end)`）。 */
export interface MdBlockRange {
  /** 该块消耗的起始行下标（含）。 */
  start: number;
  /** 该块消耗的结束行下标（不含）。 */
  end: number;
  /** 起始行在原文里的起始字符下标。 */
  charStart: number;
  /** 结束行在原文里的起始字符下标（= 尾段重解析的切点）。 */
  charEnd: number;
}

/** 切分过程的区间记录器（可选）—— 只旁路记录，不参与任何判定。 */
interface MdSplitTrace {
  /** 本次切分的行下标基准（withImages 把剥离后的段交给 core 时用）。 */
  offset: number;
  /** 本次切分的字符下标基准。 */
  charBase: number;
  /** 与产出的 blocks 一一对应的区间。 */
  ranges: MdBlockRange[];
}

/** 每一行的起始字符下标（`offs[n]` = 文本长度 + 1，只有最后一行用得到）。 */
function lineCharOffsets(lines: string[]): number[] {
  const offs = new Array<number>(lines.length + 1);
  offs[0] = 0;
  for (let i = 0; i < lines.length; i++) offs[i + 1] = offs[i] + lines[i].length + 1;
  return offs;
}

/**
 * 表格切分 —— 安卓 `splitBlocksCore`（`MarkdownParser.kt:1010-1083`）。
 *
 * **流式约束**：分隔行还没到的半截表格只能是文本 ⇒ 表格「先以文本形式出现，
 * 分隔行到齐了再变成表格」（安卓 `:1004-1005`）。
 */
function splitBlocksCore(src: string, trace?: MdSplitTrace): MdBlock[] {
  const offset = trace ? trace.offset : 0;
  const charBase = trace ? trace.charBase : 0;
  const pushRange = (start: number, end: number, offs: number[]): void => {
    if (!trace) return;
    trace.ranges.push({
      start: offset + start,
      end: offset + end,
      charStart: charBase + offs[start],
      charEnd: charBase + offs[end],
    });
  };

  if (src.length === 0) {
    pushRange(0, 1, [0, 1]);
    return [emptyTextBlock()];
  }

  const lines = src.split("\n");
  const offs = trace ? lineCharOffsets(lines) : [];
  // 快路径：全文没有竖线 + 没有 HR ⇒ 一整块文本（安卓 :1016-1018）
  if (!src.includes("|") && !lines.some(isHorizontalRule)) {
    pushRange(0, lines.length, offs);
    return [parseTextLines(src)];
  }

  const blocks: MdBlock[] = [];
  const pending: string[] = [];
  // pending 永远是**连续**的一段行 ⇒ 记下它的首行下标，flush 时就能给出块区间。
  let pendingStart = 0;
  const flushText = (at: number): void => {
    if (pending.length === 0) return;
    pushRange(pendingStart, at, offs);
    blocks.push(parseTextLines(pending.join("\n")));
    pending.length = 0;
  };

  let inFence = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith(FENCE_PREFIX)) {
      inFence = !inFence;
      if (pending.length === 0) pendingStart = i;
      pending.push(line);
      i++;
      continue;
    }
    // 水平分隔线 —— 必须在表格识别之前（安卓 :1040-1049）
    if (!inFence && isHorizontalRule(line)) {
      flushText(i);
      pushRange(i, i + 1, offs);
      blocks.push(HR_BLOCK);
      i++;
      continue;
    }
    // 表头 + 分隔行都在，才认定这是一张表（安卓 :1051-1055）
    const scanned = inFence ? null : scanTableAt(lines, i);
    if (scanned) {
      flushText(i);
      const end = scanned.start + 2 + scanned.body.length;
      pushRange(scanned.start, end, offs);
      blocks.push(buildTableBlock(scanned.columns, scanned.body, scanned.separatorCells));
      i = end;
      continue;
    }
    if (pending.length === 0) pendingStart = i;
    pending.push(line);
    i++;
  }
  flushText(lines.length);
  return blocks.length > 0 ? blocks : [emptyTextBlock()];
}

/** 按行切图片块 —— 安卓 `splitBlocksWithImages`（`MarkdownParser.kt:908-941`）。 */
function splitBlocksWithImages(src: string, trace?: MdSplitTrace): MdBlock[] {
  const offset = trace ? trace.offset : 0;
  const charBase = trace ? trace.charBase : 0;
  const lines = src.split("\n");
  const offs = trace ? lineCharOffsets(lines) : [];
  const blocks: MdBlock[] = [];
  const pending: string[] = [];
  // pending 永远是**连续**的一段行；shift/pop 掉的空行要把下标一起挪走。
  let pendingStart = 0;
  const flushText = (): void => {
    // 文本段去掉首尾空行（图片块本身已有间距）—— 安卓 :913-918
    let shifted = 0;
    while (pending.length > 0 && pending[0].trim() === "") {
      pending.shift();
      shifted++;
    }
    while (pending.length > 0 && pending[pending.length - 1].trim() === "") pending.pop();
    pendingStart += shifted;
    if (pending.length === 0) return;
    const seg = pending.join("\n");
    if (trace) {
      const segTrace: MdSplitTrace = {
        offset: offset + pendingStart,
        charBase: charBase + offs[pendingStart],
        ranges: trace.ranges,
      };
      blocks.push(...splitBlocksCore(seg, segTrace));
    } else {
      blocks.push(...splitBlocksCore(seg));
    }
    pending.length = 0;
  };

  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith(FENCE_PREFIX)) {
      inFence = !inFence;
      if (pending.length === 0) pendingStart = i;
      pending.push(line);
      continue;
    }
    if (!inFence) {
      const image = memoImageLine(line);
      if (image) {
        flushText();
        if (trace) {
          trace.ranges.push({
            start: offset + i,
            end: offset + i + 1,
            charStart: charBase + offs[i],
            charEnd: charBase + offs[i + 1],
          });
        }
        blocks.push(image);
        continue;
      }
    }
    if (pending.length === 0) pendingStart = i;
    pending.push(line);
  }
  flushText();
  return blocks.length > 0 ? blocks : [emptyTextBlock()];
}

/** 围栏切段 —— 安卓 `splitFencedSegments`（`MarkdownParser.kt:834-875`）。 */
type MdFencedSegment =
  | { type: "text"; text: string }
  | { type: "codeBlock"; lang: string | null; raw: string };

function splitFencedSegments(src: string): MdFencedSegment[] {
  const lines = src.split("\n");
  const out: MdFencedSegment[] = [];
  const pending: string[] = [];
  const flushText = (): void => {
    while (pending.length > 0 && pending[0].trim() === "") pending.shift();
    while (pending.length > 0 && pending[pending.length - 1].trim() === "") pending.pop();
    if (pending.length === 0) return;
    out.push({ type: "text", text: pending.join("\n") });
    pending.length = 0;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim().startsWith(FENCE_PREFIX)) {
      pending.push(line);
      i++;
      continue;
    }
    const lang = parseFenceLang(line);
    const buf: string[] = [];
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (lines[j].trim().startsWith(FENCE_PREFIX)) {
        closed = true;
        break;
      }
      buf.push(lines[j]);
      j++;
    }
    flushText();
    // 没闭合 → 剩下的内容整体算一个代码块（安卓 :828-833）
    out.push({ type: "codeBlock", lang, raw: buf.join("\n") });
    i = closed ? j + 1 : j;
  }
  flushText();
  return out;
}

/** 顶层切分 —— 安卓 `splitMarkdownBlocks`（`MarkdownParser.kt:789-809`）。 */
function splitMarkdownBlocks(src: string, cutCodeBlocks: boolean, trace?: MdSplitTrace): MdBlock[] {
  if (!cutCodeBlocks) {
    if (src.length === 0) {
      if (trace) {
        trace.ranges.push({
          start: trace.offset,
          end: trace.offset + 1,
          charStart: trace.charBase,
          charEnd: trace.charBase,
        });
      }
      return [emptyTextBlock()];
    }
    // 快路径：没有 `![` 就不可能是图片（安卓 :792-793）
    if (!src.includes("![")) return splitBlocksCore(src, trace);
    const ranges: MdBlockRange[] = [];
    const blocks = splitBlocksWithImages(
      src,
      trace ? { offset: trace.offset, charBase: trace.charBase, ranges } : undefined,
    );
    // 零回归保证：没切出任何 Image ⇒ 整体回退（安卓 :794-795）
    if (blocks.some((b) => b.type === "image")) {
      if (trace) for (const r of ranges) trace.ranges.push(r);
      return blocks;
    }
    return splitBlocksCore(src, trace);
  }
  const out: MdBlock[] = [];
  for (const seg of splitFencedSegments(src)) {
    if (seg.type === "codeBlock") {
      out.push(seg);
    } else if (seg.text.trim() !== "") {
      out.push(...splitMarkdownBlocks(seg.text, false));
    }
  }
  return out.length > 0 ? out : [emptyTextBlock()];
}

// ============================================================================
// 公共入口
// ============================================================================

/**
 * 解析 markdown 文本 → 块级 AST（**两层模型**：块 → 段落 → 行）。
 *
 * @param src     markdown 原文
 * @param options `cutCodeBlocks` —— 见 {@link MdParseOptions}
 *
 * **流式用法**：对累积文本重跑本函数即可 —— 半截表格会先返回 `text` 块（表格行当普通文本），
 * 分隔行到齐后同一次调用返回 `table` 块（安卓 `splitBlocksCore` 的流式约束）。
 */
export function parseMarkdown(src: string, options: MdParseOptions = {}): MdBlock[] {
  return splitMarkdownBlocks(src, options.cutCodeBlocks === true);
}

// ============================================================================
// 增量入口（PC-P0 · 2026-12-07 阶段 3）
//
// 流式文本是**只追加**的：每一帧 = 上一帧的文本 + 新增尾部。
// 块级切分是「从左到右扫行」的过程，唯一跨行携带的状态只有
//   （围栏开关 inFence、当前累积的文本段 pending），
// 而**每个块边界（flush 点）上这两个状态都归零**（触发块必须是围栏外的
// HR / 表格 / 图片行）⇒ 从任意块边界起，尾段可以**独立**再切一次，结果与全量一致。
// 于是：前缀的块直接复用引用，只把尾段重新切一遍。
// ============================================================================

/** 增量解析的缓存（由调用方持有，每条消息一份）。 */
export interface MdIncrementalCache {
  /** 上一次解析的原文。 */
  text: string;
  /**
   * 上一次顶层切分实际走的路径：
   * - `images`：结果里有图片块（走 `splitBlocksWithImages`）；
   * - `core`：没有图片块（走 `splitBlocksCore`）。
   * 两条路径对「全是空行的文本段」处理不同 ⇒ 尾段必须沿用同一条路径。
   */
  path: "core" | "images";
  /** 上一次的块（引用稳定，前缀可直接复用）。 */
  blocks: MdBlock[];
  /** 与 `blocks` 一一对应的区间（长度不一致时缓存作废）。 */
  ranges: MdBlockRange[];
  /** `text.split("\\n").length`。 */
  lineCount: number;
}

export interface MdIncrementalResult {
  /** 与 `parseMarkdown(src, options)` 深相等的块。 */
  blocks: MdBlock[];
  /** 交给下一次调用的缓存；`cutCodeBlocks = true` 时恒为 `null`。 */
  cache: MdIncrementalCache | null;
  /** 本次是否走了增量路径（`false` = 全量解析）。 */
  incremental: boolean;
  /** 增量路径下**按引用直接复用**的前缀块数。 */
  reused: number;
}

/**
 * 增量解析入口 —— 流式场景用它替代 `parseMarkdown`。
 *
 * **命中判据（全部满足才复用前缀，否则整段全量解析）**
 * 1. `options.cutCodeBlocks === false`（阅读场景的围栏切段不是流式热点，不做增量）；
 * 2. 缓存可用：`ranges.length === blocks.length`；
 * 3. 文本是**严格前缀追加**：`src.length > prev.text.length && src.startsWith(prev.text)`
 *    （文本被改写 / 回退 / 换会话 ⇒ 判据不成立 ⇒ 全量）；
 * 4. 复用前缀的最后一个块必须是**硬边界块** —— 上一帧的**末块**（文本末尾 flush 出来的）
 *    永远不复用：追加的行会并进同一个文本段；
 * 5. 切点之后还要有 **2 行**「已闭合且未变」的行：`cut ≤ prev.lineCount - 3`。
 *    已闭合 = 在旧文本里就被 `\n` 收尾（追加只会延长最后一行），
 *    触发行的分类（HR / 图片看本行，表格要看下一行）因此不会再变。
 * 6. 路径一致：旧文本走 `core` 而尾段出现了图片块 ⇒ 全量结果会改走 `images` 路径，
 *    前缀的切法与它不一致 ⇒ 放弃增量。
 *
 * **等价性**：尾段与前缀在同一套切分函数上跑（`splitBlocksCore` /
 * `splitBlocksWithImages`），只是从块边界、带「围栏外 + 空 pending」的初始状态开始；
 * 块边界上的扫描状态恒为该初始状态 ⇒ 尾段结果 = 全量结果的对应后缀。
 * 记忆化只缓存纯函数（键 = 输入全文），不改变任何判定。
 */
export function parseMarkdownIncremental(
  src: string,
  options: MdParseOptions = {},
  prev: MdIncrementalCache | null = null,
): MdIncrementalResult {
  if (options.cutCodeBlocks === true) {
    return { blocks: parseMarkdown(src, options), cache: null, incremental: false, reused: 0 };
  }

  const full = (): MdIncrementalResult => {
    const ranges: MdBlockRange[] = [];
    const blocks = splitMarkdownBlocks(src, false, { offset: 0, charBase: 0, ranges });
    const cache: MdIncrementalCache = {
      text: src,
      path: blocks.some((b) => b.type === "image") ? "images" : "core",
      blocks,
      ranges,
      lineCount: src.split("\n").length,
    };
    return { blocks, cache, incremental: false, reused: 0 };
  };

  if (!prev || prev.ranges.length !== prev.blocks.length) return full();
  if (src === prev.text) {
    return { blocks: prev.blocks, cache: prev, incremental: true, reused: prev.blocks.length };
  }
  if (src.length <= prev.text.length || !src.startsWith(prev.text)) return full();

  // 判据 4 + 5：找出可复用的最长前缀（ranges 单调递增 ⇒ 线性扫一遍）。
  //
  // ★ images 路径的额外限制：`splitBlocksWithImages` 只在**图片块**处 flush 它的
  //   pending 文本段 —— 它内部产出的 hr / 表格块边界**不是** pending 的重置点
  //   （段内的空行会一路带进 `splitBlocksCore`，被它变成空文本块）。
  //   在那种边界上切尾段，尾段会重新剥掉那些空行 ⇒ 与全量不等价。
  //   ⇒ images 路径只在**前一块是图片块**的边界上切（那是真正的 pending 重置点）。
  const limit = prev.lineCount - 1 - 2;
  let k = 0;
  for (let i = 0; i < prev.blocks.length - 1; i++) {
    if (prev.ranges[i].end > limit) break;
    if (prev.path === "images" && prev.blocks[i].type !== "image") continue;
    k = i + 1;
  }
  if (k === 0) return full();

  const cut = prev.ranges[k - 1];
  const tailText = src.slice(cut.charEnd);
  if (tailText.length === 0) return full();
  const tailRanges: MdBlockRange[] = [];
  const tailTrace: MdSplitTrace = { offset: cut.end, charBase: cut.charEnd, ranges: tailRanges };
  const tailBlocks =
    prev.path === "images"
      ? splitBlocksWithImages(tailText, tailTrace)
      : splitMarkdownBlocks(tailText, false, tailTrace);
  if (tailRanges.length !== tailBlocks.length) return full();
  // 判据 6
  if (prev.path === "core" && tailBlocks.some((b) => b.type === "image")) return full();

  const blocks = prev.blocks.slice(0, k).concat(tailBlocks);
  const ranges = prev.ranges.slice(0, k).concat(tailRanges);
  const cache: MdIncrementalCache = {
    text: src,
    path: prev.path,
    blocks,
    ranges,
    lineCount: src.split("\n").length,
  };
  return { blocks, cache, incremental: true, reused: k };
}

