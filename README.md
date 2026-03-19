# CodexMux CLI

English | [简体中文](./README.zh-CN.md)

`codexmux-cli` is a terminal-first multi-account, multi-instance manager for OpenAI Codex.

Core capabilities:

- Import and export existing `CodexAccount[]` JSON
- Maintain the account pool and instance state under `~/.codexmux`
- Create an isolated `CODEX_HOME` for each instance
- Bind and switch accounts per instance
- Add accounts through built-in OAuth login
- Refresh and display quota usage
- Show 5h / Weekly / Code Review quota with reset time
- Auto-switch to a better account when quota drops below a threshold
- Launch managed instances with `codexmux instances run --managed`

## Workspace

Windows:

```text
C:\Users\wjh\Projects\cockpit-tools-main\codexmux-cli
```

WSL:

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
```

## Local Account Data

Default local sample file:

```text
/mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli/local-data/codex_accounts_2026-03-18.json
```

This directory is only for local development and should not be used to commit real tokens.

## Usage

The project itself only depends on Node.js built-ins during development.

```bash
cd /mnt/c/Users/wjh/Projects/cockpit-tools-main/codexmux-cli
node src/cli.js help
```

You can also run it directly as an executable script:

```bash
./src/cli.js help
```

On Linux, the packaged single-file binary will try to self-install into `/usr/local/bin/codexmux` on first launch. If the current user is not `root`, it will use `sudo`. After that, use:

```bash
codexmux
```

## Packaging

Linux:

```bash
npm run build:linux
```

Windows:

```bash
npm run build:windows
```

Current artifacts:

- `dist/codexmux-linux-x64-v0.1.0`
- `dist/codexmux-linux-x64-v0.1.0.tar.gz`
- `dist/codexmux-win-x64-v0.1.0.exe`
- `dist/codexmux-win-x64-v0.1.0.zip`

## Commands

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

## Runtime Layout

Default runtime directory:

```text
~/.codexmux
```

You can override it with an environment variable:

```bash
CODEXMUX_HOME=/path/to/runtime node src/cli.js accounts list
```

Layout example:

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

## Examples

```bash
node src/cli.js accounts import-json \
  --file ./local-data/codex_accounts_2026-03-18.json

node src/cli.js instances create demo-a
node src/cli.js instances switch demo-a 2814559905@qq.com
node src/cli.js policy set demo-a --mode auto --threshold 10
node src/cli.js instances run demo-a --managed --refresh-seconds 60

node src/cli.js oauth login
```

## Verification

```bash
npm test
```

For more detailed design notes, see [docs/codexmux-cli-plan.md](/mnt/c/users/wjh/projects/cockpit-tools-main/codexmux-cli/docs/codexmux-cli-plan.md).
