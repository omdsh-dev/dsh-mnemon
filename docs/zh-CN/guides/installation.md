# 安装与启动

**简体中文** | [English](../../en/guides/installation.md) | [文档中心](../README.md)

本页写给第一次使用的你：从一台还没装过 DeepSeek Harness（DSH）的电脑开始，装好 dsh-mnemon，并让对话用上第一条记忆，大约需要 10 分钟。已经在用 DSH？直接跳到[第 3 步](#3-安装并启用-dsh-mnemon)。

![在插件页添加 dsh-mnemon：输入包名、安装、立即启用，侧栏随即出现记忆系统](../../assets/install/zh-CN/install.gif)

本页截图与录屏来自真实的 DSH 0.2.0-rc.1 与 dsh-mnemon 0.5.19，采集方式见[安装图集](../../assets/install/README.md)。

## 选择使用方式

| 方式 | 适合 | 在哪里安装 dsh-mnemon |
|---|---|---|
| **网页（推荐）** | 在浏览器中使用 DSH，最容易开始 | 网页左侧的**插件 → 添加插件** |
| **桌面版** | 已经装好 DeepSeek Harness 桌面版 | 桌面版左侧的**插件 → 添加插件**，见[桌面版](#6-桌面版) |
| **命令行与 Headless** | 服务器、脚本和一次性任务 | `dsh plugin --profile <名称> add dsh-mnemon`，见[命令行与 Headless](#7-命令行与-headless) |

三种方式安装的是同一个 dsh-mnemon。默认情况下，记忆保存在本机的 `~/.mnemon`，网页和桌面版共用这份记忆。

## 1. 准备 Node.js、pnpm 与 Mnemon CLI

| 工具 | 用途 | 是否必需 |
|---|---|---|
| [Node.js](https://nodejs.org/) 22.19 或更高（推荐 22 或 24 LTS） | 运行 DSH | 必需 |
| pnpm | DSH 安装插件时调用它；没有它，插件页会提示“没有找到 pnpm，无法安装” | 必需 |
| Mnemon CLI | 记忆空间默认的本地存储 Mnemon Native 需要它；运行时记忆与项目档案不需要 | 推荐，也可以以后再装 |

装好 Node.js 后，在终端（Windows 上为 PowerShell）中运行：

```sh
node --version
npm install --global pnpm
npm install --global @mnemon-dev/mnemon@latest
mnemon --version
```

也可以通过 pnpm 或 Yarn Classic（v1）全局安装 Mnemon CLI：

```sh
pnpm add -g @mnemon-dev/mnemon@latest
```

```sh
yarn global add @mnemon-dev/mnemon@latest
```

两个 `--version` 都打印出版本号即可。Homebrew、Go 与 Windows 手工安装等方式见[Mnemon CLI 的其他安装方式](#mnemon-cli-的其他安装方式)。

## 2. 启动 DSH

```sh
npx @deepseek-ai/dsh web
```

DSH 在 `http://127.0.0.1:3080` 启动，并自动在浏览器中打开一个带一次性令牌的地址；终端里也会打印这个地址。使用期间保持终端开着，按 `Ctrl+C` 停止 DSH。

- 这条命令使用 npm 上 `latest` 标签的 DSH，`latest` 与 `next` 可能不同。要明确选择 RC2，可在 Node >=24.9.0 下使用 `npx @deepseek-ai/dsh@0.2.2-rc.2 web`。仍受支持的旧宿主见[兼容性与升级](../reference/compatibility.md)。
- 经常使用时可以全局安装：`npm install --global @deepseek-ai/dsh`，之后运行 `dsh web` 即可；[命令行方式](#7-命令行与-headless)也需要全局安装的 `dsh`。

第一次打开时：

1. DSH 0.2 会先显示**预览版说明**，点击**继续**。
2. 在**添加一个 API Key 开始使用**中粘贴你在 [DeepSeek 开放平台](https://platform.deepseek.com/) 创建的 API Key，点击**保存并继续**。也可以先点**稍后配置**，之后在**设置**中填写；安装插件不需要 Key，对话需要。

<p align="center"><img src="../../assets/install/zh-CN/install-02-api-key.jpg" alt="DSH 首次打开时的“添加一个 API Key 开始使用”对话框，下方是“稍后配置”与“保存并继续”" width="760" /></p>

## 3. 安装并启用 dsh-mnemon

1. 点击左侧的**插件**，再点击右上角的**添加插件**。
2. 输入 `dsh-mnemon`，点击**安装**。对话框右侧的**安装源**由 DSH 自动选择：你自己选择之前，它会使用响应更快的那个，在中国大陆通常是**中国大陆镜像源**，在其他地区是 **npm 官方源**，一般不需要修改。
3. 几秒后显示**已安装**和版本号，点击**立即启用**。不需要重启 DSH。
4. 左侧出现**记忆系统**，安装就完成了。

| 输入包名并安装 | 安装完成，立即启用 |
|---|---|
| ![“添加插件”对话框中输入了 dsh-mnemon，安装源为中国大陆镜像源](../../assets/install/zh-CN/install-04-add.jpg) | ![“已安装”对话框显示 dsh-mnemon 版本 0.5.19，下方是“立即启用”](../../assets/install/zh-CN/install-05-installed.jpg) |

“已安装”卡片中的简介来自软件包信息，所以是英文。插件列表中的名称与说明会跟随界面语言。

习惯命令行时，也可以用下面的命令安装，再按第 2 步启动 DSH；DSH 正在运行时，安装后需要重启它。其余命令见[命令行与 Headless](#7-命令行与-headless)。

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-mnemon
```

### 手动安装后设置无法保存

包内的 `cordis.patch.yml` 是**随 bundle 自动加载的配置层**，启用 `dsh-mnemon` 后 DSH 会加载它。它不是需要复制到 Profile 的模板。再次复制其中的 `insert` 块，会产生 ID 相同的第二组 `mnemon-bundle` 和 `mnemon`，导致设置报错：`Configuration for "mnemon" is overridden by a home patch or command-line overlay`。

如果 Profile 中存在这类重复插入：

1. 停止 DSH，备份对应 Profile 的 `cordis.patch.yml` 和 `package.json`。
2. 确认该 Profile 的 `package.json` 中 `dsh.profile.bundles` 已包含 `dsh-mnemon`；没有时，先通过插件页或上面的 CLI 安装并启用 bundle，再进行恢复。
3. 将复制条目中自定义过的值保留到对应组件 ID 的一条顶层覆盖中，例如 `- id: mnemon` 或 `- id: mnemon-source-skills`。与已有覆盖逐项核对合并：`config` 覆盖的是完整对象，不是逐字段追加。
4. 从 Profile patch 中移除复制的 **Mnemon 插入项**，保留其他插件、注释和覆盖。如果同一个 `insert` 块还有其他插件，只移除其中的 Mnemon 项；空的 `insert` 块也应移除。
5. 如需在 Profile 中明确启用 bundle，只保留以下顶层行；子组件由包自动提供：

   ```yaml
   - id: mnemon-bundle
     name: dsh-mnemon/bundle
     disabled: false
   ```

6. 重启 DSH，保存一项设置（例如技能的自进化开关），再次重启后确认仍生效。此配置修复不会移动或删除运行时记忆、项目档案、记忆空间或技能文件。

只删除嵌套的 `config` 块不能消除重复 ID。只有一次 bundle 插入时，包内嵌套的默认配置可以正常覆盖，无需删除。如果确实由 home patch 或命令行覆盖控制设置，应修改其所属配置层；不要套用这份针对重复插入的恢复步骤。

## 4. 确认安装成功

点击**记忆系统**，默认打开**状态**页：

- 顶栏显示**已连接 · 分层策略**；
- **记忆引擎**卡片显示 `dsh-mnemon 0.5.19` 或更新的版本；
- 装好 Mnemon CLI 时，**记忆 Provider** 中的 Mnemon Native 显示“服务就绪”和 CLI 版本。没有装时显示“未找到 Mnemon CLI”，运行时记忆与项目档案照常使用。

![记忆系统的状态页：dsh-mnemon 0.5.19、三个记忆层，以及显示 Mnemon 0.2.7 的 Mnemon Native](../../assets/install/zh-CN/install-07-status.jpg)

## 5. 保存第一条记忆

1. 点击**新会话**，输入一句希望它记住的话，例如：`记住：我在 Lumen 项目负责结账页性能，回答请尽量简洁。`
2. 回复下方出现**本回合记忆 · 写入 1**，展开即可看到这一轮写入的运行时记忆。
3. 点击这一条，记忆系统会打开**运行时记忆**并高亮它。之后的每一轮对话都会带上它。

![输入一句要记住的话，回复下出现“本回合记忆 · 写入 1”，点击条目后在运行时记忆中看到它](../../assets/install/zh-CN/first-memory.gif)

| 这一轮写入了什么 | 在记忆系统中查看 |
|---|---|
| ![回复“已记住”，回合记忆栏列出一条运行时记忆更新](../../assets/install/zh-CN/first-01-reply.jpg) | ![运行时记忆页高亮新写入的用户画像条目](../../assets/install/zh-CN/first-02-runtime.jpg) |

模型会自己决定写入的措辞与位置，你看到的文字可能不同。接下来请看[入门指南](./getting-started.md)：项目档案、记忆空间，以及把一段回复**存入记忆**。

## 6. 桌面版

DeepSeek Harness 桌面版的**插件**页与网页相同：**插件 → 添加插件 → 输入 `dsh-mnemon` → 安装 → 立即启用**。

- 桌面版使用它自己的 `desktop` profile。从 DSH 0.2 起，命令行不再管理这个 profile，请在桌面版的插件页中安装和管理插件。
- 桌面版窗口从应用自己的 `dsh-app://app/` 地址加载。dsh-mnemon 0.5.18 及更早的版本会把它当成远程页面，于是记忆系统和插件设置变为只读（[#310](https://github.com/omdsh-dev/dsh-mnemon/issues/310)）。0.5.19 已修复，更新 dsh-mnemon 即可，不需要修改配置。
- DSH 0.3.0-rc.4 升级后若记忆页无法打开或报 HTTP 405，请打开**插件 → DSH Mnemon**。若显示可用更新，请更新至 1.0.1 或更高版本，再完全退出并重新打开 DSH。无需删除配置或记忆数据。
- 记忆页可用时，也可以在**记忆系统 → 状态 → 版本 → 更新**中更新 dsh-mnemon，详见[版本检查与更新](./operations.md#版本检查与更新)。dsh-mnemon 0.5.21 及更早的版本在桌面版中做不到这一点；在 DSH 0.2.1 上，0.5.30 及更早的版本也做不到，更新会停在 `already-installed`。从这些版本更新一次即可：在插件页**卸载** dsh-mnemon，再通过**添加插件**重新安装，输入**版本**弹窗显示的最新版本，例如 `dsh-mnemon@1.0.13`。记忆数据与设置都会保留。
- 在桌面版中更新 dsh-mnemon 后，完全退出应用再重新打开（macOS 上按 `Cmd+Q`），新版本才会加载。更新后出现报错时，处理方法见[常见问题](#常见问题)。

## 7. 命令行与 Headless

本节写给服务器、脚本、一次性任务和开发检出。需要：

- [兼容性与升级](../reference/compatibility.md)列出的 DSH 版本、Node.js `^22.19.0 || >=24.0.0`，以及 pnpm；
- 一个能够创建独立任务 Agent 的 DSH 模型路由，任务 Agent 如何启动见 [Provider 要求](../reference/configuration.md#provider-要求)；
- 仅在使用 Mnemon Native 时需要 Mnemon CLI，安装方式见[第 1 步](#1-准备-nodejspnpm-与-mnemon-cli)或 [Mnemon CLI 的其他安装方式](#mnemon-cli-的其他安装方式)；其他 Provider 连接各自的服务。

全局安装 DSH，再核对正在使用的版本以及 npm 上可用的版本：

```sh
npm install --global @deepseek-ai/dsh
dsh --version
npm view @deepseek-ai/dsh dist-tags
```

把 dsh-mnemon 安装到带完整工作台的 Web profile，然后启动 DSH；DSH 正在运行时则重启它：

```sh
dsh plugin --profile web add dsh-mnemon
dsh web
```

开发检出改用绝对路径安装：

```sh
dsh plugin --profile web add "link:/absolute/path/to/dsh-mnemon"
```

### Headless

不同 profile 的插件互不影响。一次性任务也要用记忆时，把 dsh-mnemon 另外安装到 Headless profile；开发检出同样使用 `link:` 路径：

```sh
dsh plugin --profile headless add dsh-mnemon
dsh --profile headless "回答前先检查持久化的项目上下文。"
```

Headless 会挂载与 Web Agent 相同的运行时上下文、项目档案、记忆空间工具、生命周期提示和受监督写入路径，但不会挂载工作台、对话按钮、RPC 通道或交互式斜杠命令界面。两者的差别见 [Profile 能力面](../reference/interfaces.md#profile-能力面)，例如一次性任务退出时会取消尚未开始的空闲审查；Headless 按工作区保存记忆的位置见 [`workspace` 范围](../reference/configuration.md#workspace)。

### 更新与卸载

```sh
dsh plugin --profile web update dsh-mnemon
dsh plugin --profile web remove dsh-mnemon
```

- 更新后重启 DSH，新版本才会加载。
- 新版本发布后的 24 小时内，pnpm 11 的 `update` 会停留在已安装的版本，这时请带版本号安装新版本，见[常见问题](#常见问题)。
- 在网页和桌面版中，**记忆系统 → 状态 → 版本 → 更新**会像 `dsh plugin add dsh-mnemon@<版本>` 那样安装确切的新版本，因此不受 24 小时规则的限制。在 DSH 0.2.1 上，dsh-mnemon 0.5.30 及更早的版本会在这里停在 `already-installed`。从这些版本更新一次即可：网页先退出 DSH，运行 `dsh plugin --profile web add dsh-mnemon@<版本>`，再启动 DSH；桌面版在插件页**卸载** dsh-mnemon，再通过**添加插件**以 `dsh-mnemon@<版本>` 重新安装。见[版本检查与更新](./operations.md#版本检查与更新)。
- 换用另一个 DSH 版本之前，请按[升级顺序](../reference/compatibility.md#升级顺序)操作。
- 卸载只移除插件注册，不会删除全局、工作区或自定义目录中的任何记忆数据。

### 云端访问

如果需要通过云端域名访问 Web profile，不要直接发布 3080 端口。DSH 通过 Host 启动时输出的一次性 URL 建立浏览器会话，并用它认证全部 Mnemon RPC 与 stream。请按[云端 WebUI](./operations.md#cloud-hosted-webui)同时配置 HTTPS 反向代理或访问网关与可信 authority，再打开该启动 URL。

## Mnemon CLI 的其他安装方式

只有 Mnemon Native 使用 Mnemon CLI。请在运行 DSH 的那台机器上安装。推荐使用第 1 步的 npm 命令（Node.js 22+，macOS、Linux 与 Windows 通用），之后用 `mnemon update` 更新；状态页识别到所属 npm 安装时，也可以用“检查版本”中的更新操作。从 Homebrew、Go 或下载的二进制迁移到 npm 时，让 npm 全局命令目录在 PATH 中优先于旧命令，并同步调整 `MNEMON_CLI_PATH` / `mnemon.cliPath`。改变宿主环境后重启 DSH，再在状态页核对可执行文件路径。

macOS 也可以使用 Homebrew Cask：

```sh
brew install --cask mnemon-dev/tap/mnemon
```

macOS 和 Linux 可以通过 Go 安装：

```sh
go install github.com/mnemon-dev/mnemon@latest
```

Windows 手工安装时，官方发行包同时提供 AMD64 与 ARM64 ZIP。请将 `$version` 替换为最新的发布版本号（Windows 建议 `0.2.15` 或更高版本，部分主机上的 `0.2.9` 会在启动时以 `0xC0000005` 崩溃）。下面的 PowerShell 会把选定版本安装到可自动发现的用户 Programs 目录，并用官方 checksum 校验下载内容：

```powershell
$version = '0.2.9'
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'Arm64') { 'arm64' } else { 'amd64' }
$archiveName = "mnemon_${version}_windows_${arch}.zip"
$releaseBase = "https://github.com/mnemon-dev/mnemon/releases/download/v${version}"
$archive = Join-Path $env:TEMP $archiveName
$checksumFile = Join-Path $env:TEMP "mnemon_${version}_checksums.txt"
Invoke-WebRequest "${releaseBase}/${archiveName}" -OutFile $archive
Invoke-WebRequest "${releaseBase}/checksums.txt" -OutFile $checksumFile
$line = Get-Content $checksumFile | Where-Object { $_.EndsWith("  $archiveName") } | Select-Object -First 1
if (-not $line) { throw "Checksum entry not found for $archiveName" }
$expected = (($line -split '\s+')[0]).ToLowerInvariant()
$actual = (Get-FileHash -Path $archive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "Checksum mismatch for $archiveName" }
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\mnemon'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
Expand-Archive -Path $archive -DestinationPath $installDir -Force
$mnemon = Join-Path $installDir 'mnemon.exe'
& $mnemon --version
```

已经装好 Go 工具链时，Windows 上也可以继续使用 Go：

```powershell
go install github.com/mnemon-dev/mnemon@latest
$mnemonBin = go env GOBIN
if (-not $mnemonBin) {
  $mnemonBin = Join-Path (((go env GOPATH) -split ';')[0]) 'bin'
}
$mnemon = Join-Path $mnemonBin 'mnemon.exe'
& $mnemon --version
```

Windows 上，dsh-mnemon 会依次从 `PATH`、pnpm、npm 与 Yarn 配置的全局命令目录、导出的 `GOBIN` 或 `GOPATH`、默认 `%USERPROFILE%\go\bin`、`%LOCALAPPDATA%\Programs\mnemon` 和 Program Files 中发现原生 `mnemon.exe`，随后检查 `PNPM_HOME` 及其 `bin` 子目录、`NVM_SYMLINK`、`%LOCALAPPDATA%\pnpm` 及其 `bin` 子目录、`%APPDATA%\npm`、`%LOCALAPPDATA%\Yarn\bin`。查找这些全局 bin 目录时，缺少 AppData 环境变量会使用用户目录下的标准 `AppData\Local` / `AppData\Roaming` 路径。Windows 环境变量名称不区分大小写，PATH 目录可以带引号。在 NVM for Windows v2（shim 模式）下，自动发现会识别并避开 `.nodejs\mnemon.exe` 及硬链接到 `proxy.exe` 的 shim，优先使用 `pnpm`、`npm` 或 `yarn` 的真实启动器与原生二进制（仅在找不到任何其他安装时才回退到该 shim）。其他既有 PATH 命中和显式 `mnemon.cliPath` / `MNEMON_CLI_PATH` 选择仍优先。

也可以用 `npm install --global @mnemon-dev/mnemon@latest`、`pnpm add -g @mnemon-dev/mnemon@latest` 或 `yarn global add @mnemon-dev/mnemon@latest` 全局安装。经过验证的 npm、pnpm（包括 `global/v11` 目录结构）与 Yarn Classic 的 `mnemon.cmd` 启动器均受支持，包括带版本的全局目录、Yarn 的两跳 `.cmd` 包装和包链接：验证包身份与静态 JavaScript 目标后，普通命令优先直接调用匹配的原生二进制，继续隐藏 Windows 控制台；缺少匹配二进制时通过 Node 调用已验证的入口，不通过 shell 执行 batch 内容。pnpm 安装请用 `pnpm add -g @mnemon-dev/mnemon@latest` 更新，Yarn 安装请用 `yarn global add @mnemon-dev/mnemon@latest` 更新；包不属于 npm 已验证的全局目录时，状态页不会提供 npm 更新操作。

Windows 上，Mnemon 和 ByteRover 支持用户 `.npmrc` 中的 `global-bin-dir` 和 `prefix`，也会读取 pnpm 全局 `rc` 中的 `global-bin-dir` 或 `config.yaml` 中的 `globalBinDir` / `global-bin-dir`，以及 Yarn 的 `YARN_PREFIX` 或用户 `.yarnrc` 中的 `prefix`。可用 `npm_config_global_bin_dir` 或 `npm_config_prefix` 指定绝对路径。自动发现不读取项目配置，也不启动包管理器。改变环境后重启 DSH，或将 `cliPath` 明确指向生成的启动器或原生可执行文件。`pnpm bin -g`、`yarn global bin` 和 PowerShell 的 `Get-Command mnemon` 可以核对终端选中的目录与命令；桌面进程继承的环境可能不同。任意其他 `.cmd` / `.bat` wrapper 仍不受支持。

DSH 内嵌在 Electron 桌面主进程时，经过验证的 npm 启动器会在子进程中以 `ELECTRON_RUN_AS_NODE=1` 运行，覆盖记忆命令、版本检查和 npm 更新，并保留已保存的 embedding 设置。桌面应用自身的环境变量不变。如果桌面壳关闭了 Electron 的 `runAsNode` fuse，请将 `mnemon.cliPath` 指向当前平台的 Mnemon 原生二进制，详见[故障排查](./operations.md#故障排查)。

如果 DSH 仍然找不到二进制，请设置 `MNEMON_CLI_PATH`，或把 `mnemon.cliPath` 写入用户设置；不要为此整体替换插件的 profile patch（参见[配置参考](../reference/configuration.md)）：

```yaml
mnemon:
  cliPath: 'C:\Users\alice\AppData\Local\Programs\mnemon\mnemon.exe'
```

`mnemon status` 会打开有效 Store，可能初始化数据或执行上游迁移，不要把它当作完全无副作用的安装探测。

## 常见问题

### 安装时提示“dsh-mnemon@… 与 DSH … 不兼容”

![插件安装失败：dsh-mnemon@0.5.18 与 DSH 0.2.0-rc.1 不兼容，下方有“编辑”与“重试”](../../assets/install/zh-CN/trouble-incompatible.jpg)

DSH 在安装插件前，以及每次启动时，都会检查插件声明支持的 DSH 版本，不包含自身版本的插件会被拒绝。截图中是 DSH 0.2.0-rc.1 拒绝只声明支持 DSH 0.1.7 的 dsh-mnemon 0.5.18；各 DSH 接受哪些版本，见[兼容性与升级](../reference/compatibility.md)。

- 先确认 npm 上的版本：`npm view dsh-mnemon version`。
- 如果在 DSH 0.4.1-alpha.1 上看到插件市场指定安装 `dsh-mnemon@1.0.10` 等旧版，请在同一配置下通过**添加插件**安装 `dsh-mnemon@1.0.13`。重启 DSH 后核对已安装的版本。
- 新版本发布后的 24 小时内，pnpm 默认不会选用刚发布的版本，会改装一个较早的版本，于是出现这个提示；一天内连续发布时会退得更早。DSH 接受这个较早的版本时，DSH 0.2.1 的**添加插件**会说明实际安装的版本，DSH 0.2.0 则没有提示，请在状态页核对版本号。此时点击**编辑**，输入带版本号的 `dsh-mnemon@1.0.13`（以 `npm view` 显示的版本为准），再点击**安装**；命令行为 `dsh plugin --profile web add dsh-mnemon@1.0.13`。也可以等 24 小时后重试。
- 用带版本号的方式安装后，profile 会固定在这个版本。之后在新版本发布满一天后运行 `dsh plugin --profile web update --latest dsh-mnemon` 升级；一天之内同样带版本号安装新版本。
- 不要为旧版本执行 `allow-version` 等“接受风险”的操作：旧版本确实没有在该 DSH 上验证过。

### 插件页提示“没有找到 pnpm，无法安装”

运行 `npm install --global pnpm`，然后在新的终端中重新启动 DSH，让 DSH 能在 PATH 中找到 pnpm。命令行对应的提示是 `pnpm was not found; install pnpm and make it available on PATH.`

### 无法连接安装源

点击对话框右侧的**安装源**，在中国大陆镜像源与 npm 官方源之间切换后重试；公司内网可以填写自定义地址。

### 状态页显示“未找到 Mnemon CLI”

按[第 1 步](#1-准备-nodejspnpm-与-mnemon-cli)安装 CLI 后重启 DSH。DSH 会在 PATH 和常见安装目录中查找 `mnemon`；仍然找不到时，按[Mnemon CLI 的其他安装方式](#mnemon-cli-的其他安装方式)设置 `mnemon.cliPath`。

### 在另一台设备上打开时，记忆系统是只读的

从另一台设备访问 DSH 时（例如通过 `--trusted-host` 配置的地址），记忆系统默认只读，页面会写明原因。确实需要远程管理时，按[运维指南](./operations.md#remote-management)设置 `remoteAccess: trusted-host` 并重启 DSH。桌面版窗口和本机浏览器都不属于远程页面。

### 更新后启用时提示 ERR_PACKAGE_PATH_NOT_EXPORTED

在 DSH 运行期间更新了 dsh-mnemon（例如在桌面版的插件页中更新），接着启用组件，可能看到：

```text
Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './starter' is not defined by "exports" in …/node_modules/dsh-mnemon/package.json
```

新版本已经装好，但正在运行的 DSH 仍按旧版本的包信息加载，找不到新版本才有的入口：从 0.5.17 或更早的版本更新时是 `./starter`，从 0.5.18 或 0.5.19 更新时是 `./bundle`。从 0.5.18 或 0.5.19 更新时，提示也可能是 `mnemon-bundle (dsh-mnemon/bundle): pending (waiting for service: mnemonStarterReady)`，因为正在运行的 DSH 仍保留旧的组件组。两种情况都完全退出 DSH 再重新打开即可：桌面版在 macOS 上按 `Cmd+Q`；命令行按 `Ctrl+C`，再重新运行 `dsh web`。

使用 0.5.18 或 0.5.19 时，不要为了消除这条提示而关闭 `dsh-mnemon/starter`，否则会遇到下一条问题。

### DSH 提示“waiting for service: mnemonStarterReady”

![插件页中 dsh-mnemon 的详情：包含的组件共 11 个、11 个已停用，第一行 dsh-mnemon/starter 显示“已关闭”；侧栏没有记忆系统](../../assets/install/zh-CN/trouble-starter-off.jpg)

DSH 启动时在终端中打印，或在插件页启用时弹出提示：

```text
dsh: warning: 1 entry did not activate
mnemon-bundle (cordis:group): pending (waiting for service: mnemonStarterReady)
```

侧栏没有**记忆系统**，插件页中 dsh-mnemon 的组件全部显示“已关闭”。这是因为 `dsh-mnemon/starter` 被关闭了：0.5.18 与 0.5.19 由这一行单独在记忆组件加载前准备依赖解析，其余组件都要等它就绪。

- 点击**插件 → DSH Mnemon**，打开 `dsh-mnemon/starter` 一行的开关。记忆系统随即出现；没有出现时重启 DSH。
- 桌面版会把它当作启动失败，显示插件恢复页。点击**卸载此插件并继续检测**（记忆数据保留），应用启动后按[第 3 步](#3-安装并启用-dsh-mnemon)重新添加 dsh-mnemon。重新安装 0.5.18 或 0.5.19 时，这个开关仍是关闭的（它保存在 profile 中），因此接着按上一条打开它。
- 0.5.20 起没有单独的开关：组件组自己准备依赖解析，残留的设置会被忽略。提示中的名称是 `dsh-mnemon/bundle` 时，说明刚更新到 0.5.20 而没有重启，DSH 仍在运行旧的组件组，完全退出 DSH 再重新打开即可。

### 轻量上下文启用后立即关闭，或设置无法应用

Starter 已包含轻量上下文、范围限制、自动记录和通用策略。再单独安装这些策略包，可能让同一个组件被两个 bundle 重复插入，出现加载后立即 `disposed` 或开关无法保存。启动时，Mnemon 会合并这种未修改的默认策略 bundle：只保留 Starter 的组件入口，保留安装包、用户 patch、启用状态和配置，不修改记忆数据。自定义过的策略 bundle 不会自动移除；只读 profile 会记录恢复提示。

若使用旧版插件或自定义 bundle，请在 DSH 插件页保留 `dsh-mnemon` bundle，关闭重复选择的独立策略 bundle（例如 `dsh-mnemon-strategy-light-context`），然后重启，通过 Mnemon 的组件开关启用轻量上下文。不要卸载策略包或删除记忆目录。

轻量上下文是投影增强，`memoryView.strategyTypeId` 应选择实际的主策略，例如 `general` 或 `default-three-tier`。如果手动配置成了 `light-context`，请在“主策略”中选回要使用的主策略，再开启轻量上下文；保留原有 `entries` 和 `maxProjectionCharacters` 配置。启用增强不需要关闭主策略。

### 升级 DSH

先在现有的 DSH 中更新 dsh-mnemon，再升级 DSH，然后再更新一次 dsh-mnemon。否则 DSH 0.2 启动时会停用 0.5.19 之前的版本，记忆数据不受影响，更新插件后即可恢复；在 DSH 0.2.1 上，0.5.30 及更早的版本仍会运行，但记忆子 Agent 与**检查版本 → 更新**都会失败。每个较早的 DSH 应保留哪个版本，见[更早的 DSH](../reference/compatibility.md#更早的-dsh)；具体步骤，包括**检查版本 → 更新**停在 `already-installed` 时如何更新一次，见[升级顺序](../reference/compatibility.md#升级顺序)。
