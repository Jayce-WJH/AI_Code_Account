import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';

function buildJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.signature`;
}

function buildTokens(email, accountId, organizationId) {
  const authData = {
    chatgpt_user_id: `user-${email}`,
    chatgpt_plan_type: 'PLUS',
    account_id: accountId,
    organization_id: organizationId,
  };

  return {
    id_token: buildJwt({
      email,
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': authData,
    }),
    access_token: buildJwt({
      exp: Math.floor(Date.now() / 1000) + 3600,
      'https://api.openai.com/auth': {
        chatgpt_account_id: accountId,
        organization_id: organizationId,
      },
    }),
    refresh_token: `refresh-${email}`,
  };
}

async function withTempHome(run) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codexmux-'));
  const previous = process.env.CODEXMUX_HOME;
  process.env.CODEXMUX_HOME = tempDir;
  try {
    await run(tempDir);
  } finally {
    if (previous == null) {
      delete process.env.CODEXMUX_HOME;
    } else {
      process.env.CODEXMUX_HOME = previous;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

test('imports sample local account json', async () => {
  const { importFromFile, listAccounts } = await import('../src/accounts.js');
  await withTempHome(async () => {
    const imported = await importFromFile(
      path.resolve('../codexmux-cli/local-data/codex_accounts_2026-03-18.json'),
    );
    assert.ok(imported.length >= 3);

    const accounts = await listAccounts();
    assert.equal(accounts.length, imported.length);
    assert.ok(accounts.some((item) => item.email === '2814559905@qq.com'));
  });
});

test('importFromJsonContent deduplicates duplicate oauth accounts', async () => {
  const { importFromJsonContent, listAccounts } = await import('../src/accounts.js');
  await withTempHome(async () => {
    const tokens = buildTokens('dup@example.com', 'acc-dup', 'org-dup');
    const payload = JSON.stringify([
      {
        email: 'dup@example.com',
        tokens,
      },
      {
        email: 'dup@example.com',
        tokens,
      },
    ]);

    const imported = await importFromJsonContent(payload);
    const accounts = await listAccounts();

    assert.equal(imported.length, 1);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].email, 'dup@example.com');
  });
});

test('importFromJsonContentDetailed skips masked oauth accounts', async () => {
  const { importFromJsonContentDetailed, listAccounts } = await import('../src/accounts.js');
  await withTempHome(async () => {
    const payload = JSON.stringify([
      {
        id: 'co***e2',
        email: 'wj***om',
        tokens: {
          id_token: 'ey***Cs',
          access_token: 'ey***N8',
          refresh_token: 'rt***NY',
        },
      },
    ]);

    await assert.rejects(
      () => importFromJsonContentDetailed(payload),
      /JSON 中未发现可导入账号，内容可能是脱敏后的无效 token/,
    );

    const accounts = await listAccounts();
    assert.equal(accounts.length, 0);
  });
});

test('creates instance, binds account, and writes auth.json', async () => {
  await withTempHome(async () => {
    const { upsertOAuthAccount } = await import('../src/accounts.js');
    const { createInstance, switchInstance } = await import('../src/instances.js');

    const account = await upsertOAuthAccount(buildTokens('demo@example.com', 'acc-demo', 'org-demo'));
    const created = await createInstance('demo');
    const switched = await switchInstance(created.instance.id, account.id);

    const authPath = path.join(switched.instance.codex_home, 'auth.json');
    const content = JSON.parse(await fs.readFile(authPath, 'utf8'));

    assert.equal(switched.instance.bind_account_id, account.id);
    assert.equal(content.tokens.account_id, 'acc-demo');
  });
});

test('creates instance with generated name when name is omitted', async () => {
  await withTempHome(async () => {
    const { createInstance } = await import('../src/instances.js');

    const created = await createInstance('');

    assert.match(created.instance.name, /^instance-[0-9a-f]{8}$/);
    assert.equal(created.instance.slug, created.instance.name);
  });
});

test('oauth start + finish saves account and quota rows', async () => {
  await withTempHome(async (tempDir) => {
    const originalFetch = global.fetch;
    const previousPort = process.env.CODEXMUX_OAUTH_PORT;
    process.env.CODEXMUX_OAUTH_PORT = '24555';
    const { CODEX_USAGE_URL, OAUTH_TOKEN_ENDPOINT } = await import('../src/constants.js');
    const { buildQuotaRows } = await import('../src/quota.js');
    const { loadAccount } = await import('../src/accounts.js');
    const { finishOAuthLogin, startOAuthLogin, submitCallbackUrl } = await import('../src/oauth.js');

    const tokens = buildTokens('oauth@example.com', 'acc-oauth', 'org-oauth');
    global.fetch = async (url) => {
      if (String(url) === OAUTH_TOKEN_ENDPOINT) {
        return new Response(
          JSON.stringify({
            id_token: tokens.id_token,
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
          }),
          { status: 200 },
        );
      }

      if (String(url) === CODEX_USAGE_URL) {
        return new Response(
          JSON.stringify({
            plan_type: 'PLUS',
            rate_limit: {
              primary_window: {
                used_percent: 20,
                limit_window_seconds: 18000,
                reset_after_seconds: 3600,
              },
              secondary_window: {
                used_percent: 10,
                limit_window_seconds: 604800,
                reset_after_seconds: 86400,
              },
            },
            code_review_rate_limit: {
              primary_window: {
                used_percent: 30,
                limit_window_seconds: 18000,
                reset_after_seconds: 7200,
              },
            },
          }),
          { status: 200 },
        );
      }

      throw new Error(`unexpected fetch: ${url}`);
    };

    try {
      const started = await startOAuthLogin({ spawnListener: false });
      const pending = JSON.parse(
        await fs.readFile(path.join(tempDir, 'oauth', 'pending.json'), 'utf8'),
      );
      await submitCallbackUrl(
        started.loginId,
        `${started.callbackUrl}?code=oauth-code&state=${pending.state}`,
      );

      const account = await finishOAuthLogin(started.loginId);
      const saved = await loadAccount(account.id);
      const rows = buildQuotaRows(saved);

      assert.equal(account.email, 'oauth@example.com');
      assert.equal(rows.length, 3);
      assert.deepEqual(
        rows.map((item) => item.label),
        ['5h', 'Weekly', 'Code Review'],
      );
    } finally {
      global.fetch = originalFetch;
      if (previousPort == null) {
        delete process.env.CODEXMUX_OAUTH_PORT;
      } else {
        process.env.CODEXMUX_OAUTH_PORT = previousPort;
      }
    }
  });
});

test('managed instance mode can launch and exit with overridden executable', async () => {
  await withTempHome(async () => {
    const previousBin = process.env.CODEXMUX_CODEX_BIN;
    process.env.CODEXMUX_CODEX_BIN = process.execPath;

    try {
      const { createInstance, runManagedInstance, switchInstance } = await import('../src/instances.js');
      const { upsertApiKeyAccount } = await import('../src/accounts.js');

      const account = await upsertApiKeyAccount('sk-test-demo');
      const created = await createInstance('managed-demo');
      await switchInstance(created.instance.id, account.id);

      const result = await runManagedInstance(created.instance.id, ['-e', 'process.exit(0)'], {
        refreshSeconds: 5,
      });

      assert.equal(result.code, 0);
      assert.equal(result.managed, true);
    } finally {
      if (previousBin == null) {
        delete process.env.CODEXMUX_CODEX_BIN;
      } else {
        process.env.CODEXMUX_CODEX_BIN = previousBin;
      }
    }
  });
});
