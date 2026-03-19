import crypto from 'node:crypto';
import path from 'node:path';

import { getRuntimeLayout, OAUTH_CLIENT_ID, OAUTH_TOKEN_ENDPOINT } from './constants.js';
import {
  decodeJwtPayload,
  extractChatGptAccountIdFromAccessToken,
  extractChatGptOrganizationIdFromAccessToken,
  extractIdTokenUserInfo,
  isTokenExpired,
  normalizeOptionalString,
} from './jwt.js';
import { ensureDir, readJson, readText, removeFileIfExists, writeJson, writeText } from './json.js';

function newAccountIndex() {
  return {
    version: 1,
    current_account_id: null,
    accounts: [],
  };
}

function buildHash(value) {
  return crypto.createHash('md5').update(value).digest('hex');
}

function nowMs() {
  return Date.now();
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) {
    return undefined;
  }
  const result = tags
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  return result.length > 0 ? result : undefined;
}

function buildAccountStorageId(email, accountId, organizationId) {
  const parts = [email.trim()];
  if (accountId) {
    parts.push(accountId);
  }
  if (organizationId) {
    parts.push(organizationId);
  }
  return `codex_${buildHash(parts.join('|'))}`;
}

function buildApiKeyAccountId(apiKey) {
  return `codex_apikey_${buildHash(apiKey)}`;
}

function buildApiKeyEmail(apiKey) {
  return `api-key-${buildHash(apiKey).slice(0, 8)}`;
}

function isApiKeyAccount(account) {
  return (account?.auth_mode || '').trim().toLowerCase() === 'apikey';
}

function getAccountFilePath(accountId) {
  return path.join(getRuntimeLayout().accountItemsDir, `${accountId}.json`);
}

function pickString(record, keys) {
  for (const key of keys) {
    const value = normalizeOptionalString(record?.[key]);
    if (value) {
      return value;
    }
  }
  return null;
}

function syncAccountSummary(index, account) {
  const summary = {
    id: account.id,
    email: account.email,
    plan_type: account.plan_type ?? null,
    created_at: account.created_at,
    last_used: account.last_used,
  };
  const currentIndex = index.accounts.findIndex((item) => item.id === account.id);
  if (currentIndex >= 0) {
    index.accounts[currentIndex] = summary;
  } else {
    index.accounts.push(summary);
  }
}

function findExistingAccountId(index, email, accountId, organizationId) {
  const expectedAccountId = normalizeOptionalString(accountId);
  const expectedOrgId = normalizeOptionalString(organizationId);
  let firstEmailMatch = null;
  let emailMatchCount = 0;

  for (const summary of index.accounts) {
    if (!summary.email || summary.email.toLowerCase() !== email.toLowerCase()) {
      continue;
    }

    emailMatchCount += 1;
    if (!firstEmailMatch) {
      firstEmailMatch = summary.id;
    }
  }

  if (!expectedAccountId && !expectedOrgId && emailMatchCount === 1) {
    return firstEmailMatch;
  }

  if (!expectedAccountId && !expectedOrgId) {
    return null;
  }

  return null;
}

function mergeImportedMetadata(account, imported) {
  const next = { ...account };

  next.account_name = normalizeOptionalString(imported.account_name) ?? next.account_name;
  next.account_structure = normalizeOptionalString(imported.account_structure) ?? next.account_structure;
  next.tags = normalizeTags(imported.tags) ?? next.tags;

  if (imported.quota && typeof imported.quota === 'object') {
    next.quota = imported.quota;
  }
  if (imported.quota_error && typeof imported.quota_error === 'object') {
    next.quota_error = imported.quota_error;
  }

  if (typeof imported.created_at === 'number' && Number.isFinite(imported.created_at)) {
    next.created_at = imported.created_at;
  }
  if (typeof imported.last_used === 'number' && Number.isFinite(imported.last_used)) {
    next.last_used = imported.last_used;
  }

  return next;
}

function extractTokensFromObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }

  const isMasked = (value) => typeof value === 'string' && value.includes('*');
  const isLikelyJwt = (value) => {
    if (typeof value !== 'string') {
      return false;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length < 80 || isMasked(trimmed)) {
      return false;
    }
    const parts = trimmed.split('.');
    if (parts.length !== 3) {
      return false;
    }
    return parts.every((part) => /^[A-Za-z0-9\-_]+$/.test(part) && part.length >= 8);
  };
  const isLikelyRefreshToken = (value) => {
    if (value == null) {
      return true;
    }
    if (typeof value !== 'string') {
      return false;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length < 10 || isMasked(trimmed)) {
      return false;
    }
    return !/\s/.test(trimmed);
  };

  if (isLikelyJwt(obj.id_token) && isLikelyJwt(obj.access_token) && isLikelyRefreshToken(obj.refresh_token)) {
    return {
      tokens: {
        id_token: obj.id_token,
        access_token: obj.access_token,
        refresh_token: normalizeOptionalString(obj.refresh_token) ?? undefined,
      },
      accountIdHint: normalizeOptionalString(obj.account_id),
      organizationIdHint: normalizeOptionalString(obj.organization_id),
    };
  }

  if (obj.tokens && typeof obj.tokens === 'object' && !Array.isArray(obj.tokens)) {
    if (
      isLikelyJwt(obj.tokens.id_token) &&
      isLikelyJwt(obj.tokens.access_token) &&
      isLikelyRefreshToken(obj.tokens.refresh_token)
    ) {
      return {
        tokens: {
          id_token: obj.tokens.id_token,
          access_token: obj.tokens.access_token,
          refresh_token: normalizeOptionalString(obj.tokens.refresh_token) ?? undefined,
        },
        accountIdHint:
          normalizeOptionalString(obj.tokens.account_id) || normalizeOptionalString(obj.account_id),
        organizationIdHint: normalizeOptionalString(obj.organization_id),
      };
    }
  }

  return null;
}

function extractErrorCodeFromMessage(message) {
  const match = typeof message === 'string' ? message.match(/\[error_code:([^\]]+)\]/) : null;
  return match?.[1] ?? undefined;
}

async function writeApiBaseUrlToConfigToml(baseDir, apiBaseUrl) {
  const configPath = path.join(baseDir, 'config.toml');
  const normalized = normalizeOptionalString(apiBaseUrl);
  const current = (await readText(configPath, '')) ?? '';
  const line = normalized ? `base_url = ${JSON.stringify(normalized)}` : '';
  const hasLine = /^base_url\s*=.*$/m.test(current);

  let next = current;
  if (normalized) {
    next = hasLine ? current.replace(/^base_url\s*=.*$/m, line) : `${current.trimEnd()}\n${line}\n`;
  } else if (hasLine) {
    next = current.replace(/^base_url\s*=.*(?:\r?\n)?/m, '');
  }

  const trimmed = next.trim();
  if (!trimmed) {
    await removeFileIfExists(configPath);
    return;
  }

  await writeText(configPath, `${trimmed}\n`);
}

export async function loadAccountIndex() {
  const index = await readJson(getRuntimeLayout().accountIndexPath, newAccountIndex());
  if (!index || typeof index !== 'object' || !Array.isArray(index.accounts)) {
    return newAccountIndex();
  }
  return {
    version: 1,
    current_account_id: normalizeOptionalString(index.current_account_id),
    accounts: index.accounts
      .filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
      .map((item) => ({
        id: item.id,
        email: typeof item.email === 'string' ? item.email : '',
        plan_type: item.plan_type ?? null,
        created_at: typeof item.created_at === 'number' ? item.created_at : nowMs(),
        last_used: typeof item.last_used === 'number' ? item.last_used : nowMs(),
      })),
  };
}

export async function saveAccountIndex(index) {
  await writeJson(getRuntimeLayout().accountIndexPath, index);
}

export async function loadAccount(accountId) {
  const account = await readJson(getAccountFilePath(accountId), null);
  if (!account || typeof account !== 'object') {
    return null;
  }
  return account;
}

export async function saveAccount(account) {
  await ensureDir(getRuntimeLayout().accountItemsDir);
  await writeJson(getAccountFilePath(account.id), account);
  const index = await loadAccountIndex();
  syncAccountSummary(index, account);
  await saveAccountIndex(index);
}

export async function listAccounts() {
  const index = await loadAccountIndex();
  const items = [];

  for (const summary of index.accounts) {
    const account = await loadAccount(summary.id);
    if (account) {
      items.push(account);
    }
  }

  items.sort((left, right) => (right.last_used || 0) - (left.last_used || 0));
  return items;
}

export async function resolveAccount(accountRef) {
  const normalized = normalizeOptionalString(accountRef);
  if (!normalized) {
    throw new Error('账号标识不能为空');
  }

  const direct = await loadAccount(normalized);
  if (direct) {
    return direct;
  }

  const accounts = await listAccounts();
  const byEmail = accounts.filter((item) => item.email?.toLowerCase() === normalized.toLowerCase());
  if (byEmail.length === 1) {
    return byEmail[0];
  }
  if (byEmail.length > 1) {
    throw new Error(`账号邮箱命中多个记录，请改用 account id: ${normalized}`);
  }

  throw new Error(`账号不存在: ${normalized}`);
}

export async function setCurrentAccountId(accountId) {
  const index = await loadAccountIndex();
  index.current_account_id = accountId;
  await saveAccountIndex(index);
}

export async function refreshAccessToken(refreshToken) {
  const params = new URLSearchParams();
  params.set('grant_type', 'refresh_token');
  params.set('refresh_token', refreshToken);
  params.set('client_id', OAUTH_CLIENT_ID);

  const response = await fetch(OAUTH_TOKEN_ENDPOINT, {
    method: 'POST',
    body: params,
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Token 刷新失败: ${response.status}`);
  }

  const json = JSON.parse(body);
  if (typeof json.id_token !== 'string' || typeof json.access_token !== 'string') {
    throw new Error('Token 刷新响应缺少 id_token 或 access_token');
  }

  return {
    id_token: json.id_token,
    access_token: json.access_token,
    refresh_token: normalizeOptionalString(json.refresh_token) || refreshToken,
  };
}

export async function prepareAccountForInjection(accountRef) {
  const account = typeof accountRef === 'string' ? await resolveAccount(accountRef) : accountRef;
  if (isApiKeyAccount(account)) {
    return account;
  }

  if (!isTokenExpired(account.tokens?.access_token)) {
    return account;
  }

  const refreshToken = normalizeOptionalString(account.tokens?.refresh_token);
  if (!refreshToken) {
    throw new Error(`账号 Token 已过期且缺少 refresh_token: ${account.email}`);
  }

  const nextTokens = await refreshAccessToken(refreshToken);
  const refreshed = {
    ...account,
    tokens: nextTokens,
  };
  await saveAccount(refreshed);
  return refreshed;
}

export async function touchAccountLastUsed(accountId) {
  const account = await resolveAccount(accountId);
  account.last_used = nowMs();
  await saveAccount(account);
  return account;
}

export async function upsertOAuthAccount(tokens, hints = {}) {
  const {
    email,
    userId,
    planType,
    accountId: idTokenAccountId,
    organizationId: idTokenOrganizationId,
  } = extractIdTokenUserInfo(tokens.id_token);

  const accountId =
    extractChatGptAccountIdFromAccessToken(tokens.access_token) ||
    normalizeOptionalString(idTokenAccountId) ||
    normalizeOptionalString(hints.accountIdHint);
  const organizationId =
    extractChatGptOrganizationIdFromAccessToken(tokens.access_token) ||
    normalizeOptionalString(idTokenOrganizationId) ||
    normalizeOptionalString(hints.organizationIdHint);

  const index = await loadAccountIndex();
  const generatedId = buildAccountStorageId(email, accountId, organizationId);
  const existingId =
    findExistingAccountId(index, email, accountId, organizationId) || generatedId;
  const existing = await loadAccount(existingId);

  const account = mergeImportedMetadata(
    {
      id: existingId,
      email,
      auth_mode: 'oauth',
      user_id: userId ?? undefined,
      plan_type: planType ?? undefined,
      account_id: accountId ?? undefined,
      organization_id: organizationId ?? undefined,
      tokens,
      created_at: existing?.created_at ?? nowMs(),
      last_used: nowMs(),
    },
    {
      ...existing,
      account_name: hints.account_name ?? existing?.account_name,
      account_structure: hints.account_structure ?? existing?.account_structure,
      quota: hints.quota ?? existing?.quota,
      quota_error: hints.quota_error ?? existing?.quota_error,
      tags: hints.tags ?? existing?.tags,
      created_at: existing?.created_at ?? hints.created_at,
      last_used: nowMs(),
    },
  );

  await saveAccount(account);
  return account;
}

export async function upsertApiKeyAccount(apiKey, apiBaseUrl, hints = {}) {
  const normalizedApiKey = normalizeOptionalString(apiKey);
  if (!normalizedApiKey) {
    throw new Error('API Key 不能为空');
  }

  const accountId = buildApiKeyAccountId(normalizedApiKey);
  const existing = await loadAccount(accountId);
  const base = mergeImportedMetadata(
    {
      id: accountId,
      email: buildApiKeyEmail(normalizedApiKey),
      auth_mode: 'apikey',
      openai_api_key: normalizedApiKey,
      api_base_url: normalizeOptionalString(apiBaseUrl) ?? undefined,
      plan_type: 'API_KEY',
      tokens: {
        id_token: '',
        access_token: '',
      },
      created_at: existing?.created_at ?? nowMs(),
      last_used: nowMs(),
    },
    {
      ...existing,
      ...hints,
      last_used: nowMs(),
    },
  );

  await saveAccount(base);
  return base;
}

export async function removeAccount(accountId) {
  const index = await loadAccountIndex();
  index.accounts = index.accounts.filter((item) => item.id !== accountId);
  if (index.current_account_id === accountId) {
    index.current_account_id = null;
  }
  await saveAccountIndex(index);
  await removeFileIfExists(getAccountFilePath(accountId));
}

export async function exportAccounts(accountRefs = []) {
  const accounts = [];

  if (accountRefs.length === 0) {
    return listAccounts();
  }

  for (const accountRef of accountRefs) {
    accounts.push(await resolveAccount(accountRef));
  }

  return accounts;
}

export async function importFromJsonContentDetailed(jsonContent) {
  let parsed;
  try {
    parsed = JSON.parse(jsonContent);
  } catch {
    throw new Error('无法解析 JSON 内容');
  }

  const imported = [];
  let skipped = 0;
  const pushImported = async (item) => {
    const tokenPayload = extractTokensFromObject(item);
    if (tokenPayload) {
      imported.push(
        await upsertOAuthAccount(tokenPayload.tokens, {
          ...item,
          accountIdHint: tokenPayload.accountIdHint,
          organizationIdHint: tokenPayload.organizationIdHint,
        }),
      );
      return;
    }

    const authMode =
      normalizeOptionalString(item?.auth_mode) || normalizeOptionalString(item?.authMode);
    const openaiApiKey =
      normalizeOptionalString(item?.OPENAI_API_KEY) || normalizeOptionalString(item?.openai_api_key);
    if (authMode?.toLowerCase() === 'apikey' && openaiApiKey) {
      imported.push(await upsertApiKeyAccount(openaiApiKey, item?.api_base_url || item?.base_url, item));
      return;
    }

    if (openaiApiKey && !item?.tokens) {
      imported.push(await upsertApiKeyAccount(openaiApiKey, item?.api_base_url || item?.base_url, item));
      return;
    }

    skipped += 1;
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      await pushImported(item);
    }
  } else if (parsed && typeof parsed === 'object') {
    await pushImported(parsed);
  }

  if (imported.length === 0) {
    if (skipped > 0) {
      throw new Error('JSON 中未发现可导入账号，内容可能是脱敏后的无效 token');
    }
    throw new Error('无法从 JSON 中提取账号信息');
  }

  const deduped = [];
  const seen = new Set();
  for (const account of imported) {
    if (!account?.id || seen.has(account.id)) {
      continue;
    }
    seen.add(account.id);
    deduped.push(account);
  }

  return {
    imported: deduped,
    skipped,
  };
}

export async function importFromJsonContent(jsonContent) {
  const result = await importFromJsonContentDetailed(jsonContent);
  return result.imported;
}

export async function importFromFile(filePath) {
  const content = await readText(filePath, null);
  if (content == null) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  return importFromJsonContent(content);
}

export async function writeAuthFileToDir(baseDir, account) {
  await ensureDir(baseDir);
  const authPath = path.join(baseDir, 'auth.json');

  if (isApiKeyAccount(account)) {
    const apiKey = normalizeOptionalString(account.openai_api_key);
    if (!apiKey) {
      throw new Error('API Key 账号缺少 OPENAI_API_KEY');
    }

    await writeJson(authPath, {
      auth_mode: 'apikey',
      OPENAI_API_KEY: apiKey,
    });
    await writeApiBaseUrlToConfigToml(baseDir, account.api_base_url);
    return authPath;
  }

  const idToken = normalizeOptionalString(account.tokens?.id_token);
  const accessToken = normalizeOptionalString(account.tokens?.access_token);
  if (!idToken || !accessToken) {
    throw new Error('OAuth 账号缺少 id_token/access_token，无法写入 auth.json');
  }

  await writeJson(authPath, {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: normalizeOptionalString(account.tokens?.refresh_token) ?? undefined,
      account_id: normalizeOptionalString(account.account_id) ?? undefined,
    },
    last_refresh: new Date().toISOString(),
  });
  await writeApiBaseUrlToConfigToml(baseDir, null);
  return authPath;
}

export function getAccountDisplayName(account) {
  if (account.email && account.account_name && account.account_name !== account.email) {
    return `${account.email} (${account.account_name})`;
  }
  return account.email || account.account_name || account.id;
}

export function getQuotaFloor(account) {
  const quota = account?.quota;
  if (!quota || typeof quota !== 'object') {
    return null;
  }

  const metrics = [];
  const hasPresence =
    typeof quota.hourly_window_present === 'boolean' || typeof quota.weekly_window_present === 'boolean';

  if (!hasPresence || quota.hourly_window_present !== false) {
    metrics.push(typeof quota.hourly_percentage === 'number' ? quota.hourly_percentage : 100);
  }
  if (!hasPresence || quota.weekly_window_present !== false) {
    metrics.push(typeof quota.weekly_percentage === 'number' ? quota.weekly_percentage : 100);
  }

  if (metrics.length === 0) {
    return null;
  }

  return Math.min(...metrics.map((value) => Math.max(0, Math.min(100, Math.round(value)))));
}

export function buildQuotaError(message) {
  return {
    code: extractErrorCodeFromMessage(message),
    message,
    timestamp: Math.floor(Date.now() / 1000),
  };
}

export function decodeAccountEmail(account) {
  if (account?.email) {
    return account.email;
  }
  if (isApiKeyAccount(account)) {
    return null;
  }
  return normalizeOptionalString(decodeJwtPayload(account?.tokens?.id_token)?.email);
}
