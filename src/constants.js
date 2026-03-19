import os from 'node:os';
import path from 'node:path';

export const OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const OAUTH_AUTH_ENDPOINT = 'https://auth.openai.com/oauth/authorize';
export const OAUTH_TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
export const OAUTH_SCOPES = 'openid profile email offline_access';
export const OAUTH_ORIGINATOR = 'codex_vscode';
export const OAUTH_CALLBACK_PORT = 1455;
export const OAUTH_TIMEOUT_SECONDS = 300;
export const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

export function getCodexMuxHome() {
  const override = process.env.CODEXMUX_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.codexmux');
}

export function getRuntimeLayout() {
  const home = getCodexMuxHome();
  const accountsDir = path.join(home, 'accounts');
  const accountItemsDir = path.join(accountsDir, 'items');
  const instancesDir = path.join(home, 'instances');

  return {
    home,
    accountsDir,
    accountItemsDir,
    accountIndexPath: path.join(accountsDir, 'index.json'),
    instancesDir,
    instanceStorePath: path.join(instancesDir, 'index.json'),
    oauthDir: path.join(home, 'oauth'),
    oauthPendingPath: path.join(home, 'oauth', 'pending.json'),
    logsDir: path.join(home, 'logs'),
  };
}

export function getManagedInstanceRoot(slug) {
  return path.join(getRuntimeLayout().instancesDir, slug);
}

export function getManagedCodexHome(slug) {
  return path.join(getManagedInstanceRoot(slug), 'codex-home');
}

export function getCodexExecutable() {
  const override = process.env.CODEXMUX_CODEX_BIN?.trim();
  return override || 'codex';
}

export function getOAuthCallbackPort() {
  const override = Number(process.env.CODEXMUX_OAUTH_PORT ?? OAUTH_CALLBACK_PORT);
  if (!Number.isFinite(override) || override <= 0) {
    return OAUTH_CALLBACK_PORT;
  }
  return Math.round(override);
}
