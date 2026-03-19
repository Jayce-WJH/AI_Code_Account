#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import * as readlineSync from 'node:readline';
import readlinePromises from 'node:readline/promises';

import {
  exportAccounts,
  getAccountDisplayName,
  importFromFile,
  importFromJsonContent,
  importFromJsonContentDetailed,
  listAccounts,
  resolveAccount,
} from './accounts.js';
import { getCodexMuxHome } from './constants.js';
import {
  bindInstance,
  createInstance,
  listInstances,
  resolveInstance,
  runManagedInstance,
  runInstance,
  setInstancePolicy,
  switchInstance,
} from './instances.js';
import {
  cancelOAuthLogin,
  finishOAuthLogin,
  getPendingOAuthStatus,
  startCallbackListener,
  startOAuthLogin,
  submitCallbackUrl,
  waitForOAuthCode,
} from './oauth.js';
import { buildQuotaRows, describeQuota, refreshAccountQuota, refreshAllQuotas } from './quota.js';
import {
  getRecommendedInstallCommand,
  installCodexCli,
  renderDoctorReport,
} from './codex-cli.js';
import {
  getSelfInstallCommand,
  installSelfExecutable,
  maybeAutoInstallSelf,
} from './self-install.js';

function printHelp() {
  console.log(`CodexMux CLI

Usage:
  codexmux
  codexmux menu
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
  codexmux quota show [--instance <instance>]
  codexmux quota watch [--interval-seconds 600]

  codexmux policy set <instance> --mode manual|auto --threshold 5

  codexmux oauth start
  codexmux oauth finish [login-id] [--callback-url <url>]
  codexmux oauth login [--listen]
  codexmux oauth status
  codexmux oauth cancel [login-id]

  codexmux doctor
  codexmux install [--force]
  codexmux codex install [--force] [--npm-prefix <path>]

Environment:
  CODEXMUX_HOME   Override runtime directory (default: ${getCodexMuxHome()})
  CODEXMUX_OAUTH_PORT  Override local OAuth callback port (default: 1455)
`);
}

function getFlagValue(args, flagName) {
  const index = args.indexOf(flagName);
  if (index < 0) {
    return null;
  }
  if (index === args.length - 1) {
    throw new Error(`缺少参数: ${flagName}`);
  }
  return args[index + 1];
}

function stripFlags(args, flagsWithValues = []) {
  const result = [];
  for (let i = 0; i < args.length; i += 1) {
    if (flagsWithValues.includes(args[i])) {
      i += 1;
      continue;
    }
    result.push(args[i]);
  }
  return result;
}

async function readStdinAll() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  }
  return chunks.join('');
}

async function promptLine(question) {
  const rl = readlinePromises.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function promptMultilineJson() {
  if (!process.stdin.isTTY) {
    return readStdinAll();
  }

  console.log('请直接粘贴账号数组 JSON。粘贴完整后会自动识别结束。');

  const rl = readlineSync.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  return await new Promise((resolve, reject) => {
    const lines = [];
    let settled = false;

    const finish = (handler) => {
      if (settled) {
        return;
      }
      settled = true;
      rl.close();
      handler();
    };

    rl.on('line', (line) => {
      lines.push(line);
      const candidate = lines.join('\n').trim();
      if (!candidate) {
        return;
      }

      try {
        JSON.parse(candidate);
        finish(() => resolve(candidate));
      } catch {
        // keep collecting until pasted JSON becomes complete
      }
    });

    rl.once('close', () => {
      if (settled) {
        return;
      }
      const candidate = lines.join('\n').trim();
      if (!candidate) {
        reject(new Error('未输入 JSON 内容'));
        return;
      }
      try {
        JSON.parse(candidate);
        resolve(candidate);
      } catch {
        reject(new Error('无法解析 JSON 内容'));
      }
    });

    rl.once('error', reject);
  });
}

function isSshSession() {
  return Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY);
}

async function pauseEnter() {
  if (!process.stdin.isTTY) {
    return;
  }
  await promptLine('按回车继续...');
}

function exitProgram(message = '已退出 CodexMux', code = 0) {
  try {
    if (process.stdin.isTTY && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
  } catch {
    // ignore terminal reset failures
  }

  if (process.stdout.isTTY) {
    process.stdout.write('\n');
  }
  if (message) {
    console.log(message);
  }
  process.exit(code);
}

async function pauseActionPrompt() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return;
  }

  const input = process.stdin;
  const output = process.stdout;
  const previousRawMode = input.isRaw;

  readlineSync.emitKeypressEvents(input);
  input.resume();
  if (!previousRawMode) {
    input.setRawMode(true);
  }

  output.write('Enter/Esc 返回上一层，q 退出程序...');

  try {
    await new Promise((resolve) => {
      const cleanup = () => {
        input.off('keypress', onKeypress);
      };

      const onKeypress = (_, key) => {
        if (key?.name === 'return' || key?.name === 'escape') {
          cleanup();
          resolve();
          return;
        }
        if (key?.name === 'q' || (key?.ctrl && key?.name === 'c')) {
          cleanup();
          exitProgram(key?.ctrl && key?.name === 'c' ? '已强制结束 CodexMux' : '已退出 CodexMux');
        }
      };

      input.on('keypress', onKeypress);
    });
  } finally {
    if (!previousRawMode) {
      input.setRawMode(false);
    }
    output.write('\n');
  }
}

async function selectFromList(title, items, renderItem, options = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('当前终端不支持交互式选择');
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('没有可选项');
  }

  const input = process.stdin;
  const output = process.stdout;
  const previousRawMode = input.isRaw;
  const wasPaused = typeof input.isPaused === 'function' ? input.isPaused() : false;
  let selectedIndex = 0;
  const escapeLabel = options.escapeLabel ?? 'Esc 取消';
  const qLabel = options.qLabel ?? 'q 取消';

  readlineSync.emitKeypressEvents(input);
  input.resume();
  if (!previousRawMode) {
    input.setRawMode(true);
  }

  const clearScreen = () => {
    if (!output.isTTY) {
      return;
    }
    output.write('\x1b[2J\x1b[H');
  };

  const render = () => {
    const titleLines = String(title).split('\n');
    const lines = [
      ...titleLines,
      `↑/↓ 选择，Enter 确认，${escapeLabel}，${qLabel}`,
      ...items.flatMap((item, index) => {
        const prefix = index === selectedIndex ? '>' : ' ';
        const rendered = String(renderItem(item, index));
        const renderedLinesForItem = rendered.split('\n');
        return renderedLinesForItem.map((line, lineIndex) =>
          lineIndex === 0 ? `${prefix} ${line}` : `  ${line}`,
        );
      }),
    ];

    clearScreen();
    output.write(lines.join('\n'));
    output.write('\n');
  };

  render();

  try {
    const selected = await new Promise((resolve, reject) => {
      const cleanup = () => {
        input.off('keypress', onKeypress);
      };

      const cancel = (reason) => {
        cleanup();
        if (options.returnOnCancel) {
          resolve({ __cancel: reason });
          return;
        }
        reject(new Error(reason === 'escape' ? '已返回' : reason === 'q' ? '已退出' : '已取消选择'));
      };

      const onKeypress = (_, key) => {
        if (key?.name === 'up') {
          selectedIndex = Math.max(0, selectedIndex - 1);
          render();
          return;
        }
        if (key?.name === 'down') {
          selectedIndex = Math.min(items.length - 1, selectedIndex + 1);
          render();
          return;
        }
        if (key?.name === 'return') {
          cleanup();
          resolve(items[selectedIndex]);
          return;
        }
        if (key?.name === 'q') {
          cancel('q');
          return;
        }
        if (key?.name === 'escape') {
          cancel('escape');
          return;
        }
        if (key?.ctrl && key?.name === 'c') {
          exitProgram('已强制结束 CodexMux', 130);
        }
      };

      input.on('keypress', onKeypress);
    });

    clearScreen();
    if (selected?.__cancel) {
      return selected;
    }
    if (!options.suppressConfirm) {
      output.write(`${String(title).split('\n')[0]}: ${renderItem(selected, items.indexOf(selected))}\n`);
    }
    return selected;
  } finally {
    if (!previousRawMode) {
      input.setRawMode(false);
    }
    if (wasPaused) {
      input.pause();
    }
  }
}

function formatTime(ms) {
  if (!ms || !Number.isFinite(ms)) {
    return '--';
  }
  return new Date(ms).toISOString();
}

function renderProgressBar(percentage, width = 20) {
  const value = Math.max(0, Math.min(100, Math.round(Number(percentage) || 0)));
  const filled = Math.round((value / 100) * width);
  return `[${'█'.repeat(filled)}${'░'.repeat(width - filled)}] ${String(value).padStart(3)}%`;
}

function renderQuotaLines(account, indent = '  ') {
  const rows = buildQuotaRows(account);
  if (rows.length === 0) {
    return [`${indent}quota: --`];
  }

  return rows.map((row) => {
    const label = row.label === 'Code Review' ? 'Review' : row.label;
    return `${indent}${label.padEnd(7)} ${renderProgressBar(row.percentage)}  ${row.resetText}`;
  });
}

async function runQuotaWatchScreen(intervalSeconds) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    for (;;) {
      try {
        await refreshAllQuotas();
      } catch {
        // ignore refresh failures for watch mode
      }
      const [accounts, instances] = await Promise.all([listAccounts(), listInstances()]);
      const bound = accountBoundMap(instances);
      console.log(`CodexMux quota watch  |  ${new Date().toLocaleString()}  |  next refresh ${intervalSeconds}s`);
      console.log('');
      for (const account of accounts) {
        console.log(`${account.email}  [${bound.get(account.id) ?? '--'}]`);
        for (const line of renderQuotaLines(account)) {
          console.log(line);
        }
        if (account.quota_error?.message) {
          console.log(`  error        ${account.quota_error.message}`);
        }
        console.log('');
      }
      await new Promise((resolve) => setTimeout(resolve, intervalSeconds * 1000));
    }
  }

  const input = process.stdin;
  const output = process.stdout;
  const previousRawMode = input.isRaw;
  let exitMode = null;

  readlineSync.emitKeypressEvents(input);
  input.resume();
  if (!previousRawMode) {
    input.setRawMode(true);
  }

  try {
    await new Promise((resolve) => {
      const cleanup = () => {
        input.off('keypress', onKeypress);
      };

      const onKeypress = (_, key) => {
        if (key?.name === 'escape') {
          exitMode = 'back';
          cleanup();
          resolve();
          return;
        }
        if (key?.name === 'q' || (key?.ctrl && key?.name === 'c')) {
          exitMode = 'quit';
          cleanup();
          resolve();
        }
      };

      const sleep = (ms) =>
        new Promise((sleepResolve) => {
          setTimeout(sleepResolve, ms);
        });

      const loop = async () => {
        input.on('keypress', onKeypress);
        while (!exitMode) {
          try {
            await refreshAllQuotas();
          } catch {
            // ignore refresh failures for watch mode
          }
          const [accounts, instances] = await Promise.all([listAccounts(), listInstances()]);
          const bound = accountBoundMap(instances);
          output.write('\x1b[2J\x1b[H');
          console.log(
            `CodexMux quota watch  |  ${new Date().toLocaleString()}  |  next refresh ${intervalSeconds}s`,
          );
          console.log('Esc 返回上一层，q 退出程序');
          console.log('');
          for (const account of accounts) {
            console.log(`${account.email}  [${bound.get(account.id) ?? '--'}]`);
            for (const line of renderQuotaLines(account)) {
              console.log(line);
            }
            if (account.quota_error?.message) {
              console.log(`  error        ${account.quota_error.message}`);
            }
            console.log('');
          }

          const deadline = Date.now() + intervalSeconds * 1000;
          while (!exitMode && Date.now() < deadline) {
            await sleep(200);
          }
        }
        resolve();
      };

      loop().catch(() => {
        cleanup();
        resolve();
      });
    });
  } finally {
    if (!previousRawMode) {
      input.setRawMode(false);
    }
    output.write('\x1b[2J\x1b[H');
  }

  if (exitMode === 'quit') {
    exitProgram('已退出 CodexMux');
  }
}

function accountBoundMap(instances) {
  const map = new Map();
  for (const instance of instances) {
    if (instance.bind_account_id) {
      map.set(instance.bind_account_id, instance.name);
    }
  }
  return map;
}

async function handleAccounts(args) {
  const action = args[0];

  if (action === 'import-json') {
    const filePath = getFlagValue(args, '--file');
    if (!filePath) {
      throw new Error('请通过 --file 指定 JSON 文件');
    }

    const imported = await importFromFile(path.resolve(filePath));
    console.log(`已导入 ${imported.length} 个账号`);
    for (const account of imported) {
      console.log(`- ${account.email}  (${account.id})`);
    }
    return;
  }

  if (action === 'import-paste') {
    const json = await promptMultilineJson();
    const result = await importFromJsonContentDetailed(json);
    console.log(`已导入 ${result.imported.length} 个去重后的账号`);
    if (result.skipped > 0) {
      console.log(`已跳过 ${result.skipped} 个疑似脱敏或无效的账号`);
    }
    for (const account of result.imported) {
      console.log(`- ${account.email}  (${account.id})`);
    }
    return;
  }

  if (action === 'list') {
    const [accounts, instances] = await Promise.all([listAccounts(), listInstances()]);
    const bound = accountBoundMap(instances);
    if (accounts.length === 0) {
      console.log('暂无账号');
      return;
    }

    for (const account of accounts) {
      const mode = (account.auth_mode || 'oauth').toLowerCase();
      const boundName = bound.get(account.id) ?? '--';
      console.log(
        `${account.id}\n` +
          `  email: ${account.email}\n` +
          `  mode: ${mode}\n` +
          `  plan: ${account.plan_type ?? '--'}\n` +
          `  bound: ${boundName}\n` +
          `${renderQuotaLines(account).join('\n')}\n` +
          `  last_used: ${formatTime(account.last_used)}`,
      );
    }
    return;
  }

  if (action === 'export') {
    const filePath = getFlagValue(args, '--file');
    if (!filePath) {
      throw new Error('请通过 --file 指定导出路径');
    }

    const refs = stripFlags(args.slice(1), ['--file']);
    const accounts = await exportAccounts(refs);
    const outputPath = path.resolve(filePath);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(`${outputPath}`, `${JSON.stringify(accounts, null, 2)}\n`, 'utf8');
    console.log(`已导出 ${accounts.length} 个账号到 ${outputPath}`);
    return;
  }

  throw new Error(`未知 accounts 子命令: ${action || '<empty>'}`);
}

async function handleInstances(args, passthroughArgs) {
  const action = args[0];

  if (action === 'create') {
    const name = args[1] ?? '';
    const created = await createInstance(name);
    console.log(`实例已创建: ${created.instance.name}`);
    console.log(`- id: ${created.instance.id}`);
    console.log(`- slug: ${created.instance.slug}`);
    console.log(`- codex_home: ${created.instance.codex_home}`);
    return;
  }

  if (action === 'list') {
    const instances = await listInstances();
    if (instances.length === 0) {
      console.log('暂无实例');
      return;
    }

    for (const instance of instances) {
      console.log(
        `${instance.name}\n` +
          `  id: ${instance.id}\n` +
          `  slug: ${instance.slug}\n` +
          `  codex_home: ${instance.codex_home}\n` +
          `  account: ${instance.bind_account_id ?? '--'}\n` +
          `  policy: ${instance.switch_mode} / threshold ${instance.threshold_percent}%\n` +
          `  pid: ${instance.last_pid ?? '--'}\n` +
          `  last_started: ${formatTime(instance.last_started_at)}`,
      );
    }
    return;
  }

  if (action === 'bind') {
    const instanceRef = args[1];
    const accountRef = args[2];
    if (!instanceRef || !accountRef) {
      throw new Error('用法: codexmux instances bind <instance> <account>');
    }

    const result = await bindInstance(instanceRef, accountRef, { inject: false });
    console.log(`实例已绑定账号: ${result.instance.name} -> ${result.account.email}`);
    return;
  }

  if (action === 'switch') {
    const instanceRef = args[1];
    const accountRef = args[2];
    if (!instanceRef || !accountRef) {
      throw new Error('用法: codexmux instances switch <instance> <account>');
    }

    const result = await switchInstance(instanceRef, accountRef);
    console.log(`实例已切换账号: ${result.instance.name} -> ${result.account.email}`);
    if (result.injectedPath) {
      console.log(`- auth: ${result.injectedPath}`);
    }
    return;
  }

  if (action === 'run') {
    const instanceRef = args[1];
    if (!instanceRef) {
      throw new Error('用法: codexmux instances run <instance> [--managed] [--refresh-seconds N] [-- <codex-args...>]');
    }

    const managed = args.includes('--managed');
    const refreshSeconds = getFlagValue(args, '--refresh-seconds');
    const resolved = await resolveInstance(instanceRef);
    console.log(`启动实例: ${resolved.name}`);
    console.log(`- CODEX_HOME: ${resolved.codex_home}`);
    if (managed) {
      console.log(`- mode: managed`);
      if (refreshSeconds) {
        console.log(`- refresh_seconds: ${refreshSeconds}`);
      }
    }
    if (passthroughArgs.length > 0) {
      console.log(`- codex args: ${passthroughArgs.join(' ')}`);
    }

    const result = managed
      ? await runManagedInstance(instanceRef, passthroughArgs, { refreshSeconds })
      : await runInstance(instanceRef, passthroughArgs);
    if (result.autoSwitchedFrom) {
      console.log(
        `实例已自动切换账号: ${getAccountDisplayName(result.autoSwitchedFrom)} -> ${getAccountDisplayName(result.account)}`,
      );
    }
    if (result.signal) {
      process.exitCode = 1;
      return;
    }
    process.exitCode = result.code ?? 0;
    return;
  }

  throw new Error(`未知 instances 子命令: ${action || '<empty>'}`);
}

async function handleQuota(args) {
  const action = args[0];

  if (action === 'refresh') {
    if (args[1] === '--all') {
      const results = await refreshAllQuotas();
      const success = results.filter(([, result]) => result.ok).length;
      console.log(`quota 刷新完成: ${success}/${results.length} 成功`);
      for (const [accountId, result] of results) {
        if (!result.ok) {
          console.log(`- ${accountId}: ${result.error}`);
        }
      }
      return;
    }

    const accountRef = args[1];
    if (!accountRef) {
      throw new Error('用法: codexmux quota refresh --all | <account>');
    }

    const account = await resolveAccount(accountRef);
    const quota = await refreshAccountQuota(account.id);
    console.log(
      `quota 已刷新: ${account.email} -> min ${Math.min(
        quota.hourly_percentage ?? 100,
        quota.weekly_percentage ?? 100,
      )}%`,
    );
    return;
  }

  if (action === 'show') {
    const instanceRef = getFlagValue(args, '--instance');
    const [accounts, instances] = await Promise.all([listAccounts(), listInstances()]);
    const bound = accountBoundMap(instances);

    const printAccountQuota = (account, instanceName = null) => {
      const rows = buildQuotaRows(account);
      console.log(`${account.email}`);
      console.log(`  id: ${account.id}`);
      console.log(`  summary: ${describeQuota(account)}`);
      console.log(`  bound: ${instanceName ?? bound.get(account.id) ?? '--'}`);
      for (const line of renderQuotaLines(account)) {
        console.log(line);
      }
      console.log(`  error: ${account.quota_error?.message ?? '--'}`);
    };

    if (instanceRef) {
      const instance = await resolveInstance(instanceRef);
      if (!instance.bind_account_id) {
        throw new Error(`实例未绑定账号: ${instance.name}`);
      }
      const account = await resolveAccount(instance.bind_account_id);
      printAccountQuota(account, instance.name);
      return;
    }

    if (accounts.length === 0) {
      console.log('暂无账号');
      return;
    }

    for (const account of accounts) {
      printAccountQuota(account);
    }
    return;
  }

  if (action === 'watch') {
    const intervalSeconds = Number(getFlagValue(args, '--interval-seconds') ?? 600);
    if (!Number.isFinite(intervalSeconds) || intervalSeconds < 10) {
      throw new Error('interval-seconds 必须是不小于 10 的数字');
    }
    await runQuotaWatchScreen(intervalSeconds);
    return;
  }

  throw new Error(`未知 quota 子命令: ${action || '<empty>'}`);
}

async function handlePolicy(args) {
  const action = args[0];
  if (action !== 'set') {
    throw new Error(`未知 policy 子命令: ${action || '<empty>'}`);
  }

  const instanceRef = args[1];
  if (!instanceRef) {
    throw new Error('用法: codexmux policy set <instance> --mode manual|auto --threshold 5');
  }

  const mode = getFlagValue(args, '--mode');
  const threshold = getFlagValue(args, '--threshold');
  const updated = await setInstancePolicy(instanceRef, {
    mode,
    threshold,
  });
  console.log(
    `策略已更新: ${updated.name} -> ${updated.switch_mode} / threshold ${updated.threshold_percent}%`,
  );
}

async function handleOAuth(args) {
  const action = args[0];

  if (action === 'start') {
    const result = await startOAuthLogin();
    console.log(`OAuth 已启动`);
    console.log(`- login_id: ${result.loginId}`);
    console.log(`- auth_url: ${result.authUrl}`);
    console.log(`- callback: ${result.callbackUrl}`);
    console.log(`- expires_at: ${new Date(result.expiresAt * 1000).toISOString()}`);
    console.log(`浏览器打开 auth_url 完成授权。`);
    console.log(`如果你在 SSH 远程终端里使用，请把浏览器最终跳转到的完整 localhost 回调地址复制回来，然后执行:`);
    console.log(`codexmux oauth finish ${result.loginId} --callback-url '<完整回调URL>'`);
    return;
  }

  if (action === 'finish') {
    const callbackUrl = getFlagValue(args, '--callback-url');
    const filtered = stripFlags(args.slice(1), ['--callback-url']);
    const loginId = filtered[0] ?? null;

    if (callbackUrl) {
      const status = await getPendingOAuthStatus();
      const targetLoginId = loginId || status?.loginId;
      if (!targetLoginId) {
        throw new Error('当前没有待完成的 OAuth 登录');
      }
      await submitCallbackUrl(targetLoginId, callbackUrl);
    }

    const account = await finishOAuthLogin(loginId);
    console.log(`OAuth 登录完成: ${account.email} (${account.id})`);
    return;
  }

  if (action === 'login') {
    const listen = args.includes('--listen');
    const autoListen = !isSshSession() || listen;
    const started = await startOAuthLogin({ spawnListener: autoListen });
    console.log(`OAuth 已启动`);
    console.log(`- login_id: ${started.loginId}`);
    console.log(`- auth_url: ${started.authUrl}`);
    if (autoListen && !isSshSession()) {
      console.log(`请在浏览器中完成授权，当前命令会等待本地回调...`);
      await waitForOAuthCode(started.loginId);
      const account = await finishOAuthLogin(started.loginId);
      console.log(`OAuth 登录完成: ${account.email} (${account.id})`);
      return;
    }

    console.log(`请在浏览器中完成授权。`);
    console.log(`如果浏览器无法自动回调到当前终端，再把最终跳转到的完整 localhost 回调地址粘贴回这里。`);
    console.log(`示例: http://localhost:1455/auth/callback?code=...&state=...`);
    const callbackUrl = (await promptLine('callback url> ')).trim();
    if (!callbackUrl) {
      throw new Error('未输入回调 URL，登录已取消');
    }
    await submitCallbackUrl(started.loginId, callbackUrl);
    const account = await finishOAuthLogin(started.loginId);
    console.log(`OAuth 登录完成: ${account.email} (${account.id})`);
    return;
  }

  if (action === 'status') {
    const status = await getPendingOAuthStatus();
    if (!status) {
      console.log('当前没有待完成的 OAuth 登录');
      return;
    }
    console.log(`当前 OAuth 状态`);
    console.log(`- login_id: ${status.loginId}`);
    console.log(`- has_code: ${status.hasCode ? 'yes' : 'no'}`);
    console.log(`- callback: ${status.callbackUrl}`);
    console.log(`- expires_at: ${new Date(status.expiresAt * 1000).toISOString()}`);
    console.log(`- auth_url: ${status.authUrl}`);
    return;
  }

  if (action === 'cancel') {
    const loginId = args[1] ?? null;
    await cancelOAuthLogin(loginId);
    console.log('OAuth 登录已取消');
    return;
  }

  throw new Error(`未知 oauth 子命令: ${action || '<empty>'}`);
}

async function handleOAuthListen(args) {
  const loginId = args[0];
  if (!loginId) {
    throw new Error('缺少 loginId');
  }
  await startCallbackListener(loginId);
}

async function handleDoctor() {
  console.log(renderDoctorReport());
}

async function handleInstall(args) {
  const force = args.includes('--force');
  const result = installSelfExecutable({ force });
  console.log(result.message);
  console.log(`后续可直接执行: codexmux`);
}

async function handleCodex(args) {
  const action = args[0];

  if (action === 'install') {
    const force = args.includes('--force');
    const npmPrefix = getFlagValue(args, '--npm-prefix');
    const result = installCodexCli({ force, npmPrefix });
    console.log(result.message);
    console.log(renderDoctorReport());
    return;
  }

  throw new Error(`未知 codex 子命令: ${action || '<empty>'}`);
}

async function runMenuAction(label, action) {
  console.log(`\n[${label}]`);
  let skipPause = false;
  try {
    const result = await action();
    skipPause = result?.skipPause === true;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
  console.log('');
  if (!skipPause) {
    await pauseActionPrompt();
  }
}

async function chooseMenuItem(title, description, items, options = {}) {
  console.clear();
  const menuItems = items.map((item) => ({
    key: item.key,
    label: item.label,
  }));
  const selected = await selectFromList(
    description ? `${title}\n${description}` : title,
    menuItems,
    (item) => item.label,
    {
      escapeLabel: options.escapeQuits ? 'Esc 退出' : 'Esc 返回',
      qLabel: 'q 退出',
      returnOnCancel: true,
      suppressConfirm: true,
    },
  );

  if (selected?.__cancel === 'q' || selected?.__cancel === 'interrupt') {
    return { type: 'quit' };
  }
  if (selected?.__cancel === 'escape') {
    return { type: options.escapeQuits ? 'quit' : 'back' };
  }
  return { type: 'select', key: selected.key };
}

async function getMenuStats() {
  const [accounts, instances] = await Promise.all([listAccounts(), listInstances()]);
  const autoCount = instances.filter((item) => item.switch_mode === 'auto').length;
  return {
    accountCount: accounts.length,
    instanceCount: instances.length,
    autoCount,
  };
}

async function chooseAccount(options = {}) {
  const prompt = options.prompt ?? '账号邮箱或ID> ';
  const allowAdd = options.allowAdd === true;
  let accounts = await listAccounts();

  if (accounts.length === 0) {
    if (!allowAdd) {
      throw new Error('暂无账号，请先在“账号池 -> OAuth 登录新增账号”里添加账号');
    }
    console.log('当前还没有账号。你可以先 OAuth 新增账号，或粘贴数组 JSON 导入账号。');
    const firstAction = await selectFromList(
      '添加账号',
      [
        { kind: 'oauth', label: 'OAuth 登录新增账号' },
        { kind: 'paste', label: '粘贴数组 JSON 导入账号' },
      ],
      (item) => item.label,
    );
    if (firstAction.kind === 'oauth') {
      await handleOAuth(['login']);
    } else {
      await handleAccounts(['import-paste']);
    }
    accounts = await listAccounts();
    if (accounts.length === 0) {
      throw new Error('新增账号后仍未检测到可用账号');
    }
  }

  if (process.stdin.isTTY && process.stdout.isTTY) {
    const items = allowAdd
      ? [{ kind: 'add-oauth' }, { kind: 'add-paste' }, ...accounts]
      : accounts;
    const selected = await selectFromList('选择账号', items, (item) => {
      if (item.kind === 'add-oauth') {
        return '+ OAuth 登录新增账号';
      }
      if (item.kind === 'add-paste') {
        return '+ 粘贴数组 JSON 导入账号';
      }
      const quota = describeQuota(item);
      return `${item.email}  [${item.id}]  ${quota}`;
    });

    if (selected.kind === 'add-oauth') {
      await handleOAuth(['login']);
      return chooseAccount(options);
    }
    if (selected.kind === 'add-paste') {
      await handleAccounts(['import-paste']);
      return chooseAccount(options);
    }

    return selected;
  }

  console.log('可用账号:');
  if (allowAdd) {
    console.log('0. OAuth 登录新增账号');
    console.log('00. 粘贴数组 JSON 导入账号');
  }
  accounts.forEach((account, index) => {
    console.log(`${index + 1}. ${account.email} (${account.id})`);
  });

  const raw = (await promptLine(prompt)).trim();
  if (!raw) {
    throw new Error('未输入账号');
  }

  if (allowAdd && raw === '0') {
    await handleOAuth(['login']);
    return chooseAccount(options);
  }
  if (allowAdd && raw === '00') {
    await handleAccounts(['import-paste']);
    return chooseAccount(options);
  }

  const index = Number(raw);
  if (Number.isInteger(index) && index >= 1 && index <= accounts.length) {
    return accounts[index - 1];
  }

  return await resolveAccount(raw);
}

async function chooseInstance(prompt = '实例名或ID> ') {
  const instances = await listInstances();
  if (instances.length === 0) {
    throw new Error('暂无实例，请先创建实例');
  }

  if (process.stdin.isTTY && process.stdout.isTTY) {
    return await selectFromList('选择实例', instances, (instance) => {
      const account = instance.bind_account_id ?? '--';
      return `${instance.name}  [${instance.id}]  account=${account}  mode=${instance.switch_mode}`;
    });
  }

  console.log('可用实例:');
  instances.forEach((instance, index) => {
    console.log(`${index + 1}. ${instance.name} (${instance.id})`);
  });

  const raw = (await promptLine(prompt)).trim();
  if (!raw) {
    throw new Error('未输入实例');
  }

  const index = Number(raw);
  if (Number.isInteger(index) && index >= 1 && index <= instances.length) {
    return instances[index - 1];
  }

  return await resolveInstance(raw);
}

async function handleMenu() {
  if (!process.stdin.isTTY) {
    printHelp();
    return;
  }

  for (;;) {
    const stats = await getMenuStats();
    const choice = await chooseMenuItem(
      'CodexMux CLI',
      `◉ 账号: ${stats.accountCount}  |  ◎ 实例: ${stats.instanceCount}  |  ↺ 自动切换: ${stats.autoCount}`,
      [
        { key: 'accounts', label: '👤 账号池' },
        { key: 'instances', label: '🧩 实例' },
        { key: 'quota', label: '📊 额度' },
        { key: 'env', label: 'ℹ 环境' },
      ],
      { escapeQuits: false },
    );

    if (choice.type === 'quit') {
      return 'quit';
    }
    if (choice.type === 'back') {
      continue;
    }

    if (choice.key === 'accounts') {
      for (;;) {
        const subChoice = await chooseMenuItem(
          '账号池',
          'Esc 返回上一层，q 退出程序',
          [
            { key: 'oauth-add', label: '➕ OAuth 登录新增账号' },
            { key: 'paste-import', label: '📋 粘贴数组 JSON 导入账号' },
            { key: 'list', label: '🗂 查看账号列表' },
            { key: 'refresh-all', label: '🔄 刷新全部账号额度' },
            { key: 'show-all', label: '📊 查看全部账号额度' },
          ],
        );

        if (subChoice.type === 'quit') {
          return;
        }
        if (subChoice.type === 'back') {
          break;
        }

        if (subChoice.key === 'oauth-add') {
          await runMenuAction('OAuth 登录新增账号', async () => {
            await handleOAuth(['login']);
          });
          continue;
        }

        if (subChoice.key === 'paste-import') {
          await runMenuAction('粘贴数组 JSON 导入账号', async () => {
            await handleAccounts(['import-paste']);
          });
          continue;
        }

        if (subChoice.key === 'list') {
          await runMenuAction('查看账号列表', async () => {
            await handleAccounts(['list']);
          });
          continue;
        }

        if (subChoice.key === 'refresh-all') {
          await runMenuAction('刷新全部账号额度', async () => {
            await handleQuota(['refresh', '--all']);
          });
          continue;
        }

        if (subChoice.key === 'show-all') {
          await runMenuAction('查看全部账号额度', async () => {
            await handleQuota(['show']);
          });
          continue;
        }
      }
      continue;
    }

    if (choice.key === 'instances') {
      for (;;) {
        const subChoice = await chooseMenuItem(
          '实例',
          'Esc 返回上一层，q 退出程序',
          [
            { key: 'create', label: '➕ 创建实例' },
            { key: 'create-bind', label: '🔗 创建实例并绑定账号' },
            { key: 'list', label: '🗂 查看实例列表' },
            { key: 'switch', label: '⇄ 切换实例账号' },
            { key: 'show-quota', label: '📊 查看某个实例用量' },
            { key: 'run', label: '▶ 启动实例' },
            { key: 'policy', label: '⚙ 设置自动切换策略' },
          ],
        );

        if (subChoice.type === 'quit') {
          return;
        }
        if (subChoice.type === 'back') {
          break;
        }

        if (subChoice.key === 'create') {
          await runMenuAction('创建实例', async () => {
            await handleInstances(['create'], []);
          });
          continue;
        }

        if (subChoice.key === 'create-bind') {
          await runMenuAction('创建实例并绑定账号', async () => {
            const created = await createInstance('');
            const account = await chooseAccount({ allowAdd: true });
            await handleInstances(['switch', created.instance.id, account.id], []);
          });
          continue;
        }

        if (subChoice.key === 'list') {
          await runMenuAction('查看实例列表', async () => {
            await handleInstances(['list'], []);
          });
          continue;
        }

        if (subChoice.key === 'switch') {
          await runMenuAction('切换实例账号', async () => {
            const instance = await chooseInstance();
            const account = await chooseAccount({ allowAdd: true });
            await handleInstances(['switch', instance.id, account.id], []);
          });
          continue;
        }

        if (subChoice.key === 'show-quota') {
          await runMenuAction('查看某个实例用量', async () => {
            const instance = await chooseInstance();
            await handleQuota(['show', '--instance', instance.id]);
          });
          continue;
        }

        if (subChoice.key === 'run') {
          await runMenuAction('启动实例', async () => {
            const instance = await chooseInstance();
            const managedAnswer = (await promptLine('托管模式? [Y/n]> ')).trim().toLowerCase();
            const managed = managedAnswer === '' || managedAnswer === 'y' || managedAnswer === 'yes';
            const args = ['run', instance.id];
            if (managed) {
              const refreshSeconds = (await promptLine('刷新秒数 [60]> ')).trim() || '60';
              args.push('--managed', '--refresh-seconds', refreshSeconds);
            }
            await handleInstances(args, []);
          });
          continue;
        }

        if (subChoice.key === 'policy') {
          await runMenuAction('设置自动切换策略', async () => {
            const instance = await chooseInstance();
            const modeRaw = (await promptLine('模式 manual/auto [manual]> ')).trim().toLowerCase() || 'manual';
            const thresholdRaw = (await promptLine('阈值百分比 [5]> ')).trim() || '5';
            await handlePolicy(['set', instance.id, '--mode', modeRaw, '--threshold', thresholdRaw]);
          });
          continue;
        }
      }
      continue;
    }

    if (choice.key === 'quota') {
      for (;;) {
        const subChoice = await chooseMenuItem(
          '额度',
          'Esc 返回上一层，q 退出程序',
          [
            { key: 'refresh-show', label: '🔄 刷新并查看全部额度' },
            { key: 'instance-quota', label: '📊 查看某个实例用量' },
            { key: 'watch', label: '🖥 终端动态面板' },
          ],
        );

        if (subChoice.type === 'quit') {
          return;
        }
        if (subChoice.type === 'back') {
          break;
        }

        if (subChoice.key === 'refresh-show') {
          await runMenuAction('刷新并查看全部额度', async () => {
            await handleQuota(['refresh', '--all']);
            console.log('');
            await handleQuota(['show']);
          });
          continue;
        }

        if (subChoice.key === 'instance-quota') {
          await runMenuAction('查看某个实例用量', async () => {
            const instance = await chooseInstance();
            await handleQuota(['show', '--instance', instance.id]);
          });
          continue;
        }

        if (subChoice.key === 'watch') {
          await runMenuAction('终端动态面板', async () => {
            const interval = (await promptLine('刷新秒数 [600]> ')).trim() || '600';
            await handleQuota(['watch', '--interval-seconds', interval]);
            return { skipPause: true };
          });
          continue;
        }
      }
      continue;
    }

    if (choice.key === 'env') {
      for (;;) {
        const subChoice = await chooseMenuItem(
          '环境',
          'Esc 返回上一层，q 退出程序',
          [
            { key: 'doctor', label: 'ℹ 环境检测' },
            { key: 'install-self', label: '⬇ 安装 codexmux 到系统' },
            { key: 'install-codex', label: '⬇ 安装 Codex CLI 依赖' },
          ],
        );

        if (subChoice.type === 'quit') {
          return;
        }
        if (subChoice.type === 'back') {
          break;
        }

        if (subChoice.key === 'doctor') {
          await runMenuAction('环境检测', async () => {
            await handleDoctor();
          });
          continue;
        }

        if (subChoice.key === 'install-self') {
          await runMenuAction('安装 codexmux 到系统', async () => {
            await handleInstall([]);
          });
          continue;
        }

        if (subChoice.key === 'install-codex') {
          await runMenuAction('安装 Codex CLI 依赖', async () => {
            await handleCodex(['install']);
          });
          continue;
        }
      }
    }
  }
}

async function main() {
  const rawArgs = process.argv.slice(2);
  try {
    const autoInstallResult = maybeAutoInstallSelf(rawArgs);
    if (autoInstallResult?.changed) {
      console.log(`${autoInstallResult.message}`);
      console.log(`后续可直接执行: codexmux`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(`当前将继续使用临时路径运行。也可以稍后手动执行: ${getSelfInstallCommand()}`);
  }

  if (rawArgs.length === 0) {
    const menuResult = await handleMenu();
    if (menuResult === 'quit') {
      console.log('已退出 CodexMux');
    }
    return;
  }
  if (rawArgs[0] === 'help' || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    printHelp();
    return;
  }

  const passthroughIndex = rawArgs.indexOf('--');
  const args = passthroughIndex >= 0 ? rawArgs.slice(0, passthroughIndex) : rawArgs;
  const passthroughArgs = passthroughIndex >= 0 ? rawArgs.slice(passthroughIndex + 1) : [];

  const command = args[0];
  const rest = args.slice(1);

  if (command === 'accounts') {
    await handleAccounts(rest);
    return;
  }
  if (command === 'instances') {
    await handleInstances(rest, passthroughArgs);
    return;
  }
  if (command === 'quota') {
    await handleQuota(rest);
    return;
  }
  if (command === 'policy') {
    await handlePolicy(rest);
    return;
  }
  if (command === 'oauth') {
    await handleOAuth(rest);
    return;
  }
  if (command === 'oauth-listen') {
    await handleOAuthListen(rest);
    return;
  }
  if (command === 'doctor') {
    await handleDoctor();
    return;
  }
  if (command === 'install') {
    await handleInstall(rest);
    return;
  }
  if (command === 'menu') {
    await handleMenu();
    return;
  }
  if (command === 'codex') {
    await handleCodex(rest);
    return;
  }

  throw new Error(`未知命令: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  const installHint = getRecommendedInstallCommand();
  if (installHint) {
    console.error(`hint: ${installHint}`);
  }
  process.exitCode = 1;
});
