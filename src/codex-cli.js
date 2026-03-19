import os from 'node:os';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

import { getCodexExecutable } from './constants.js';

function runCapture(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: options.env ?? process.env,
  });

  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error ?? null,
  };
}

function commandExists(command) {
  const result = runCapture('bash', ['-lc', `command -v ${JSON.stringify(command)} >/dev/null 2>&1`]);
  return result.ok;
}

function detectPackageManager() {
  const candidates = [
    { id: 'apt-get', command: 'apt-get' },
    { id: 'dnf', command: 'dnf' },
    { id: 'yum', command: 'yum' },
    { id: 'pacman', command: 'pacman' },
    { id: 'zypper', command: 'zypper' },
    { id: 'apk', command: 'apk' },
  ];

  return candidates.find((item) => commandExists(item.command)) ?? null;
}

function getInstallSteps(packageManager) {
  if (!packageManager) {
    return [];
  }

  switch (packageManager.id) {
    case 'apt-get':
      return [
        ['apt-get', 'update'],
        ['apt-get', 'install', '-y', 'nodejs', 'npm'],
      ];
    case 'dnf':
      return [['dnf', 'install', '-y', 'nodejs', 'npm']];
    case 'yum':
      return [['yum', 'install', '-y', 'nodejs', 'npm']];
    case 'pacman':
      return [['pacman', '-Sy', '--noconfirm', 'nodejs', 'npm']];
    case 'zypper':
      return [['zypper', '--non-interactive', 'install', 'nodejs', 'npm']];
    case 'apk':
      return [['apk', 'add', 'nodejs', 'npm']];
    default:
      return [];
  }
}

function withSudo(args) {
  if (process.getuid?.() === 0) {
    return args;
  }
  if (commandExists('sudo')) {
    return ['sudo', ...args];
  }
  return args;
}

function runInstallCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    env: options.env ?? process.env,
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`命令执行失败: ${command} ${args.join(' ')}`);
  }
}

export function detectCodexCliEnvironment() {
  const codexBin = getCodexExecutable();
  const nodeExists = commandExists('node');
  const npmExists = commandExists('npm');
  const codexExists = commandExists(codexBin);
  const nodeVersion = nodeExists ? runCapture('node', ['-v']).stdout.trim() : null;
  const npmVersion = npmExists ? runCapture('npm', ['-v']).stdout.trim() : null;
  const codexVersion = codexExists ? runCapture(codexBin, ['--version']).stdout.trim() : null;
  const packageManager = process.platform === 'linux' ? detectPackageManager() : null;

  return {
    platform: process.platform,
    arch: process.arch,
    codexBin,
    nodeExists,
    npmExists,
    codexExists,
    nodeVersion,
    npmVersion,
    codexVersion,
    packageManager: packageManager?.id ?? null,
    canAttemptAutoInstall: process.platform === 'linux' && Boolean(packageManager),
    installHint:
      process.platform === 'linux'
        ? '可以执行 codexmux codex install 自动补齐 node/npm/codex'
        : '请先安装 Node.js、npm，然后执行 npm install -g @openai/codex',
  };
}

export function ensureCodexCliAvailable() {
  const env = detectCodexCliEnvironment();
  if (env.codexExists) {
    return env;
  }

  const missing = [];
  if (!env.nodeExists) missing.push('node');
  if (!env.npmExists) missing.push('npm');
  missing.push(env.codexBin);

  throw new Error(
    `未检测到可用的 Codex CLI 运行环境: ${missing.join(', ')}。` +
      ` 先执行 "codexmux doctor" 查看状态，或执行 "codexmux codex install" 自动安装。`,
  );
}

export function installCodexCli(options = {}) {
  const env = detectCodexCliEnvironment();
  const npmGlobalArgs = ['install', '-g', '@openai/codex'];
  const npmPrefix = options.npmPrefix?.trim();
  if (npmPrefix) {
    npmGlobalArgs.push('--prefix', npmPrefix);
  }

  if (env.codexExists && !options.force) {
    return {
      changed: false,
      message: `已检测到 codex: ${env.codexVersion || env.codexBin}`,
    };
  }

  if (process.platform !== 'linux') {
    if (!env.nodeExists || !env.npmExists) {
      throw new Error('当前自动安装仅支持 Linux。请先手动安装 Node.js 和 npm。');
    }
    runInstallCommand('npm', npmGlobalArgs);
    return {
      changed: true,
      message: '已通过 npm 安装 @openai/codex',
    };
  }

  if ((!env.nodeExists || !env.npmExists) && !env.packageManager) {
    throw new Error('未检测到 Linux 包管理器，无法自动安装 node/npm，请手动安装后重试。');
  }

  if (!env.nodeExists || !env.npmExists) {
    const steps = getInstallSteps({ id: env.packageManager });
    if (steps.length === 0) {
      throw new Error(`当前未实现 ${env.packageManager} 的自动安装步骤`);
    }

    for (const step of steps) {
      const [command, ...args] = withSudo(step);
      runInstallCommand(command, args);
    }
  }

  runInstallCommand('npm', npmGlobalArgs);

  const next = detectCodexCliEnvironment();
  if (!next.codexExists) {
    throw new Error('npm 安装已执行，但仍未检测到 codex 命令');
  }

  return {
    changed: true,
    message: `已安装 codex: ${next.codexVersion || next.codexBin}`,
  };
}

export function renderDoctorReport() {
  const env = detectCodexCliEnvironment();
  const lines = [
    `platform: ${env.platform}-${env.arch}`,
    `node: ${env.nodeExists ? `ok (${env.nodeVersion || 'unknown'})` : 'missing'}`,
    `npm: ${env.npmExists ? `ok (${env.npmVersion || 'unknown'})` : 'missing'}`,
    `${env.codexBin}: ${env.codexExists ? `ok (${env.codexVersion || 'unknown'})` : 'missing'}`,
    `package_manager: ${env.packageManager ?? '--'}`,
    `hint: ${env.installHint}`,
  ];
  return lines.join('\n');
}

export function getRecommendedInstallCommand() {
  const env = detectCodexCliEnvironment();
  if (env.platform === 'linux' && env.canAttemptAutoInstall) {
    return 'codexmux codex install';
  }
  return 'npm install -g @openai/codex';
}
