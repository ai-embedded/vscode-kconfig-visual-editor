# Changelog

All notable changes to Kconfig Visual Editor will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-31

### Added

- **Zephyr minimal delta sync to `prj.conf` / `sysbuild.conf` on save.** Added `kconfig.zephyr.syncPrjConf` (enabled by default). When saving in Zephyr mode, changed `CONFIG_*` entries are incrementally merged back into `prj.conf` (or `sysbuild.conf` / `sysbuild/<domain>.conf`) so changes survive `west build -t pristine` or cleaning `build/`.

### Changed

- **Optimized Marketplace display name and search keywords.** Updated localized `displayName` across English, Simplified Chinese, and Traditional Chinese to `Kconfig Visual Editor (ESP-IDF, Zephyr, RT-Thread)`, synced the Traditional Chinese `description` to match English/Simplified Chinese, prioritized core SDK keywords (`zephyr`, `esp-idf`, `rt-thread`, etc.), added `west` and `autoconf`, and removed overly generic keywords (`iot`, `configuration`, `build system`).

### Fixed

- **Fixed relative links not being rewritten during packaging.** Removed `--no-rewrite-relative-links` from `vsce package` so relative links and images resolve properly on the Marketplace page.

## [1.0.0] - 2026-12-21

### Performance

- **Performance refactor — opens much faster.** Reworked parsing, caching, initial transfer, and rendering. On a large Zephyr project (31,632 nodes), cold backend initialization drops from ~4.2 s to ~1.45 s; with optional `kconfig.prewarm.enabled` background prewarm, opening to full readiness in real VS Code takes ~0.8 s. Parsing 20,000 symbols / 1,001 cascaded `source` files drops from 7.7 s to 0.77 s. Initial menu transfer is gzip-compressed from 11.23 MB to 0.95 MB (SSH Remote first-screen tail 6.7 s → 0.6 s), and Webview first-screen rendering drops from 2.3 s to 0.5 s.

### Added

- **Zephyr project support.** Auto-detects Zephyr workspaces, reads ~100 Kconfig environment variables from `build/build.ninja` (falling back to `CMakeCache.txt`), locates `<app>/Kconfig` or `$ZEPHYR_BASE/Kconfig`, reads/writes `<build>/zephyr/.config`, and generates `include/generated/zephyr/autoconf.h`. Supports `kconfig.zephyr.zephyrBase`, `.west` workspace discovery, and a static preview fallback without build artifacts.
- **ESP-IDF project support.** Auto-detects ESP-IDF projects and subprojects inside an `esp-idf` repo, resolves the component Kconfig environment from `build/config.env`, reads/writes `sdkconfig`, and generates `build/config/sdkconfig.h`. Supports `kconfig.espIdf.idfPath`, official ESP-IDF extension settings, environment variables, automatic discovery via `eim_idf.json` / `esp_idf.json`, plus static-scan fallback and folder-picker guidance when no build output exists.
- **UI and UX improvements.** Both themes (classic menuconfig / table) support virtual scrolling, collapse-state memory, `CONFIG_` prefix search, nested choices, empty-menu handling, keyboard navigation, and three-language UI. Added "Reload from Disk" and "Show Log" commands; `sdkconfig` / `prj.conf` / `.config` / `rtconfig.h` all have explorer/editor entry points.
- **Optional startup timing diagnostics.**

### Changed

- **Safer saves — no user data loss.** Unknown lines (deprecated options, renamed symbols, comments) and original line endings are preserved on save; supports UTF-8 BOM and CRLF/LF; writes atomically and preserves symlinks, hardlinks, and file permissions; refuses to overwrite when the file was modified externally, and refuses to save non-UTF-8 files. RT-Thread generates `rtconfig.h`; ESP-IDF and Zephyr write their respective header paths automatically.
- **Header default behavior.** Generic projects default `kconfig.autoHeaderPath` to `config.h`; SDK projects always write their respective standard headers.
- **Stability and engineering.** Improved RT-Thread separate SDK root (`kconfig.rtThread.rttRoot`) and per-request `PKGS_DIR` injection so multi-root workspaces no longer leak packages; released menu tree and indexes when the panel closes with idle cache eviction.

### Fixed

- **Kconfig semantics aligned with Kconfiglib.** Implemented and fixed `select` / `imply` / `choice` (including nested choices, choice m-mode, and member defaults), `tristate`, `range` (including macro bounds and conditional ranges), `default ... if`, `configdefault`, `def_bool` / `def_int`, single-quoted strings, `$(VAR)` / `${VAR}` / bare `$VAR` expansion, digit-leading symbols, `dt_*` no-EDT defaults, forward references, and more. Interactive switching parity on real projects (no-EDT / defaults-only mode: 432 steps for Zephyr, 645 for ESP-IDF, 1,005 for RT-Thread) reports 0 mismatches; on the real-world corpus (RT-Thread stm32h750-artpi), `.config` / `defconfig` / `config.h` are byte-identical to official Kconfiglib.

### Removed

- Removed the never-functional LSP language server and its unused `kconfig.enableValidation` setting.

## [0.4.0] - 2026-10-21

### Performance

- **Replaced disk cache with in-memory cache.** The old implementation wrote parsed results to `.kconfig-cache/` in the workspace root, incurring heavy file stat and JSON deserialization overhead. The new implementation caches parsed trees in the extension host process with LRU memory management.
- **Faster parsing.** In a stress test with 20,000 symbols and 1,001 cascaded `source` files, full parsing dropped from ~7.7 s to ~0.77 s.
- **Smaller package size.** Webview bundle shrank from 574 KiB to 209 KiB, and files packaged inside `.vsix` dropped from 119 to 16.
- **Collapsed menus no longer instantiate row components.** In the table-style theme (modern), collapsed subtrees previously mounted all rows and only hid them with CSS. In a project with 20 menus × 100 items (2,000 items): component instances 2,020 → 20, initial render 2,327 ms → 210 ms, search hitting 2 rows 7,221 ms → 10 ms.
- **Linear parsing for long condition expressions.** A 4,000-term `&&` chain dropped from 5,988 ms to 15 ms.
- **Iterative menu-tree conversion for deep dependency chains.** Consecutive `depends on` chains previously threw a stack overflow around 7,600 levels; now 20,000 levels succeed, and conversion for 4,000 levels dropped from 109.8 ms to 6.2 ms.

### Added

- **Kconfig source file watching.** Creating, modifying, or deleting `Kconfig`, `Kconfig.*` (including `Kconfig.projbuild` / `Kconfig.in`), `kconfig`, or `Config.in` immediately invalidates the parse cache so the next open re-parses from disk (without force-refreshing open panels and losing unsaved edits).
- **Declared missing logging and debug settings** in `package.json` (`kconfig.log.enabled`, `kconfig.log.level.*`, `kconfig.debug.*`, including `kconfig.debug.writer`) so they appear in the Settings UI and can be toggled individually.
- **Multi-root workspace support** for file watchers, dynamically tracking workspace folder additions and removals.
- **`kconfig.menuconfig.reload` command ("Reload from Disk")** to re-parse Kconfig and rebuild the current panel.

### Changed

- **Narrowed configuration change prompts.** Only `kconfig.uiTheme` prompts to reopen the panel; `kconfig.rtThread.pkgsDir` clears the parse cache automatically.
- **Localized setting descriptions** for all debug/log options across English, Simplified Chinese, and Traditional Chinese.
- **Coalesced external file change notifications** within a 300 ms window when external tools rewrite multiple config files at once.
- **Released parse cache on extension deactivation.**

### Fixed

- **64-bit `range` precision loss:** Switched range bounds to exact integers so values above 2^53 are never rounded through floating point.
- **Promptless symbols accepting `.config` assignments:** Aligned with `make menuconfig` to ignore user values on promptless symbols.
- **Variable assignments after symbol attributes dropping `source` subtrees.**
- **CRLF help text formatting and de-indentation.**
- **Quoted strings inside inline comments misparsed as prompts.**
- **`$(VAR)` expansion in prompts, menu titles, and comments.**
- **String literals inside condition expressions dropping entire dependencies**; fixed lexicographical string comparisons and mixed-base numeric comparisons.
- **Conflicting values for symbols defined in multiple places.**
- **Webview panel restoration after window reload and proper disposal on VS Code shutdown.**
- **Delayed backend initialization failure notifications** and **input fields reverting mid-edit**.
- **Search results showing hidden symbols** and **theme mismatches when searching menu titles**.
- **Unified hex handling** (exact integers, clamping, stepping, `0X` prefix support).
- **Confirmation dialog accessibility** (Esc to close, initial focus, focus trap, button order) and **keyboard navigation in the left tree**.
- **Preserved hex case in `config.h` and `defconfig`.**
- **False dirty prompt when unchanged**, `~` expansion and resource scoping for `kconfig.autoHeaderPath`, and `Kconfig.*` language recognition via `filenamePatterns`.
- **Added "Show Kconfig Log" command** and wired `kconfig.debug.startupSlowThresholdMs` to actual startup summary logging.
- **Localized hardcoded English prompts**, webview toolbar buttons, and HTML `lang` attribute.
- **Invalid values in `.config` causing symbols to vanish** instead of falling back to defaults with a warning.
- **Out-of-range `.config` values clamped instead of falling back to defaults**, and **conditional `range ... if` ignored**.
- **`comment` entries omitted when writing `.config`.**
- **Saving breaking symlinks, hardlinks, and file permissions**; added atomic writes and read-only fallback.
- **`defconfig` baseline timing, dependency gating, and optional choice preservation.**
- **Restoring user values when dependencies or `visible if` conditions toggle off and back on.**
- **False collapse toggles during active search.**
- **Duplicate input submissions and empty/out-of-range input echo.**
- **Infinite retry loop on backend init failure**; replaced with exponential backoff and visible error feedback.
- **`visible if` / prompt conditions incorrectly folded into `dependsOn`** and quadratic duplication of inherited dependencies.
- **Evaluation cache invalidated by unrelated symbols.**
- **`kconfig.saveDefconfig` missing `onCommand` activation event** on VS Code 1.60–1.73.
- **Added missing `kconfig-language-configuration.json`.**
- **Windows file change notifications showing full paths instead of basenames.**
- **File watcher resource leaks** and **false "externally modified" alerts after internal saves.**
- **"Discard changes" deleting saved `.config` files.**
- **Modern theme hex input lowercasing and auto-re-expanding manually collapsed `menuconfig` items.**
- **RT-Thread `PKGS_DIR` auto-detection** falling back to `~/.env/packages` prematurely, polluting across multi-root workspaces, and persisting nonexistent paths.
- **Silent save/reset failures** reporting success, and transient read errors skipping `.old` backups.
- **String values double-expanding `$(VAR)` on save.**
- **Half-initialized singleton left behind on activation failure.**
- **Race condition when reopening a closing panel.**
- **Unescaped `<` `>` `&` and broken adjacent links in help text.**
- **Webview UI language ignoring VS Code display language.**
- **Missing symbols when multiple `config X` definitions exist**, **invalid `# is not set` / empty RHS applied to non-bool/tristate symbols**, **hex defaults without `0x` parsed as decimal**, and **duplicate/missing `defconfig` entries**.
- **Parser edge cases:** top-level lines after `help`, missing `endchoice`/`endif`/`endmenu`, ` if ` inside quoted defaults, escaped quotes and empty prompts, tab expansion in help indentation, `source"path"` without whitespace, and `menu ""`.
- **`select` priority during convergence**, **malformed expression diagnostics**, **`!` on `m`**, **operator parsing edge cases**, **tristate option updates when `CONFIG_MODULES` changes**, and **bool selecting tristate**.
- **Cache invalidation gaps** (late `PKGS_DIR` overrides, concurrent invalidation poisoning, file stamp races, unmonitored `source` filenames, wildcard `source` directories).
- **External delete+recreate saves misreported as deleted files**, **per-path content-verified internal save suppression**, **idle cache eviction**, and **non-retryable read failures**.
- **Modern theme search auto-expanding menus**, **`CONFIG_` prefix normalization**, **preserving expanded menus on Discard**, **hex range clamping**, **modern theme write-back**, **default theme secondary menu tree clicks and scroll highlight**, **"Collapse All" for `menuconfig` containers**, **IME composition overwrites**, **false dirty state on boundary clicks/case changes**, **multi-root `saveDefconfig` dialog path**, **Traditional Chinese runtime UI**, and **tightened CSP (removed `'unsafe-eval'`)**.
- **Crash on VS Code 1.60–1.64** caused by `node:` module prefixes in bundled `glob` dependency.
- **UTF-8 BOM causing first-line unknown symbols to vanish on save.**
- **`kconfig.autoHeaderPath` changed to empty default in 0.4.0** (later restored to `config.h` for generic projects in 1.0.0).
- **Named `choice` colliding with same-named `config` symbol.**
- **External edits silently overwritten on save** and **non-UTF-8 files silently corrupted on save.**
- **Mixed line endings on CRLF files** and **CSS `:has()` focus highlight compatibility with VS Code 1.60.**

### Known Limitations

- **Closing the VS Code window does not prompt to save** (closing an individual editor tab still prompts normally).
- **Virtual workspaces (`vscode-vfs://`) are not supported** (`capabilities.virtualWorkspaces: false`). Remote-SSH and Dev Containers work normally because the extension host runs on a real filesystem.
- **Orphan comments not associated with any symbol are not preserved** (matching `make menuconfig` / `kconfiglib`); comments associated with unknown symbols are preserved byte-for-byte.
- **Mixed line endings across different unknown lines are preserved as-is** so unknown user content is never modified.

### Removed

- **Removed the Kconfig Language Server (LSP)**, unused `kconfig.enableValidation` setting, and `Linters` category.

### Migration Notes

- The `.kconfig-cache/` directory in the workspace root is no longer used and can be safely deleted.

## [0.3.0]

- Optimized loading speed for large projects, including large RT-Thread projects.
- Fixed several Kconfig syntax compatibility issues.

## [0.2.1]

- Fixed an error when saving `choice` items.

## [0.2.0]

- Added table-style Kconfig visual editor.
- Added support for the RT-Thread `PKGS_DIR` environment variable.
- Fixed several Kconfig syntax display issues.

## [0.1.0]

- Initial release with basic Kconfig syntax highlighting and auto-completion.
