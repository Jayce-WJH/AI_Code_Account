import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';
import * as sea from 'node:sea';

import {
  OAUTH_AUTH_ENDPOINT,
  OAUTH_CLIENT_ID,
  OAUTH_ORIGINATOR,
  OAUTH_SCOPES,
  OAUTH_TIMEOUT_SECONDS,
  OAUTH_TOKEN_ENDPOINT,
  getOAuthCallbackPort,
  getRuntimeLayout,
} from './constants.js';
import { ensureDir, readJson, writeJson } from './json.js';
import { normalizeOptionalString } from './jwt.js';
import { upsertOAuthAccount } from './accounts.js';
import { refreshAccountQuota } from './quota.js';

function getSelfSpawnArgs(loginId) {
  if (typeof sea.isSea === 'function' && sea.isSea()) {
    return [process.execPath, ['oauth-listen', loginId]];
  }

  const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
  if (!scriptPath) {
    throw new Error('无法确定当前 CLI 入口路径');
  }
  return [process.execPath, [scriptPath, 'oauth-listen', loginId]];
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function generateBase64UrlToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function generateCodeChallenge(codeVerifier) {
  return crypto.createHash('sha256').update(codeVerifier).digest('base64url');
}

function buildSuccessHtml(message) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <title>CodexMux OAuth</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; background:#0f172a; color:#e2e8f0; }
    main { max-width:640px; padding:32px; text-align:center; }
    h1 { margin:0 0 12px; font-size:30px; }
    p { margin:0; color:#cbd5e1; }
  </style>
</head>
<body>
  <main>
    <h1>授权完成</h1>
    <p>${message}</p>
  </main>
</body>
</html>`;
}

function parseQuery(requestUrl) {
  const url = new URL(requestUrl, `http://127.0.0.1:${getOAuthCallbackPort()}`);
  return url;
}

function buildAuthUrl(redirectUri, codeChallenge, state) {
  const params = new URLSearchParams();
  params.set('response_type', 'code');
  params.set('client_id', OAUTH_CLIENT_ID);
  params.set('redirect_uri', redirectUri);
  params.set('scope', OAUTH_SCOPES);
  params.set('code_challenge', codeChallenge);
  params.set('code_challenge_method', 'S256');
  params.set('id_token_add_organizations', 'true');
  params.set('codex_cli_simplified_flow', 'true');
  params.set('state', state);
  params.set('originator', OAUTH_ORIGINATOR);
  return `${OAUTH_AUTH_ENDPOINT}?${params.toString()}`;
}

async function tryListen(port) {
  return await new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function getPendingState() {
  const state = await readJson(getRuntimeLayout().oauthPendingPath, null);
  if (!state || typeof state !== 'object') {
    return null;
  }
  if (typeof state.expires_at === 'number' && state.expires_at <= nowSeconds()) {
    await clearPendingState();
    return null;
  }
  return state;
}

async function savePendingState(state) {
  await ensureDir(getRuntimeLayout().oauthDir);
  await writeJson(getRuntimeLayout().oauthPendingPath, state);
}

export async function clearPendingState() {
  await writeJson(getRuntimeLayout().oauthPendingPath, null);
}

export async function startOAuthLogin(options = {}) {
  const current = await getPendingState();
  if (current) {
    throw new Error(`已有未完成的 OAuth 登录: ${current.login_id}`);
  }

  const port = getOAuthCallbackPort();
  const probe = await tryListen(port).catch((error) => {
    if (error && typeof error === 'object' && error.code === 'EADDRINUSE') {
      throw new Error(`OAuth 回调端口已被占用: ${port}`);
    }
    throw error;
  });
  probe.close();

  const loginId = generateBase64UrlToken(16);
  const codeVerifier = generateBase64UrlToken(32);
  const state = generateBase64UrlToken(24);
  const redirectUri = `http://localhost:${port}/auth/callback`;
  const authUrl = buildAuthUrl(redirectUri, generateCodeChallenge(codeVerifier), state);

  const pending = {
    login_id: loginId,
    auth_url: authUrl,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    state,
    port,
    expires_at: nowSeconds() + OAUTH_TIMEOUT_SECONDS,
    code: null,
  };

  await savePendingState(pending);

  if (options.spawnListener !== false) {
    const [command, spawnArgs] = getSelfSpawnArgs(loginId);
    const child = spawn(command, spawnArgs, {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
  }

  return {
    loginId,
    authUrl,
    callbackUrl: redirectUri,
    expiresAt: pending.expires_at,
  };
}

export async function getPendingOAuthStatus() {
  const state = await getPendingState();
  if (!state) {
    return null;
  }
  return {
    loginId: state.login_id,
    authUrl: state.auth_url,
    callbackUrl: state.redirect_uri,
    expiresAt: state.expires_at,
    hasCode: Boolean(normalizeOptionalString(state.code)),
  };
}

export async function submitCallbackUrl(loginId, callbackUrl) {
  const state = await getPendingState();
  if (!state) {
    throw new Error('OAuth 状态不存在，请重新发起授权');
  }
  if (state.login_id !== loginId) {
    throw new Error('OAuth loginId 不匹配');
  }

  const parsed = new URL(
    callbackUrl.startsWith('http://') || callbackUrl.startsWith('https://')
      ? callbackUrl
      : `${state.redirect_uri}?${callbackUrl.replace(/^\?/, '')}`,
  );

  if (parsed.pathname !== '/auth/callback') {
    throw new Error('回调链接路径无效，必须为 /auth/callback');
  }

  const code = normalizeOptionalString(parsed.searchParams.get('code'));
  const returnedState = normalizeOptionalString(parsed.searchParams.get('state'));
  if (!code) {
    throw new Error('回调链接中缺少 code 参数');
  }
  if (!returnedState) {
    throw new Error('回调链接中缺少 state 参数');
  }
  if (returnedState !== state.state) {
    throw new Error('回调 state 校验失败，请确认粘贴的是当前登录会话链接');
  }

  state.code = code;
  await savePendingState(state);
}

async function exchangeCodeForToken(code, codeVerifier, port) {
  const params = new URLSearchParams();
  params.set('grant_type', 'authorization_code');
  params.set('code', code);
  params.set('redirect_uri', `http://localhost:${port}/auth/callback`);
  params.set('client_id', OAUTH_CLIENT_ID);
  params.set('code_verifier', codeVerifier);

  const response = await fetch(OAUTH_TOKEN_ENDPOINT, {
    method: 'POST',
    body: params,
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Token 交换失败: ${body}`);
  }

  const json = JSON.parse(body);
  if (typeof json.id_token !== 'string' || typeof json.access_token !== 'string') {
    throw new Error('Token 响应缺少 id_token 或 access_token');
  }

  return {
    id_token: json.id_token,
    access_token: json.access_token,
    refresh_token: normalizeOptionalString(json.refresh_token) ?? undefined,
  };
}

export async function finishOAuthLogin(loginId) {
  const state = await getPendingState();
  if (!state) {
    throw new Error('OAuth 状态不存在，请重新发起授权');
  }
  if (loginId && state.login_id !== loginId) {
    throw new Error('OAuth loginId 不匹配');
  }

  const code = normalizeOptionalString(state.code);
  if (!code) {
    throw new Error('授权尚未完成，请先在浏览器中授权');
  }

  const tokens = await exchangeCodeForToken(code, state.code_verifier, state.port);
  const account = await upsertOAuthAccount(tokens);

  try {
    await refreshAccountQuota(account.id);
  } catch {
    // ignore quota refresh failure for login success path
  }

  await clearPendingState();
  return account;
}

export async function waitForOAuthCode(loginId, timeoutSeconds = OAUTH_TIMEOUT_SECONDS) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const state = await getPendingState();
    if (!state) {
      throw new Error('OAuth 状态不存在，请重新发起授权');
    }
    if (state.login_id !== loginId) {
      throw new Error('OAuth loginId 不匹配');
    }
    if (normalizeOptionalString(state.code)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('等待浏览器授权回调超时');
}

export async function startCallbackListener(loginId) {
  const state = await getPendingState();
  if (!state) {
    throw new Error('OAuth 状态不存在，请重新发起授权');
  }
  if (state.login_id !== loginId) {
    throw new Error('OAuth loginId 不匹配');
  }

  await new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const parsed = parseQuery(req.url || '/');

        if (parsed.pathname === '/cancel') {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('cancelled');
          server.close(() => resolve());
          return;
        }

        if (parsed.pathname !== '/auth/callback') {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found');
          return;
        }

        const current = await getPendingState();
        if (!current || current.login_id !== loginId) {
          res.writeHead(410, { 'content-type': 'text/html; charset=utf-8' });
          res.end(buildSuccessHtml('当前登录状态已失效，请返回终端重新发起授权。'));
          server.close(() => resolve());
          return;
        }

        const code = normalizeOptionalString(parsed.searchParams.get('code'));
        const returnedState = normalizeOptionalString(parsed.searchParams.get('state'));
        if (!code || !returnedState || returnedState !== current.state) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('invalid callback');
          return;
        }

        current.code = code;
        await savePendingState(current);

        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(buildSuccessHtml('授权信息已收到，可以回到终端执行 finish。'));
        server.close(() => resolve());
      } catch (error) {
        reject(error);
      }
    });

    server.once('error', reject);
    server.listen(state.port, '127.0.0.1');

    const timeoutMs = Math.max(1, state.expires_at - nowSeconds()) * 1000;
    setTimeout(() => {
      server.close(() => resolve());
    }, timeoutMs).unref();
  });
}

export async function cancelOAuthLogin(loginId = null) {
  const state = await getPendingState();
  if (!state) {
    return;
  }
  if (loginId && state.login_id !== loginId) {
    throw new Error('OAuth loginId 不匹配');
  }
  const port = state.port;
  await clearPendingState();
  try {
    await fetch(`http://127.0.0.1:${port}/cancel`);
  } catch {
    // ignore local listener shutdown failures
  }
}
