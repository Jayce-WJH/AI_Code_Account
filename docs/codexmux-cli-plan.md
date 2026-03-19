# CodexMux CLI 规划方案

## 1. 项目定位

`CodexMux CLI` 是一个独立的新项目，不修改当前 GUI 工程代码，只复用其中与 `Codex` 账号管理相关的核心逻辑。

目标是做一个面向终端的 `Codex` 多账号、多实例、多终端管理工具，适用于：

- Linux 服务器
- SSH 远程终端
- 本地多终端并发使用
- 手动或自动按额度切换账号

它不是 GUI 替代品，而是一个更适合服务器和终端工作流的专用工具。

## 2. 核心目标

第一阶段必须完成的目标：

1. 支持沿用当前项目的 `CodexAccount` JSON 结构导入账号。
2. 支持导出账号为同结构 JSON。
3. 支持一个服务器上创建多个独立 `Codex` 实例。
4. 每个实例使用独立 `CODEX_HOME`，互不干扰。
5. 支持在不同终端中让不同实例绑定不同账号。
6. 支持手动切换实例账号。
7. 支持按额度阈值进行自动切换和手动切换。

第二阶段目标：

1. 支持 OAuth 网页授权登录。
2. 支持更完整的交互式菜单。
3. 支持实例运行监控和更稳定的自动切换策略。

## 3. 非目标

以下内容不作为第一阶段目标：

- 不做桌面 GUI
- 不做全平台 IDE 管理，只聚焦 `Codex`
- 不做复杂的账号云同步
- 不做“无感热切换同一个已运行进程”的强保证

第一版的自动切换，本质上是实例级切换：重写实例目录里的 `auth.json`，必要时重启由本工具托管启动的 `codex` 进程。

## 4. 为什么要做成终端版

当前仓库里的 `Codex` 多开逻辑本质已经说明了一件事：`Codex` 的切号和多开核心不是 GUI，而是：

1. 维护一份本地账号库
2. 把目标账号写入目标 profile 的 `auth.json`
3. 通过独立的 `CODEX_HOME` 隔离实例

因此，终端版完全成立，而且更贴合真实使用场景：

- 在 Linux 服务器上长期运行
- 从 Win11 或其他电脑通过 SSH 连接
- 打开多个终端，每个终端对应一个实例
- 每个实例绑定不同账号

## 5. 是否更适合在 Linux 下开发

结论：**是，Linux 更适合作为主开发和主验证环境。**

原因如下：

1. 目标运行环境本身就是 Linux 服务器 + SSH，多终端行为应优先按 Linux 验证。
2. `CODEX_HOME`、子进程、信号、重启、终端会话管理在 Linux 上更直接。
3. 后续如果要接 `tmux`、`screen`、`nohup`、systemd user service，Linux 更自然。
4. 自动切换时如果需要管理子进程生命周期，Linux 的 `SIGTERM` / `SIGKILL` 行为更稳定清晰。
5. Windows 更适合作为 SSH 客户端，而不是主运行平台。

建议开发策略：

- 主开发环境：Linux 或 WSL
- 主测试环境：Linux
- 辅助访问环境：Win11 Terminal / PowerShell + SSH

如果当前机器主要是 Windows，也建议优先在 WSL 或远程 Linux 目录中跑这个工具。

### 5.1 Windows / WSL 路径约定

当前已知的账号 JSON 原始路径为：

```text
Windows:
C:\Users\wjh\Documents\codex_accounts_2026-03-18.json

WSL:
/mnt/c/Users/wjh/Documents/codex_accounts_2026-03-18.json
```

为避免后续开发时频繁引用用户目录，建议在新项目目录内保留一份本地副本，仅用于本机开发和调试，不提交到版本控制：

```text
Windows:
C:\Users\wjh\Projects\cockpit-tools-main\codexmux-cli\local-data\codex_accounts_2026-03-18.json

WSL:
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli/local-data/codex_accounts_2026-03-18.json
```

后续在 WSL 中建议直接进入：

```bash
cd /mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
```

参考实现仍然来自当前仓库：

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main
```

## 6. 总体方案

项目将作为当前仓库内的独立子目录存在，后续可单独拆仓。当前建议固定为：

```text
C:\Users\wjh\Projects\cockpit-tools-main\codexmux-cli
```

对应 WSL 路径：

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
```

目录结构例如：

```text
codexmux-cli/
  package.json
  README.md
  src/
    cli/
    commands/
    lib/
```

运行时数据目录默认放在：

```text
~/.codexmux
```

其中包含：

```text
~/.codexmux/
  accounts/
    index.json
    <account-id>.json
  instances/
    <instance-name>/
      auth.json
      config.toml
  instance-store.json
  oauth/
  logs/
```

## 7. 数据模型

### 7.1 账号

账号结构直接沿用当前项目中的 `CodexAccount`：

- `id`
- `email`
- `user_id`
- `plan_type`
- `account_id`
- `organization_id`
- `account_name`
- `account_structure`
- `tokens`
- `quota`
- `tags`
- `created_at`
- `last_used`

### 7.2 实例

每个实例至少包含：

- `id`
- `name`
- `codex_home`
- `bind_account_id`
- `switch_mode`
- `threshold_percent`
- `last_pid`
- `created_at`
- `last_started_at`

### 7.3 切换策略

- `manual`
  - 额度低于阈值时只提示，不自动切
- `auto`
  - 额度低于阈值时自动选新账号

默认阈值建议：

- `5%`

判定建议使用：

- `min(hourly_percentage, weekly_percentage)`

## 8. 多开模型

多开的本质是实例目录隔离，而不是窗口隔离。

例如两个实例：

```bash
CODEX_HOME=/srv/codexmux/instances/a codex
CODEX_HOME=/srv/codexmux/instances/b codex
```

这样：

- 终端 A 对应账号 A
- 终端 B 对应账号 B
- 二者互不影响

默认规则：

1. 一个账号同一时间只允许绑定给一个实例。
2. 自动切换时不抢占其他实例已绑定账号。
3. 如需共享账号，后续可加显式开关，但不是默认行为。

## 9. 计划复用当前仓库的内容

新项目会尽量直接复用当前仓库中已经验证过的逻辑：

1. `CodexAccount` JSON 结构
2. `auth.json` 写入规则
3. `CODEX_HOME` 目录切换逻辑
4. JWT 解析逻辑
5. token refresh 逻辑
6. OAuth PKCE 参数和流程
7. 配额查询接口和解析逻辑
8. 导入/导出和去重思路

不直接复用的部分：

1. Tauri 页面层
2. GUI 状态管理
3. 与桌面窗口、托盘、前端事件相关的逻辑

## 10. 第一阶段命令设计

建议第一版提供这些命令：

```bash
codexmux accounts import-json --file <abs-path>
codexmux accounts import-paste
codexmux accounts list
codexmux accounts export --file <abs-path>

codexmux instances create <name>
codexmux instances list
codexmux instances bind <instance> <account>
codexmux instances switch <instance> <account>
codexmux instances run <instance>

codexmux quota refresh --all
codexmux quota show

codexmux policy set <instance> --mode manual|auto --threshold 5

codexmux oauth start
codexmux oauth finish
```

## 11. 自动切换策略

自动切换不应承诺“无中断热切换当前运行中的 Codex 进程”。更稳妥的定义应为：

1. 检查当前实例绑定账号额度
2. 如果低于阈值，选择更优账号
3. 重写该实例目录下的 `auth.json`
4. 若实例由本工具启动并托管，则重启该 `codex` 进程

候选账号筛选规则建议：

1. 未被其他实例占用
2. 当前额度高于阈值
3. 优先选择剩余额度更高者
4. 若都不足，则提示无可切换目标

## 12. SSH 场景支持

这是本项目的重点场景：

1. Linux 服务器上部署 `codexmux`
2. Win11 或其他电脑通过 SSH 登录
3. 打开多个终端
4. 每个终端运行不同实例
5. 每个实例使用不同账号

这意味着：

- 实例状态必须落盘
- 不能把“终端窗口”当作唯一状态来源
- 所有实例和账号绑定关系都必须是文件级持久化

## 13. 第一阶段交付标准

满足以下条件即可认为第一阶段完成：

1. 能从现有账号 JSON 成功导入账号
2. 能列出账号和实例
3. 能创建实例并绑定账号
4. 能通过实例启动 `codex`
5. 能在两个终端中使用两个不同账号
6. 能手动切换实例账号
7. 能刷新额度并按阈值做出切换决策

## 14. 当前建议

建议立即执行的顺序：

1. 先做独立项目骨架
2. 先接通账号导入/导出
3. 再做实例目录与 `CODEX_HOME`
4. 再做 `run` 命令
5. 最后接入 OAuth 和自动切换

这样最稳，且能最快跑通最核心的“Linux + SSH + 多终端 + 多账号”链路。
