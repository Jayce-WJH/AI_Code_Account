import { CODEX_USAGE_URL } from './constants.js';
import {
  buildQuotaError,
  getQuotaFloor,
  loadAccount,
  listAccounts,
  refreshAccessToken,
  resolveAccount,
  saveAccount,
} from './accounts.js';
import {
  extractChatGptAccountIdFromAccessToken,
  isTokenExpired,
  normalizeOptionalString,
} from './jwt.js';

function clampPercentage(value) {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function extractDetailCodeFromBody(body) {
  try {
    const value = JSON.parse(body);
    return (
      normalizeOptionalString(value?.detail?.code) ||
      normalizeOptionalString(value?.error?.code) ||
      normalizeOptionalString(value?.code)
    );
  } catch {
    return null;
  }
}

function shouldForceRefreshToken(message) {
  const lower = String(message || '').toLowerCase();
  return (
    lower.includes('token_invalidated') ||
    lower.includes('your authentication token has been invalidated') ||
    lower.includes('401 unauthorized')
  );
}

function normalizeRemainingPercentage(window) {
  const used = typeof window?.used_percent === 'number' ? Math.max(0, Math.min(100, window.used_percent)) : 0;
  return 100 - used;
}

function normalizeWindowMinutes(window) {
  const seconds = typeof window?.limit_window_seconds === 'number' ? window.limit_window_seconds : null;
  if (!seconds || seconds <= 0) {
    return undefined;
  }
  return Math.floor((seconds + 59) / 60);
}

function normalizeResetTime(window) {
  if (typeof window?.reset_at === 'number') {
    return window.reset_at;
  }
  if (typeof window?.reset_after_seconds === 'number' && window.reset_after_seconds >= 0) {
    return Math.floor(Date.now() / 1000) + window.reset_after_seconds;
  }
  return undefined;
}

function parseQuotaFromUsage(usage, rawData) {
  const primaryWindow = usage?.rate_limit?.primary_window;
  const secondaryWindow = usage?.rate_limit?.secondary_window;

  return {
    hourly_percentage: primaryWindow ? normalizeRemainingPercentage(primaryWindow) : 100,
    hourly_reset_time: primaryWindow ? normalizeResetTime(primaryWindow) : undefined,
    hourly_window_minutes: primaryWindow ? normalizeWindowMinutes(primaryWindow) : undefined,
    hourly_window_present: Boolean(primaryWindow),
    weekly_percentage: secondaryWindow ? normalizeRemainingPercentage(secondaryWindow) : 100,
    weekly_reset_time: secondaryWindow ? normalizeResetTime(secondaryWindow) : undefined,
    weekly_window_minutes: secondaryWindow ? normalizeWindowMinutes(secondaryWindow) : undefined,
    weekly_window_present: Boolean(secondaryWindow),
    raw_data: rawData,
  };
}

async function fetchQuotaOnce(account) {
  const headers = {
    Authorization: `Bearer ${account.tokens.access_token}`,
    Accept: 'application/json',
  };

  const accountId =
    normalizeOptionalString(account.account_id) ||
    extractChatGptAccountIdFromAccessToken(account.tokens.access_token);
  if (accountId) {
    headers['ChatGPT-Account-Id'] = accountId;
  }

  const response = await fetch(CODEX_USAGE_URL, { headers });
  const body = await response.text();

  if (!response.ok) {
    const detailCode = extractDetailCodeFromBody(body);
    const preview = body.slice(0, 200);
    let message = `API 返回错误 ${response.status}`;
    if (detailCode) {
      message += ` [error_code:${detailCode}]`;
    }
    message += ` - ${preview}`;
    throw new Error(message);
  }

  const usage = JSON.parse(body);
  return {
    quota: parseQuotaFromUsage(usage, usage),
    planType: normalizeOptionalString(usage.plan_type) ?? undefined,
  };
}

async function refreshTokensForAccount(account, reason) {
  const refreshToken = normalizeOptionalString(account.tokens?.refresh_token);
  if (!refreshToken) {
    throw new Error(`${reason}，且账号缺少 refresh_token`);
  }

  const nextTokens = await refreshAccessToken(refreshToken);
  account.tokens = nextTokens;
  return account;
}

export async function refreshAccountQuota(accountRef) {
  const account = typeof accountRef === 'string' ? await resolveAccount(accountRef) : accountRef;

  if ((account.auth_mode || '').toLowerCase() === 'apikey') {
    account.quota = undefined;
    account.quota_error = buildQuotaError('API Key 账号不支持刷新配额，请在网页端查看。');
    await saveAccount(account);
    throw new Error(account.quota_error.message);
  }

  if (isTokenExpired(account.tokens?.access_token)) {
    await refreshTokensForAccount(account, 'Token 已过期');
    await saveAccount(account);
  }

  let result;
  try {
    result = await fetchQuotaOnce(account);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (shouldForceRefreshToken(message)) {
      await refreshTokensForAccount(account, '配额接口返回 Token 失效');
      await saveAccount(account);
      result = await fetchQuotaOnce(account);
    } else {
      account.quota_error = buildQuotaError(message);
      await saveAccount(account);
      throw error;
    }
  }

  if (result.planType) {
    account.plan_type = result.planType;
  }
  account.quota = result.quota;
  account.quota_error = undefined;
  await saveAccount(account);
  return result.quota;
}

export async function refreshAllQuotas() {
  const accounts = await listAccounts();
  const results = [];

  for (const account of accounts) {
    if ((account.auth_mode || '').toLowerCase() === 'apikey') {
      continue;
    }
    try {
      await refreshAccountQuota(account);
      const fresh = await loadAccount(account.id);
      results.push([account.id, { ok: true, quota: fresh?.quota ?? account.quota }]);
    } catch (error) {
      results.push([account.id, { ok: false, error: error instanceof Error ? error.message : String(error) }]);
    }
  }

  return results;
}

export function describeQuota(account) {
  const floor = getQuotaFloor(account);
  if (floor == null) {
    return '--';
  }

  const hourly = typeof account?.quota?.hourly_percentage === 'number' ? Math.round(account.quota.hourly_percentage) : null;
  const weekly = typeof account?.quota?.weekly_percentage === 'number' ? Math.round(account.quota.weekly_percentage) : null;
  return `${floor}% min (5h:${hourly ?? '--'} / week:${weekly ?? '--'})`;
}

export function getQuotaWindowLabel(windowMinutes, fallback = 'hourly') {
  const HOUR_MINUTES = 60;
  const DAY_MINUTES = 24 * HOUR_MINUTES;
  const WEEK_MINUTES = 7 * DAY_MINUTES;
  const safeMinutes =
    typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0
      ? Math.ceil(windowMinutes)
      : null;

  if (safeMinutes == null) {
    return fallback === 'weekly' ? 'Weekly' : '5h';
  }
  if (safeMinutes >= WEEK_MINUTES - 1) {
    const weeks = Math.ceil(safeMinutes / WEEK_MINUTES);
    return weeks <= 1 ? 'Weekly' : `${weeks} Week`;
  }
  if (safeMinutes >= DAY_MINUTES - 1) {
    return `${Math.ceil(safeMinutes / DAY_MINUTES)}d`;
  }
  if (safeMinutes >= HOUR_MINUTES) {
    return `${Math.ceil(safeMinutes / HOUR_MINUTES)}h`;
  }
  return `${Math.ceil(safeMinutes)}m`;
}

export function getQuotaWindows(quota) {
  if (!quota) {
    return [];
  }

  const windows = [];
  const hasPresenceFlags =
    quota.hourly_window_present !== undefined || quota.weekly_window_present !== undefined;

  if (!hasPresenceFlags || quota.hourly_window_present === true) {
    windows.push({
      id: 'primary',
      label: getQuotaWindowLabel(quota.hourly_window_minutes, 'hourly'),
      percentage: clampPercentage(quota.hourly_percentage ?? 100),
      resetTime: quota.hourly_reset_time,
    });
  }

  if (!hasPresenceFlags || quota.weekly_window_present === true) {
    windows.push({
      id: 'secondary',
      label: getQuotaWindowLabel(quota.weekly_window_minutes, 'weekly'),
      percentage: clampPercentage(quota.weekly_percentage ?? 100),
      resetTime: quota.weekly_reset_time,
    });
  }

  return windows;
}

export function getCodeReviewQuotaMetric(quota) {
  const primaryWindow = quota?.raw_data?.code_review_rate_limit?.primary_window;
  const secondaryWindow = quota?.raw_data?.code_review_rate_limit?.secondary_window;
  const window = primaryWindow || secondaryWindow;
  if (!window || typeof window !== 'object') {
    return null;
  }

  if (typeof window.used_percent !== 'number') {
    return null;
  }

  return {
    percentage: clampPercentage(100 - window.used_percent),
    label: 'Code Review',
    resetTime: normalizeResetTime(window),
    windowLabel: getQuotaWindowLabel(normalizeWindowMinutes(window), secondaryWindow ? 'weekly' : 'hourly'),
  };
}

export function formatResetTimeAbsolute(resetTime) {
  if (!resetTime) {
    return '';
  }

  const date = new Date(resetTime * 1000);
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatResetTime(resetTime) {
  if (!resetTime) {
    return '--';
  }

  const now = Math.floor(Date.now() / 1000);
  const diff = resetTime - now;
  if (diff <= 0) {
    return `done (${formatResetTimeAbsolute(resetTime)})`;
  }

  const totalMinutes = Math.floor(diff / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  const relative = parts.length > 0 ? parts.join(' ') : '<1m';
  return `${relative} (${formatResetTimeAbsolute(resetTime)})`;
}

export function buildQuotaRows(account) {
  const rows = getQuotaWindows(account?.quota).map((window) => ({
    key: window.id,
    label: window.label,
    percentage: window.percentage,
    resetTime: window.resetTime ?? null,
    resetText: formatResetTime(window.resetTime),
  }));

  const codeReview = getCodeReviewQuotaMetric(account?.quota);
  if (codeReview) {
    rows.push({
      key: 'code_review',
      label: codeReview.label,
      percentage: codeReview.percentage,
      resetTime: codeReview.resetTime ?? null,
      resetText: formatResetTime(codeReview.resetTime),
    });
  }

  return rows;
}
