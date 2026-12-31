# Kconfig visual Editor for VSCode

**English** | [中文](README_zh.md) 

VSCode Kconfig and menuconfig visual editor for **ESP-IDF**, **Zephyr**, and **RT-Thread** (supporting `sdkconfig`, `prj.conf`, `.config`, `rtconfig.h`, and generic `Kconfig` files), with syntax highlighting and code snippets.

![Kconfig Visual Editor](images/kconfig-visual-editor.png)

Supports 2 rendering UI styles, switchable in settings:

1. Classic menuconfig style

![default](images/default.png)

2. Table-style configuration editor

![modern](images/modern.png)

## Features

### Language Support

- Syntax highlighting for Kconfig files
- Support for multiple Kconfig file formats (Kconfig, Kconfig.*)
- Code snippets for common Kconfig structures

#### Supported Kconfig Syntax

**Configuration Definitions**
- `config` - Define configuration symbol
- `menuconfig` - Define configurable menu item
- `choice` - Define choice group

**Data Types**
- `bool` - Boolean type
- `tristate` - Tristate type (y/m/n)
- `string` - String type
- `int` - Integer type
- `hex` - Hexadecimal type

**Control Flow**
- `if...endif` - Conditional block
- `menu...endmenu` - Menu block
- `choice...endchoice` - Choice block
- `optional` - Optional marker

**Dependencies**
- `depends on` - Dependency condition
- `visible if` - Visibility condition
- `select` - Auto-select other options
- `imply` - Weak dependency (implication)

**Value Settings**
- `default` - Default value
- `def_bool` - Define bool with default
- `def_tristate` - Define tristate with default
- `range` - Numeric range constraint

**File Inclusion & Menus**
- `source` - Include Kconfig file
- `rsource` - Relative path include
- `osource` - Optional include
- `orsource` - Optional relative include
- `mainmenu` - Main menu title
- `comment` - Comment text

**Text & Options**
- `prompt` - Prompt text
- `help` / `---help---` - Help text block
- `option` - Special options (defconfig_list, modules, allnoconfig_y)

**Expressions & Operators**
- Comparison: `=`, `!=`, `<`, `>`, `<=`, `>=`
- Logical: `!`, `&&`, `||`
- Parentheses: `(`, `)`

**Constants & Values**
- Tristate: `y` (yes), `m` (module), `n` (no)
- Numbers: Decimal and hexadecimal (0x prefix)
- Strings: Double-quoted with escape sequences
- Comments: `#` prefix
- Line continuation: `\` suffix

### Visual Configuration Editor

- Interactive menuconfig-style interface
- Search and filter configuration options
- Real-time dependency resolution and validation
- Support for all Kconfig types (bool, tristate, string, int, hex, choice)
- Collapsible menu tree for better navigation
- Save, discard, and reset configuration changes
- Multi-language support (English and Chinese)

## Installation

Install from the VSCode Extension Marketplace or install manually from a .vsix file.

## Supported File Types

### Kconfig Source Files

Files that define configuration options and menu structure:

- **`Kconfig`** - Main Kconfig file (no extension)
- **`Kconfig.*`** - Kconfig variant files with any suffix:
  - `Kconfig.projbuild` - ESP-IDF project build configuration
  - `Kconfig.in` - Linux kernel / Buildroot include files
  - `Kconfig.dev`, `Kconfig.debug` - Custom Kconfig modules
  - And any other `Kconfig.*` pattern files

## Requirements

- VSCode 1.60.0 or higher

## ESP-IDF, Zephyr & RT-Thread Projects

The extension recognizes **ESP-IDF**, **Zephyr**, and **RT-Thread** workspaces and resolves their
Kconfig environment automatically, so you get the full component/module tree
instead of just the file you opened.

### What it resolves

| SDK | Main Kconfig | Config file written back |
|---|---|---|
| ESP-IDF | `$IDF_PATH/Kconfig` | `<project>/sdkconfig` |
| Zephyr | `<app>/Kconfig` if present, else `$ZEPHYR_BASE/Kconfig` | `<build>/zephyr/.config` |
| RT-Thread | `<project>/Kconfig` (with `RTT_ROOT` / `PKGS_DIR`) | `<project>/.config` & `rtconfig.h` |

Both the main Kconfig location and the ~100 environment variables that relative
`source` paths depend on are read from your **build output**
(`build/config.env` for ESP-IDF, `build/build.ninja` for Zephyr). Without a build
output the extension cannot resolve the tree, and it will say so explicitly
rather than showing a partial one — run `idf.py reconfigure` or `west build`
first.

### Opening a project

- Double-clicking (or switching to) a **project root** Kconfig opens the visual
  editor automatically:
  - ESP-IDF: `main/Kconfig.projbuild` in your project, or `$IDF_PATH/Kconfig`
  - Zephyr: your app's `Kconfig`
- **Component Kconfig files do not auto-open** — they are a fragment without the
  top-level context. Open them explicitly from the context menu when you want
  just that fragment.
- Turn auto-open off with `kconfig.autoOpen.enabled`.

### Saving is non-destructive

The editor rewrites your config file but **keeps every line it does not
recognize** in place (deprecated options, renamed symbols, your own comments).
On a real ESP-IDF `sdkconfig` that is 191 lines / 188 symbol names preserved
byte-for-byte across a save, and saving twice produces byte-identical output.

## Extension Settings

This extension contributes the following settings:

- `kconfig.autoHeaderPath`: Path to write the generated C header file. Supports absolute paths or paths relative to .config directory (default: `config.h`)
- `kconfig.uiTheme`: UI theme of the visual editor, `default` (classic menuconfig tree) or `modern` (table layout). Takes effect when the panel is reopened
- `kconfig.autoOpen.enabled`: Auto-open the visual editor when you switch to a project root Kconfig (default: `true`)
- `kconfig.rtThread.pkgsDir`: `PKGS_DIR` path used to resolve RT-Thread packages. The extension auto-detects common locations and writes the detected value into this workspace setting automatically

## Usage

### Opening the Visual Editor

1. Right-click on any Kconfig file in the explorer
2. Select "Open Kconfig Visual Editor" from the context menu
3. Or click the configuration icon in the editor title bar when viewing a Kconfig file

### Editing Configuration

- Use the search box to quickly find configuration options
- Click checkboxes, input fields, or dropdown menus to modify values
- Click "Save" to save your changes
- Click "Discard" to discard unsaved changes
- Click "Reset" to reset all configurations to default values

## Build and Installation
1. Clone the repository:
   ```bash
   git clone https://github.com/ai-embedded/vscode-kconfig-visual-editor.git
   cd vscode-kconfig-visual-editor
    ```
2. Install dependencies and compile:
   ```bash
   npm install
   npm run compile
   ```
3. Package the extension:
   ```bash
    npm run package-extension
   ```

4. Install the generated `.vsix` file in VSCode:
   ```bash
    code --install-extension artifacts/release/kconfig-visual-editor-<version>.vsix
   ```

## Release Notes

- 1.0.1:
   - **Zephyr `prj.conf` / `sysbuild.conf` minimal delta sync on save**: Added `kconfig.zephyr.syncPrjConf` (enabled by default). When saving in Zephyr mode, changed `CONFIG_*` entries are incrementally merged back into `prj.conf` (or `sysbuild.conf` / `sysbuild/<domain>.conf`) so changes survive `west build -t pristine`.
   - **Marketplace metadata & search keyword optimization**: Updated localized `displayName` to `Kconfig Visual Editor (ESP-IDF, Zephyr, RT-Thread)`, synced the Traditional Chinese `description`, prioritized core SDK keywords, added `west` and `autoconf`, and trimmed overly generic keywords.
   - **Packaging fix**: Removed `--no-rewrite-relative-links` from `vsce package` so relative links and images resolve properly on the Marketplace page.

- 1.0.0:
   - **Performance refactor — opens much faster**: Reworked parsing, caching, initial transfer and rendering. On a large Zephyr project (31,632 nodes), cold backend initialization drops from ~4.2 s to ~1.45 s; with the optional `kconfig.prewarm.enabled` background prewarm, opening to full readiness in real VS Code takes ~0.8 s. Parsing 20,000 symbols / 1,001 cascaded `source` files drops from 7.7 s to 0.77 s. Initial menu transfer is gzip-compressed from 11.23 MB to 0.95 MB (SSH Remote first-screen tail 6.7 s → 0.6 s), and Webview first-screen rendering drops from 2.3 s to 0.5 s.
   - **New Zephyr project support**: Auto-detects Zephyr workspaces, reads ~100 Kconfig environment variables from `build/build.ninja` (falling back to `CMakeCache.txt`), locates `<app>/Kconfig` or `$ZEPHYR_BASE/Kconfig`, reads/writes `<build>/zephyr/.config`, and generates `include/generated/zephyr/autoconf.h`. Supports `kconfig.zephyr.zephyrBase`, `.west` workspace discovery, and a static preview fallback without build artifacts.
   - **New ESP-IDF project support**: Auto-detects ESP-IDF projects and subprojects inside an `esp-idf` repo, resolves the component Kconfig environment from `build/config.env`, reads/writes `sdkconfig`, and generates `build/config/sdkconfig.h`. Supports `kconfig.espIdf.idfPath`, official ESP-IDF extension settings, environment variables, and automatic discovery via `eim_idf.json` / `esp_idf.json`, plus static-scan fallback and folder-picker guidance when no build output exists.
   - **Kconfig semantics aligned with Kconfiglib**: Implemented and fixed `select` / `imply` / `choice` (including nested choices, choice m-mode and member defaults), `tristate`, `range` (including macro bounds and conditional ranges), `default ... if`, `configdefault`, `def_bool` / `def_int`, single-quoted strings, `$(VAR)` / `${VAR}` / bare `$VAR` expansion, digit-leading symbols, `dt_*` no-EDT defaults, forward references, and more. Interactive switching parity on real projects (no-EDT / defaults-only mode: 432 steps for Zephyr, 645 for ESP-IDF, 1005 for RT-Thread) reports 0 mismatches; on the real-world corpus (RT-Thread stm32h750-artpi), `.config` / `defconfig` / `config.h` are byte-identical to official Kconfiglib.
   - **Safer saves — no user data loss**: Unknown lines (deprecated options, renamed symbols, comments) and original line endings are preserved on save; supports UTF-8 BOM and CRLF/LF; writes atomically and preserves symlinks/hardlinks/file permissions; refuses to overwrite when the file was modified externally, and refuses to save non-UTF-8 files. RT-Thread generates `rtconfig.h`; ESP-IDF and Zephyr write their respective header paths automatically.
   - **UI and UX improvements**: Both themes (classic menuconfig / table) support virtual scrolling, collapse-state memory, `CONFIG_` prefix search, nested choices, empty-menu handling, keyboard navigation, and three-language UI. Added "Reload from Disk" and "Show Log" commands; `sdkconfig` / `prj.conf` / `.config` / `rtconfig.h` all have explorer/editor entry points.
   - **Stability and engineering**: Improved RT-Thread separate SDK root (`kconfig.rtThread.rttRoot`) and per-request `PKGS_DIR` injection so multi-root workspaces no longer leak packages; removed the never-functional LSP language server; menu tree and indexes are released when the panel closes, with idle cache eviction; added optional startup timing diagnostics.
 
- 0.4.0:
   - Missing default value of a choice drop-down box

- 0.3.0:
   - Optimized loading speed and enhanced the display speed of large-scale engineering loading, supporting RT-Thread large-scale engineering
   - Fixed some compatibility issues with Kconfig syntax

- 0.2.1:
    - Fix the error of saving the choice

- 0.2.0:
    - Added table-style Kconfig visual editor
    - Support for RT-Thread environment variable PKGS_DIR
    - Fixed some Kconfig syntax display errors

- 0.1.0 - Initial release with basic Kconfig syntax highlighting and auto-completion

## Testing & Validation

This extension has been thoroughly tested and validated with a wide range of real-world Kconfig files to ensure compatibility and stability. Complete test cases and example files can be found in the [test repository](./test-kconfig/README.md).

## Resources

- **GitHub Repository**: [ai-embedded/vscode-kconfig-visual-editor](https://github.com/ai-embedded/vscode-kconfig-visual-editor)
- **Issue Tracker**: [GitHub Issues](https://github.com/ai-embedded/vscode-kconfig-visual-editor/issues) for bugs and feature requests
- **Examples & Test Suite**: [test-kconfig/README.md](./test-kconfig/README.md)

### Feedback & Contributions

Encountered issues or have suggestions for improvement? We welcome:
- **Report Issues**: Please attach relevant Kconfig files or reproduction steps when submitting issues
- **Contribute Code**: We welcome any form of Pull Requests
- **Improve Testing**: Provide more test cases to help us continuously improve

## License

Licensed under the Apache License, Version 2.0

## Acknowledgments

This extension was developed with reference to the following excellent open source projects:

1. **[Kconfiglib](https://github.com/ulfalizer/Kconfiglib)** - Kconfig syntax compatibility reference
2. **[vscode-esp-idf-extension](https://github.com/espressif/vscode-esp-idf-extension)** - UI design reference
3. **[vscode-kconfig](https://github.com/trond-snekvik/vscode-kconfig)** - Syntax highlighting reference

We are grateful to the authors and contributors of these projects for their outstanding work and contributions to the open source community.
