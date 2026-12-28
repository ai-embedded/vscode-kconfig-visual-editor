#!/usr/bin/env node
/**
 * 打扩展包，**输出到 `artifacts/release/`**，绝不落在仓库根。
 *
 * ## 为什么需要它（P-9）
 *
 * 修复前 `package-extension` 是：
 * ```
 * "package-extension": "vsce package --no-rewrite-relative-links"
 * ```
 * `vsce package` 不带 `-o` 时**把包写到当前工作目录** ⇒ 每次跑都往仓库根
 * 扔一个 `kconfig-visual-editor-<version>.vsix`。
 *
 * 危害不是「多一个文件」而是**它长得像一个正规产物**：仓库根那个
 * `kconfig-visual-editor-0.3.0.vsix`（371 KB，2026-10-11 留下的）就是这种产物，
 * 任何人跑一次 `vsce package` 都会再叠一个。发布事故的温床——
 * 「哪个才是要发的包？」这种问题本不该由人眼来答。
 *
 * ## 为什么是脚本而不是 npm scripts 里直接写 shell
 *
 * 1. **`vsce -o` 不会自动建目录**（实测：目标目录不存在时报
 *    `ENOENT: no such file or directory`）⇒ 需要 `mkdir -p`。
 * 2. **npm scripts 在 Windows 上是 cmd.exe**：`&&` 链、`mkdir -p` 都不通用。
 *    本仓已有 `scripts/*.mjs` 一律是纯 node 的惯例（out-swap / mutate /
 *    coverage-components），这里跟随。
 * 3. 版本号从 `package.json` 读，比依赖 npm 的 `$npm_package_version`
 *    插值更稳（后者只在 `npm run` 语境下有值）。
 *
 * ## ⚠ 与 `publish-extension` 的关系
 *
 * `vsce publish` **不带 `--packagePath`** 时会自己重新打一个临时包再发布
 * （`publish.js:111` 的 `tmpName()`）⇒ 那不是「发已验收的那个包」。
 * 本脚本让发布流程变成两步：
 * ```
 * npm run package-extension                              # 打一个已验收的包
 * npx vsce publish --packagePath artifacts/release/<那个包>.vsix
 * ```
 * **发布动作归用户**（不可撤回、且需要 PAT）。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 产物目录：相对仓库根。已在 `.gitignore` 里 ⇒ 产物不污染 git 状态。 */
export const OUTPUT_DIR = path.join("artifacts", "release");

/**
 * 产物路径（相对仓库根）。
 *
 * `name` 取自 package.json 的 `name`，不是 `displayName` —— `displayName` 是
 * `%displayName%` 占位符，真实值在 `package.nls.json` 里，而 vsce 的产物名
 * 用的是 `name`。
 *
 * 导出来是为了让单测能直接断言「落点不在仓库根」，而不必真跑一次打包
 * （真跑要 20+ 秒：vsce package 会跑 `vscode:prepublish` = webpack production）。
 */
export function computeOutputPath(manifest) {
    const name = String(manifest.name);
    const version = String(manifest.version);
    if (!name || !version) {
        throw new Error("package.json 缺 name 或 version");
    }
    return path.join(OUTPUT_DIR, `${name}-${version}.vsix`);
}

/**
 * 跑 vsce。**可注入**是为了让单测能在**当前进程**里跑到 main()。
 *
 * 为什么需要注入：c8 只统计**当前进程**的执行（子进程需要
 * `NODE_V8_COVERAGE` 才能被抓，而本仓的覆盖率门禁不设那个变量）⇒
 * 「跑脚本」这个测试必然在子进程里发生 ⇒ 脚本自身的 `main()` 覆盖率是 0。
 *
 * 而 `main()` 恰好是本脚本唯一没被单测覆盖的函数 ⇒ 它以 0% 进 c8 的分母
 * ⇒ **把全局 functions 覆盖率顶破 95% 阈值**（实测 95.07% → 94.95%）。
 *
 * ⇒ 抽成可注入的 runner，测试在当前进程里调 main(fakeRunner) ⇒
 * c8 抓得到，阈值不用动。
 *
 * @param {{ argv: string[], cwd: string, status: number | null }} result
 */
function defaultRunner(vsceBin, outPath) {
    return spawnSync(
        process.execPath,
        [vsceBin, "package", "--no-rewrite-relative-links", "-o", outPath],
        { cwd: ROOT, stdio: "inherit" }
    );
}

export function main(options) {
    const runner = (options && options.runner) || defaultRunner;
    const root = (options && options.root) || ROOT;

    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    let relativeOut;
    try {
        relativeOut = computeOutputPath(manifest);
    } catch (error) {
        console.error(`[package-extension] ${error.message}`);
        return 1;
    }
    const outPath = path.join(root, relativeOut);
    mkdirSync(path.dirname(outPath), { recursive: true });

    // vsce 的可执行入口是 `node_modules/@vscode/vsce/vsce`（内容是
    // `require('./out/main')(process.argv)`）。
    //
    // ⚠ 不要用 `out/main.js` 当入口：那个文件**只导出** main 函数、并不自执行
    // （实测 `node out/main.js package --help` 静默退出 rc=0，什么都不做）。
    //
    // 直接用 node 跑 `vsce` 这个文件，可以避开 Windows 上 `.bin/vsce.cmd`
    // 包装的差异。
    const vsceBin = path.join(root, "node_modules", "@vscode", "vsce", "vsce");
    if (!existsSync(vsceBin)) {
        console.error(`[package-extension] 找不到 vsce：${vsceBin}（先跑 npm ci）`);
        return 1;
    }

    const result = runner(vsceBin, outPath);
    if (result.status !== 0) {
        console.error(`[package-extension] vsce package 失败（rc=${result.status}）`);
        return result.status ?? 1;
    }
    console.log(`[package-extension] 已输出：${relativeOut}`);
    return 0;
}

// 只在被直接执行时跑 main（被单测 import 时不跑）。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exit(main());
}
