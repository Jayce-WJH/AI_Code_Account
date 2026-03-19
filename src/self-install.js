import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';

const DEFAULT_INSTALL_PATH = '/usr/local/bin/codexmux';

function runCapture(command, args = []) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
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

function runInstallCommand(command, args) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`命令执行失败: ${command} ${args.join(' ')}`);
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

export function getSelfInstallTarget() {
  return process.env.CODEXMUX_INSTALL_PATH?.trim() || DEFAULT_INSTALL_PATH;
}

export function isPackagedCodexMuxExecutable() {
  const execName = path.basename(process.execPath).toLowerCase();
  return execName.startsWith('codexmux');
}

export function needsSelfInstall() {
  if (process.platform !== 'linux') {
    return false;
  }
  if (!isPackagedCodexMuxExecutable()) {
    return false;
  }

  const sourcePath = fs.realpathSync.native?.(process.execPath) ?? fs.realpathSync(process.execPath);
  const targetPath = getSelfInstallTarget();
  const installedPath = fs.existsSync(targetPath)
    ? fs.realpathSync.native?.(targetPath) ?? fs.realpathSync(targetPath)
    : null;

  return sourcePath !== installedPath;
}

export function getSelfInstallCommand() {
  const sourcePath = process.execPath;
  const targetPath = getSelfInstallTarget();
  const baseCommand = `install -m 755 ${JSON.stringify(sourcePath)} ${JSON.stringify(targetPath)}`;
  if (process.getuid?.() === 0) {
    return baseCommand;
  }
  if (commandExists('sudo')) {
    return `sudo ${baseCommand}`;
  }
  return baseCommand;
}

export function installSelfExecutable(options = {}) {
  if (process.platform !== 'linux') {
    throw new Error('当前只支持 Linux 自安装到 /usr/local/bin');
  }
  if (!isPackagedCodexMuxExecutable()) {
    throw new Error('当前不是打包后的 codexmux 二进制，无法执行自安装');
  }

  const sourcePath = process.execPath;
  const targetPath = getSelfInstallTarget();
  const targetDir = path.dirname(targetPath);
  const alreadyInstalled = !options.force && !needsSelfInstall();
  if (alreadyInstalled) {
    return {
      changed: false,
      targetPath,
      message: `codexmux 已在系统路径中: ${targetPath}`,
    };
  }

  const mkdirArgs = withSudo(['mkdir', '-p', targetDir]);
  runInstallCommand(mkdirArgs[0], mkdirArgs.slice(1));

  const installArgs = withSudo(['install', '-m', '755', sourcePath, targetPath]);
  if (installArgs[0] === 'install' && process.getuid?.() !== 0 && !commandExists('sudo')) {
    throw new Error(
      `没有 root 权限且未检测到 sudo，无法安装到 ${targetPath}。请以 root 运行，或手动执行: ${getSelfInstallCommand()}`,
    );
  }
  runInstallCommand(installArgs[0], installArgs.slice(1));

  return {
    changed: true,
    targetPath,
    message: `codexmux 已安装到 ${targetPath}`,
  };
}

export function maybeAutoInstallSelf(rawArgs = []) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return null;
  }
  if (process.env.CODEXMUX_SKIP_SELF_INSTALL === '1') {
    return null;
  }
  if (rawArgs[0] === 'help' || rawArgs[0] === '--help' || rawArgs[0] === '-h' || rawArgs[0] === 'install') {
    return null;
  }
  if (!needsSelfInstall()) {
    return null;
  }

  return installSelfExecutable();
}
