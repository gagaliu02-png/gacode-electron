// 测试专用 resolve hook：把无扩展名的相对导入补成 `.ts`。
//
// 为什么要这个：PC 仓源码（1000+ 处）一律不写扩展名（tsconfig 的
// moduleResolution=Bundler + vite 负责解析）。而 node 的 ESM 解析器
// 要求显式扩展名 => 直接 `node --test` 会 ERR_MODULE_NOT_FOUND。
//
// 只影响测试进程，不改源码风格。
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

const KNOWN = /\.(ts|tsx|js|mjs|cjs|json)$/;

export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && !KNOWN.test(specifier)) {
    const parent = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd();
    const base = resolvePath(dirname(parent), specifier);
    for (const ext of [".ts", ".tsx", ".js", ".mjs"]) {
      if (existsSync(base + ext)) return next(pathToFileURL(base + ext).href, context);
    }
    for (const ext of [".ts", ".tsx", ".js"]) {
      const idx = resolvePath(base, `index${ext}`);
      if (existsSync(idx)) return next(pathToFileURL(idx).href, context);
    }
  }
  return next(specifier, context);
}
