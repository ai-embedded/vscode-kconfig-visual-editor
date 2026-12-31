# Kconfig 可视化编辑器 for VSCode

[English](README.md) | **中文**

VSCode Kconfig / menuconfig 可视化编辑器，支持 **ESP-IDF**、**Zephyr** 与 **RT-Thread**（兼容 `sdkconfig`、`prj.conf`、`.config`、`rtconfig.h` 及通用 `Kconfig` 文件），提供语法高亮与代码片段。

![Kconfig Visual Editor](images/kconfig-visual-editor.png)

支持 2 套渲染 UI 风格，可在设置中切换：

1. 经典 menuconfig 风格

![default](images/default.png)

2. 表格式配置编辑器

![modern](images/modern.png)


## 功能特性

### 语言支持

- Kconfig 文件语法高亮
- 支持多种 Kconfig 文件格式（Kconfig、Kconfig.*）
- 常用 Kconfig 结构的代码片段

#### 支持的 Kconfig 语法

**配置定义语句**
- `config` - 定义配置符号
- `menuconfig` - 定义可配置的菜单项
- `choice` - 定义选择组

**数据类型**
- `bool` - 布尔类型
- `tristate` - 三态类型 (y/m/n)
- `string` - 字符串类型
- `int` - 整数类型
- `hex` - 十六进制类型

**控制流程**
- `if...endif` - 条件块
- `menu...endmenu` - 菜单块
- `choice...endchoice` - 选择块
- `optional` - 可选标记

**依赖关系**
- `depends on` - 依赖条件
- `visible if` - 可见性条件
- `select` - 自动选择其他选项
- `imply` - 弱依赖（暗示）

**值设置**
- `default` - 默认值
- `def_bool` - 定义布尔值及默认值
- `def_tristate` - 定义三态值及默认值
- `range` - 数值范围约束

**文件包含与菜单**
- `source` - 包含 Kconfig 文件
- `rsource` - 相对路径包含
- `osource` - 可选包含
- `orsource` - 可选相对路径包含
- `mainmenu` - 主菜单标题
- `comment` - 注释文本

**文本与选项**
- `prompt` - 提示文本
- `help` / `---help---` - 帮助文本块
- `option` - 特殊选项 (defconfig_list, modules, allnoconfig_y)

**表达式与运算符**
- 比较运算符：`=`、`!=`、`<`、`>`、`<=`、`>=`
- 逻辑运算符：`!`、`&&`、`||`
- 括号：`(`、`)`

**常量与值**
- 三态常量：`y` (yes)、`m` (module)、`n` (no)
- 数值：十进制和十六进制（0x 前缀）
- 字符串：双引号字符串，支持转义序列
- 注释：`#` 前缀
- 行续接：`\` 后缀

### 可视化配置编辑器

- 交互式 menuconfig 风格界面
- 搜索和过滤配置选项
- 实时依赖关系解析和验证
- 支持所有 Kconfig 类型（bool、tristate、string、int、hex、choice）
- 可折叠的菜单树，便于导航
- 保存、丢弃和重置配置更改
- 多语言支持（中文和英文）

## 安装方式

从 VSCode 扩展市场安装，或手动从 .vsix 文件安装。

## 支持的文件类型

### Kconfig 源文件

用于定义配置选项和菜单结构的文件:

- **`Kconfig`** - 主 Kconfig 文件（无扩展名）
- **`Kconfig.*`** - 带任意后缀的 Kconfig 变体文件:
  - `Kconfig.projbuild` - ESP-IDF 项目构建配置
  - `Kconfig.in` - Linux 内核 / Buildroot 包含文件
  - `Kconfig.dev`、`Kconfig.debug` - 自定义 Kconfig 模块
  - 以及任何其他 `Kconfig.*` 模式的文件

## 系统要求

- VSCode 1.60.0 或更高版本

## ESP-IDF、Zephyr 与 RT-Thread 工程

扩展会自动识别 **ESP-IDF**、**Zephyr** 与 **RT-Thread** 工作区并解析它们的 Kconfig 环境，
因此你看到的是完整的组件/模块配置树，而不只是你打开的那一个文件。

### 解析出什么

| SDK | 主 Kconfig | 写回的配置文件 |
|---|---|---|
| ESP-IDF | `$IDF_PATH/Kconfig` | `<工程>/sdkconfig` |
| Zephyr | 有则 `<app>/Kconfig`，否则 `$ZEPHYR_BASE/Kconfig` | `<build>/zephyr/.config` |
| RT-Thread | `<工程>/Kconfig`（配合 `RTT_ROOT` / `PKGS_DIR`） | `<工程>/.config` 与 `rtconfig.h` |

主 Kconfig 的位置，以及相对 `source` 路径所依赖的那约 100 个环境变量，都从你的
**构建产物**里读取（ESP-IDF 读 `build/config.env`，Zephyr 读 `build/build.ninja`）。
没有构建产物时解析不出树，扩展会**明确告知**而不是给你一棵残缺的树——
请先运行一次 `idf.py reconfigure` 或 `west build`。

### 打开工程

- 双击（或切换到）**工程根** Kconfig 会自动打开可视化编辑器：
  - ESP-IDF：工程内的 `main/Kconfig.projbuild`，或 `$IDF_PATH/Kconfig`
  - Zephyr：你的 app 的 `Kconfig`
- **组件 Kconfig 不会自动打开**——它是没有顶层上下文的一小片。只想看这一片时，
  用右键菜单显式打开。
- 用 `kconfig.autoOpen.enabled` 可以关掉自动打开。

### 保存不会丢东西

编辑器会重写配置文件，但**原样保留所有它不认识的行**（已废弃的选项、改了名的
符号、你自己写的注释）。在真实的 ESP-IDF `sdkconfig` 上，那是 **191 行 / 188 个
符号名**逐字节存活，且保存两次的输出逐字节相同。

## 扩展设置

本扩展提供以下设置选项：

- `kconfig.autoHeaderPath`: 生成的 C 头文件保存路径。支持绝对路径或相对于 .config 所在目录的路径（默认：`config.h`）
- `kconfig.uiTheme`: 可视化编辑器的 UI 主题，`default`（经典 menuconfig 树形）或 `modern`（表格式布局）。重新打开面板后生效
- `kconfig.autoOpen.enabled`: 切换到工程根 Kconfig 时自动打开可视化编辑器（默认：`true`）
- `kconfig.rtThread.pkgsDir`: 用于解析 RT-Thread 包的 `PKGS_DIR` 路径。扩展会自动探测常见位置，并把探测到的值自动写入此工作区设置


## 使用方法

### 打开 Kconfig 可视化编辑器

1. 右键点击任何 Kconfig 文件
2. 选择 "打开 Kconfig 可视化编辑器"
3. 或者在编辑器标题栏点击配置图标

### 编辑配置

- 使用搜索框快速查找配置项
- 点击复选框、输入框或下拉菜单修改配置值
- 点击 "Save" 保存更改
- 点击 "Discard" 丢弃未保存的更改
- 点击 "Reset" 重置所有配置为默认值

## 编译与安装
1. 克隆仓库：
   ```bash
   git clone https://github.com/ai-embedded/vscode-kconfig-visual-editor.git
   cd vscode-kconfig-visual-editor
    ```
2. 安装依赖并编译：
   ```bash
   npm install
   npm run compile
   ```
3. 打包扩展：
   ```bash
   npm run package-extension
   ```

4. 在 VSCode 中安装生成的 `.vsix` 文件：
   ```bash
    code --install-extension artifacts/release/kconfig-visual-editor-<version>.vsix
   ```

## 版本更新记录

- 1.0.1:
   - **Zephyr 保存时同步最小增量至 `prj.conf` / `sysbuild.conf`**：新增配置项 `kconfig.zephyr.syncPrjConf`（默认开启）。在 Zephyr 模式下保存时，将本次修改的 `CONFIG_*` 项按最小 diff 增量合并写回 `prj.conf`（或 `sysbuild.conf` / `sysbuild/<domain>.conf`），避免 `west build -t pristine` 或清理 `build/` 后丢失配置。
   - **优化插件市场展示名称与搜索关键词**：三语 `displayName` 统一更新为 `Kconfig Visual Editor (ESP-IDF, Zephyr, RT-Thread)`，补齐繁中 `description` 说明，前置核心 SDK 关键词，新增 `west`、`autoconf` 并精简泛词。
   - **修复打包相对链接问题**：移除 `vsce package` 的 `--no-rewrite-relative-links` 参数，使市场页面中的相对链接与图片路径正常解析。

- 1.0.0:
   - **性能重构，打开更快**：重写解析、缓存、首屏传输与渲染链路。大型 Zephyr 工程（31,632 个节点）冷启动后端初始化由约 4.2 秒降至约 1.45 秒；开启可选的 `kconfig.prewarm.enabled` 后台预热后，真实 VS Code 中打开到全量就绪约 0.8 秒。20,000 符号 / 1,001 个级联 `source` 的解析由 7.7 秒降至 0.77 秒；初始菜单传输经 gzip 压缩由 11.23 MB 降至 0.95 MB，SSH 远程首屏尾部由 6.7 秒降至 0.6 秒；Webview 首屏渲染由 2.3 秒降至 0.5 秒。
   - **新增 Zephyr 工程支持**：自动识别 Zephyr 工作区，从 `build/build.ninja`（回退 `CMakeCache.txt`）读取约 100 个 Kconfig 环境变量，定位 `<app>/Kconfig` 或 `$ZEPHYR_BASE/Kconfig`，读写 `<build>/zephyr/.config`，并生成 `include/generated/zephyr/autoconf.h`；支持 `kconfig.zephyr.zephyrBase`、`.west` 工作区发现及无构建产物时的静态预览兜底。
   - **新增 ESP-IDF 工程支持**：自动识别 ESP-IDF 工程及整仓 `esp-idf` 下的子工程，从 `build/config.env` 解析组件 Kconfig 环境，读写 `sdkconfig`，生成 `build/config/sdkconfig.h`；支持 `kconfig.espIdf.idfPath`、官方 ESP-IDF 插件配置、环境变量及 `eim_idf.json` / `esp_idf.json` 自动发现，无构建产物时支持静态扫描兜底与目录选择引导。
   - **Kconfig 语义对齐 Kconfiglib**：补齐并修复 `select` / `imply` / `choice`（含嵌套 choice、choice 的 m 模式与成员默认值）、`tristate`、`range`（含宏边界与条件 range）、`default ... if`、`configdefault`、`def_bool` / `def_int`、单引号字符串、`$(VAR)` / `${VAR}` / 裸 `$VAR` 宏展开、数字开头符号、`dt_*` 无 EDT 默认值、前向引用等语义；真实工程交互切换对拍（无 EDT / 纯默认值口径：Zephyr 432 步、ESP-IDF 645 步、RT-Thread 1005 步）0 失配，真实语料（RT-Thread stm32h750-artpi）的 `.config` / `defconfig` / `config.h` 三产物与官方 kconfiglib 逐字节一致。
   - **保存更安全，不丢用户数据**：保存时原样保留不认识的行（已废弃选项、改名符号、注释）与原有行尾风格，支持 UTF-8 BOM、CRLF/LF，原子写入并保留符号链接/硬链接/文件权限；磁盘文件被外部修改时拒绝覆盖，非 UTF-8 文件拒绝保存；RT-Thread 自动生成 `rtconfig.h`，ESP-IDF / Zephyr 自动写入各自头文件路径。
   - **体验与界面改进**：两套主题（经典 menuconfig / 表格式）均支持虚拟滚动、折叠状态记忆、搜索 `CONFIG_` 前缀、嵌套 choice、空菜单处理、键盘操作与三语界面；新增「从磁盘重新加载」和「显示日志」命令；`sdkconfig` / `prj.conf` / `.config` / `rtconfig.h` 均提供右键与编辑器入口。
   - **稳定性与工程化**：完善 RT-Thread 分离 SDK 根目录（`kconfig.rtThread.rttRoot`）与 `PKGS_DIR` 按请求注入，多工作区不再串包；移除从未生效的 LSP 语言服务器；面板关闭后释放菜单树与索引，空闲自动回收缓存；新增可选启动耗时诊断。

- 0.4.0:
   - 修复选择下拉框缺少默认值

- 0.3.0:
   - 优化加载速度，提升大型工程加载显示速度，支持 RT-Thread 大型工程
   - 修复部分 Kconfig 语法兼容性问题

- 0.2.1:
   - 修复 choice 保存错误

- 0.2.0：
   - 新增表格式 Kconfig 可视化编辑器
   - 支持 RT-Thread 环境变量 PKGS_DIR
   - 优化部分 Kconfig 语法显示错误

- 0.1.0:
   - 初始发布，支持基本 Kconfig 语法高亮和自动补全



## 测试与验证

本扩展已通过大量实际 Kconfig 文件测试验证，确保兼容性和稳定性。完整的测试用例和示例文件请参见 [测试资源库](./test-kconfig/README_zh.md)。

## 资源

- **GitHub 仓库**：[ai-embedded/vscode-kconfig-visual-editor](https://github.com/ai-embedded/vscode-kconfig-visual-editor)
- **问题反馈**：在 [Issues](https://github.com/ai-embedded/vscode-kconfig-visual-editor/issues) 区提交 Bug 或需求
- **示例与测试集**：[test-kconfig/README_zh.md](./test-kconfig/README_zh.md)

## 反馈与贡献

遇到问题或有改进建议？欢迎：
- **报告问题**: 提交 issue 时请附上相关 Kconfig 文件或复现步骤
- **贡献代码**: 我们欢迎任何形式的 Pull Request
- **完善测试**: 提供更多测试用例帮助我们持续改进

## 许可证

根据 Apache License 2.0 许可

## 致谢

本扩展的开发参考了以下优秀的开源项目：

1. **[Kconfiglib](https://github.com/ulfalizer/Kconfiglib)** - Kconfig 语法兼容性参考
2. **[vscode-esp-idf-extension](https://github.com/espressif/vscode-esp-idf-extension)** - UI 设计参考
3. **[vscode-kconfig](https://github.com/trond-snekvik/vscode-kconfig)** - 语法高亮显示参考

感谢这些项目的作者和贡献者的杰出工作，以及他们对开源社区的贡献。
