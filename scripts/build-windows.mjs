import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const packageJson = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));

const distDir = path.join(rootDir, 'dist');
const buildDir = path.join(rootDir, '.build', 'windows-x64');
const outputName = `codexmux-win-x64-v${packageJson.version}`;
const bundlePath = path.join(buildDir, 'codexmux.bundle.cjs');
const blobPath = path.join(buildDir, 'codexmux.blob');
const seaConfigPath = path.join(buildDir, 'sea-config.json');
const binaryPath = path.join(distDir, `${outputName}.exe`);
const zipPath = path.join(distDir, `${outputName}.zip`);
const sentinelFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const windowsNodePath = '/mnt/c/Program Files/nodejs/node.exe';
const windowsPowerShellPath = '/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe';

function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? rootDir,
      stdio: options.stdio ?? 'inherit',
      env: options.env ?? process.env,
    });

    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`command failed: ${command} ${args.join(' ')} (exit ${code})`));
    });
  });
}

function capture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(new Error(`command failed: ${command} ${args.join(' ')} (exit ${code})\n${stderr}`));
    });
  });
}

async function ensureWindowsNode() {
  await fs.access(windowsNodePath);
}

async function toWindowsPath(linuxPath) {
  const { stdout } = await capture('wslpath', ['-w', linuxPath]);
  return stdout.trim();
}

async function cleanDirs() {
  await fs.rm(buildDir, { recursive: true, force: true });
  await fs.mkdir(buildDir, { recursive: true });
  await fs.mkdir(distDir, { recursive: true });
}

async function bundleCli() {
  await build({
    entryPoints: [path.join(rootDir, 'src', 'cli.js')],
    outfile: bundlePath,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node24',
    sourcemap: false,
    minify: false,
  });
}

async function writeSeaConfig() {
  const config = {
    main: await toWindowsPath(bundlePath),
    output: await toWindowsPath(blobPath),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  await fs.writeFile(seaConfigPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

async function generateSeaBlob() {
  await runCommand(windowsNodePath, [
    '--experimental-sea-config',
    await toWindowsPath(seaConfigPath),
  ]);
}

async function copyNodeBinary() {
  const sourcePath = await toWindowsPath(windowsNodePath);
  const targetPath = await toWindowsPath(binaryPath);
  await runCommand(windowsPowerShellPath, [
    '-NoProfile',
    '-Command',
    `Copy-Item -Path '${sourcePath.replace(/'/g, "''")}' -Destination '${targetPath.replace(/'/g, "''")}' -Force; attrib -R '${targetPath.replace(/'/g, "''")}'`,
  ]);
}

async function injectSeaBlob() {
  const postjectCli = path.join(rootDir, 'node_modules', 'postject', 'dist', 'cli.js');
  await runCommand(windowsNodePath, [
    await toWindowsPath(postjectCli),
    await toWindowsPath(binaryPath),
    'NODE_SEA_BLOB',
    await toWindowsPath(blobPath),
    '--sentinel-fuse',
    sentinelFuse,
  ]);
}

async function createZip() {
  await runCommand(windowsPowerShellPath, [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${(await toWindowsPath(binaryPath)).replace(/'/g, "''")}' -DestinationPath '${(
      await toWindowsPath(zipPath)
    ).replace(/'/g, "''")}' -Force`,
  ]);
}

async function sha256(filePath) {
  const buffer = await fs.readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
}

await ensureWindowsNode();
await cleanDirs();
await bundleCli();
await writeSeaConfig();
await generateSeaBlob();
await copyNodeBinary();
await injectSeaBlob();
await createZip();

const [binaryHash, zipHash] = await Promise.all([sha256(binaryPath), sha256(zipPath)]);

console.log('');
console.log(`built binary: ${binaryPath}`);
console.log(`sha256: ${binaryHash}`);
console.log(`zip: ${zipPath}`);
console.log(`sha256: ${zipHash}`);
console.log(`target: win32-x64`);
console.log(`node.exe: ${windowsNodePath}`);
