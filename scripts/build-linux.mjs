import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const packageJson = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));

const distDir = path.join(rootDir, 'dist');
const buildDir = path.join(rootDir, '.build', 'linux-x64');
const outputName = `codexmux-linux-x64-v${packageJson.version}`;
const bundlePath = path.join(buildDir, 'codexmux.bundle.cjs');
const blobPath = path.join(buildDir, 'codexmux.blob');
const seaConfigPath = path.join(buildDir, 'sea-config.json');
const binaryPath = path.join(distDir, outputName);
const tarballPath = path.join(distDir, `${outputName}.tar.gz`);
const sentinelFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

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

async function ensureLinuxX64() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('当前 build:linux 只支持在 linux x64 环境本机构建');
  }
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
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  await fs.writeFile(seaConfigPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

async function copyNodeBinary() {
  await fs.copyFile(process.execPath, binaryPath);
  await fs.chmod(binaryPath, 0o755);
}

async function injectSeaBlob() {
  const postjectCli = path.join(
    rootDir,
    'node_modules',
    'postject',
    'dist',
    'cli.js',
  );
  await runCommand(process.execPath, [
    postjectCli,
    binaryPath,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    sentinelFuse,
  ]);
}

async function createTarball() {
  await runCommand('tar', ['-czf', tarballPath, '-C', distDir, outputName]);
}

async function sha256(filePath) {
  const buffer = await fs.readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
}

await ensureLinuxX64();
await cleanDirs();
await bundleCli();
await writeSeaConfig();
await runCommand(process.execPath, ['--experimental-sea-config', seaConfigPath]);
await copyNodeBinary();
await injectSeaBlob();
await createTarball();

const [binaryHash, tarballHash] = await Promise.all([sha256(binaryPath), sha256(tarballPath)]);

console.log('');
console.log(`built binary: ${binaryPath}`);
console.log(`sha256: ${binaryHash}`);
console.log(`tarball: ${tarballPath}`);
console.log(`sha256: ${tarballHash}`);
console.log(`platform: ${process.platform}-${process.arch}`);
console.log(`node: ${process.version}`);
