# CodexMux CLI

[English](./README.md) | 简体中文

`codexmux-cli` 是一个独立于 GUI 工程的终端版 `Codex` 多账号、多实例管理工具。

核心能力包括：

- 导入和导出现有 `CodexAccount[]` JSON
- 在 `~/.codexmux` 下维护账号库和实例状态
- 为每个实例创建独立 `CODEX_HOME`
- 手动绑定和切换实例账号
- 支持内置 OAuth 授权登录并直接落库
- 刷新和展示 quota
- 支持 5h / Weekly / Code Review 三项 quota 与 reset 时间查看
- 按阈值自动切换到更高额度账号
- 通过 `codexmux instances run --managed` 启动受管实例

## 工作目录

Windows:

```text
C:\Users\wjh\Projects\cockpit-tools-main\codexmux-cli
```

WSL:

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
```

## 本地账号数据

默认调试账号文件：

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli/local-data/codex_accounts_2026-03-18.json
```

该目录仅用于本机开发调试，不应提交真实令牌数据。

## 使用

安装依赖不是必须的，这个子项目当前只依赖 Node.js 内置模块。

```bash
cd /mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
node src/cli.js help
```

也可以直接把它当成可执行脚本：

```bash
./src/cli.js help
```

Linux 单文件包首次启动时，如果当前不是 `root`，会尝试通过 `sudo` 自动安装到 `/usr/local/bin/codexmux`；如果当前就是 `root`，则会直接安装。安装完成后，后续统一使用：

```bash
codexmux
```

## 打包

Linux:

```bash
npm run build:linux
```

Windows:

```bash
npm run build:windows
```

当前会产出：

- `dist/codexmux-linux-x64-v0.1.0`
- `dist/codexmux-linux-x64-v0.1.0.tar.gz`
- `dist/codexmux-win-x64-v0.1.0.exe`
- `dist/codexmux-win-x64-v0.1.0.zip`

## 命令

```bash
codexmux accounts import-json --file <path>
codexmux accounts import-paste
codexmux accounts list
codexmux accounts export --file <path> [account-id-or-email...]

codexmux instances create [name]
codexmux instances list
codexmux instances bind <instance> <account>
codexmux instances switch <instance> <account>
codexmux instances run <instance> [--managed] [--refresh-seconds 60] [-- <codex-args...>]

codexmux quota refresh --all
codexmux quota refresh <account>
codexmux quota show
codexmux quota watch [--interval-seconds 600]

codexmux policy set <instance> --mode manual|auto --threshold 5

codexmux oauth start
codexmux oauth finish [login-id] [--callback-url <url>]
codexmux oauth login
codexmux oauth status
codexmux oauth cancel [login-id]

codexmux install [--force]
```

## 运行时目录

默认运行时目录：

```text
~/.codexmux
```

也可以通过环境变量覆盖：

```bash
CODEXMUX_HOME=/path/to/runtime node src/cli.js accounts list
```

目录结构示例：

```text
~/.codexmux/
  accounts/
    index.json
    items/
      <account-id>.json
  instances/
    index.json
    <instance-slug>/
      codex-home/
        auth.json
        config.toml
```

## 示例

```bash
node src/cli.js accounts import-json \
  --file ./local-data/codex_accounts_2026-03-18.json

node src/cli.js instances create demo-a
node src/cli.js instances switch demo-a 2814559905@qq.com
node src/cli.js policy set demo-a --mode auto --threshold 10
node src/cli.js instances run demo-a --managed --refresh-seconds 60

node src/cli.js oauth login
```

## 验证

```bash
npm test
```

更完整的设计草案见 [docs/codexmux-cli-plan.md](/mnt/c/users/wjh/projects/cockpit-tools-main/codexmux-cli/docs/codexmux-cli-plan.md)。
