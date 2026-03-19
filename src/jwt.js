function decodeBase64Url(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}

export function decodeJwtPayload(token) {
  if (!token || typeof token !== 'string') {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  try {
    return JSON.parse(decodeBase64Url(parts[1]));
  } catch {
    return null;
  }
}

export function normalizeOptionalString(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function extractIdTokenUserInfo(idToken) {
  const payload = decodeJwtPayload(idToken);
  const auth = payload?.['https://api.openai.com/auth'] ?? null;
  const email = normalizeOptionalString(payload?.email);

  if (!email) {
    throw new Error('id_token 中缺少 email');
  }

  return {
    email,
    userId: normalizeOptionalString(auth?.chatgpt_user_id),
    planType: normalizeOptionalString(auth?.chatgpt_plan_type),
    accountId: normalizeOptionalString(auth?.account_id),
    organizationId: normalizeOptionalString(auth?.organization_id),
  };
}

export function extractChatGptAccountIdFromAccessToken(accessToken) {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.['https://api.openai.com/auth'] ?? null;
  return normalizeOptionalString(auth?.chatgpt_account_id);
}

export function extractChatGptOrganizationIdFromAccessToken(accessToken) {
  const payload = decodeJwtPayload(accessToken);
  const auth = payload?.['https://api.openai.com/auth'] ?? null;
  return (
    normalizeOptionalString(auth?.organization_id) ||
    normalizeOptionalString(auth?.chatgpt_organization_id) ||
    normalizeOptionalString(auth?.chatgpt_org_id) ||
    normalizeOptionalString(auth?.org_id)
  );
}

export function isTokenExpired(accessToken) {
  const payload = decodeJwtPayload(accessToken);
  const exp = typeof payload?.exp === 'number' ? payload.exp : null;
  if (!exp) {
    return true;
  }
  const now = Math.floor(Date.now() / 1000);
  return exp < now + 60;
}
