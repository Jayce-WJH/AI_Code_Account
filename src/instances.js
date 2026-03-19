import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

import {
  getCodexExecutable,
  getManagedCodexHome,
  getManagedInstanceRoot,
  getRuntimeLayout,
} from './constants.js';
import {
  getQuotaFloor,
  listAccounts,
  prepareAccountForInjection,
  resolveAccount,
  setCurrentAccountId,
  touchAccountLastUsed,
  writeAuthFileToDir,
} from './accounts.js';
import { ensureDir, readJson, writeJson } from './json.js';
import { refreshAllQuotas, refreshAccountQuota } from './quota.js';
import { normalizeOptionalString } from './jwt.js';
import { ensureCodexCliAvailable } from './codex-cli.js';

function newInstanceStore() {
  return {
    version: 1,
    instances: [],
  };
}

function slugifyName(name) {
  const value = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!value) {
    throw new Error('实例名不能为空');
  }
  return value;
}

function generateInstanceName() {
  return `instance-${randomUUID().slice(0, 8)}`;
}

function normalizeMode(mode) {
  const value = String(mode || '').trim().toLowerCase();
  if (value !== 'manual' && value !== 'auto') {
    throw new Error('策略模式必须是 manual 或 auto');
  }
  return value;
}

function normalizeThreshold(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100) {
    throw new Error('threshold 必须是 0-100 的数字');
  }
  return Math.round(number);
}

function normalizeRefreshSeconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 5) {
    throw new Error('refresh-seconds 必须是不小于 5 的数字');
  }
  return Math.round(number);
}

async function updateInstance(instanceId, updater) {
  const store = await loadInstanceStore();
  const index = store.instances.findIndex((item) => item.id === instanceId);
  if (index < 0) {
    throw new Error(`实例不存在: ${instanceId}`);
  }
  const next = updater({ ...store.instances[index] });
  store.instances[index] = next;
  await saveInstanceStore(store);
  return next;
}

function ensureAccountNotBound(store, targetInstanceId, accountId) {
  const other = store.instances.find(
    (item) => item.id !== targetInstanceId && item.bind_account_id === accountId,
  );
  if (other) {
    throw new Error(`账号已绑定到其他实例: ${other.name}`);
  }
}

function pickBestAutoSwitchAccount(instance, accounts) {
  const threshold = normalizeThreshold(instance.threshold_percent ?? 5);
  const candidates = accounts
    .filter((account) => account.id !== instance.bind_account_id)
    .filter((account) => (account.auth_mode || '').toLowerCase() !== 'apikey')
    .filter((account) => {
      const floor = getQuotaFloor(account);
      return floor != null && floor > threshold;
    })
    .sort((left, right) => {
      const leftFloor = getQuotaFloor(left) ?? -1;
      const rightFloor = getQuotaFloor(right) ?? -1;
      if (leftFloor !== rightFloor) {
        return rightFloor - leftFloor;
      }
      return (left.last_used || 0) - (right.last_used || 0);
    });

  return candidates[0] ?? null;
}

export async function loadInstanceStore() {
  const store = await readJson(getRuntimeLayout().instanceStorePath, newInstanceStore());
  if (!store || typeof store !== 'object' || !Array.isArray(store.instances)) {
    return newInstanceStore();
  }
  return {
    version: 1,
    instances: store.instances,
  };
}

export async function saveInstanceStore(store) {
  await writeJson(getRuntimeLayout().instanceStorePath, store);
}

export async function listInstances() {
  const store = await loadInstanceStore();
  return [...store.instances].sort((left, right) => left.name.localeCompare(right.name));
}

export async function resolveInstance(instanceRef) {
  const normalized = normalizeOptionalString(instanceRef);
  if (!normalized) {
    throw new Error('实例标识不能为空');
  }

  const instances = await listInstances();
  const direct = instances.find((item) => item.id === normalized);
  if (direct) {
    return direct;
  }

  const byName = instances.filter(
    (item) =>
      item.name.toLowerCase() === normalized.toLowerCase() ||
      item.slug.toLowerCase() === normalized.toLowerCase(),
  );

  if (byName.length === 1) {
    return byName[0];
  }
  if (byName.length > 1) {
    throw new Error(`实例命中多个记录，请改用实例 id: ${normalized}`);
  }

  throw new Error(`实例不存在: ${normalized}`);
}

export async function createInstance(name, options = {}) {
  const store = await loadInstanceStore();
  const normalizedName = String(name || '').trim() || generateInstanceName();
  const slug = slugifyName(normalizedName);
  if (store.instances.some((item) => item.slug === slug || item.name.toLowerCase() === normalizedName.toLowerCase())) {
    throw new Error(`实例已存在: ${normalizedName}`);
  }

  const rootDir = getManagedInstanceRoot(slug);
  const codexHome = getManagedCodexHome(slug);
  await ensureDir(rootDir);
  await ensureDir(codexHome);

  const instance = {
    id: `instance_${randomUUID()}`,
    name: normalizedName,
    slug,
    codex_home: codexHome,
    bind_account_id: null,
    switch_mode: normalizeMode(options.mode ?? 'manual'),
    threshold_percent: normalizeThreshold(options.threshold ?? 5),
    last_pid: null,
    created_at: Date.now(),
    last_started_at: null,
  };

  store.instances.push(instance);
  await saveInstanceStore(store);

  if (options.accountRef) {
    return bindInstance(instance.id, options.accountRef, { inject: true });
  }

  return { instance, account: null };
}

export async function bindInstance(instanceRef, accountRef, options = {}) {
  const store = await loadInstanceStore();
  const instance = await resolveInstance(instanceRef);
  const account = await resolveAccount(accountRef);

  ensureAccountNotBound(store, instance.id, account.id);

  const updated = await updateInstance(instance.id, (current) => ({
    ...current,
    bind_account_id: account.id,
  }));

  let injectedPath = null;
  if (options.inject) {
    const prepared = await prepareAccountForInjection(account.id);
    injectedPath = await writeAuthFileToDir(updated.codex_home, prepared);
    await touchAccountLastUsed(prepared.id);
    await setCurrentAccountId(prepared.id);
  }

  return {
    instance: updated,
    account,
    injectedPath,
  };
}

export async function switchInstance(instanceRef, accountRef) {
  return bindInstance(instanceRef, accountRef, { inject: true });
}

export async function setInstancePolicy(instanceRef, options) {
  const instance = await resolveInstance(instanceRef);
  const updated = await updateInstance(instance.id, (current) => ({
    ...current,
    switch_mode: options.mode ? normalizeMode(options.mode) : current.switch_mode,
    threshold_percent:
      options.threshold != null ? normalizeThreshold(options.threshold) : current.threshold_percent,
  }));
  return updated;
}

export async function ensureInstanceReady(instanceRef) {
  let instance = await resolveInstance(instanceRef);
  if (!instance.bind_account_id) {
    throw new Error(`实例未绑定账号: ${instance.name}`);
  }

  let selectedAccount = await resolveAccount(instance.bind_account_id);
  let autoSwitchedFrom = null;

  if ((instance.switch_mode || 'manual') === 'auto') {
    await refreshAllQuotas();
    selectedAccount = await resolveAccount(instance.bind_account_id);
    const currentFloor = getQuotaFloor(selectedAccount);
    if (currentFloor != null && currentFloor < normalizeThreshold(instance.threshold_percent ?? 5)) {
      const accounts = await listAccounts();
      const store = await loadInstanceStore();
      const available = accounts.filter((account) => {
        const occupied = store.instances.find(
          (item) => item.id !== instance.id && item.bind_account_id === account.id,
        );
        return !occupied;
      });
      const candidate = pickBestAutoSwitchAccount(instance, available);
      if (candidate) {
        autoSwitchedFrom = selectedAccount;
        const switched = await switchInstance(instance.id, candidate.id);
        instance = switched.instance;
        selectedAccount = await resolveAccount(candidate.id);
      }
    }
  } else if ((selectedAccount.auth_mode || '').toLowerCase() !== 'apikey') {
    try {
      await refreshAccountQuota(selectedAccount.id);
      selectedAccount = await resolveAccount(selectedAccount.id);
    } catch {
      selectedAccount = await resolveAccount(selectedAccount.id);
    }
  }

  const prepared = await prepareAccountForInjection(selectedAccount.id);
  await writeAuthFileToDir(instance.codex_home, prepared);
  await touchAccountLastUsed(prepared.id);
  await setCurrentAccountId(prepared.id);
  return {
    instance,
    account: prepared,
    autoSwitchedFrom,
  };
}

export async function runInstance(instanceRef, codexArgs = []) {
  ensureCodexCliAvailable();
  const ready = await ensureInstanceReady(instanceRef);
  const instance = ready.instance;

  const child = spawn(getCodexExecutable(), codexArgs, {
    stdio: 'inherit',
    env: {
      ...process.env,
      CODEX_HOME: instance.codex_home,
    },
  });

  await updateInstance(instance.id, (current) => ({
    ...current,
    last_pid: child.pid ?? null,
    last_started_at: Date.now(),
  }));

  return await new Promise((resolve, reject) => {
    child.once('error', async (error) => {
      await updateInstance(instance.id, (current) => ({
        ...current,
        last_pid: null,
      }));
      reject(error);
    });

    child.once('exit', async (code, signal) => {
      await updateInstance(instance.id, (current) => ({
        ...current,
        last_pid: null,
      }));
      resolve({
        code: code ?? null,
        signal: signal ?? null,
        instance,
        account: ready.account,
        autoSwitchedFrom: ready.autoSwitchedFrom,
      });
    });
  });
}

export async function runManagedInstance(instanceRef, codexArgs = [], options = {}) {
  ensureCodexCliAvailable();
  const refreshSeconds = normalizeRefreshSeconds(options.refreshSeconds ?? 60);
  let requestedStop = false;
  let activeChild = null;

  const stopChild = () => {
    requestedStop = true;
    if (activeChild && !activeChild.killed) {
      activeChild.kill('SIGTERM');
    }
  };

  const onSigint = () => stopChild();
  const onSigterm = () => stopChild();
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    for (;;) {
      const ready = await ensureInstanceReady(instanceRef);
      const instance = ready.instance;
      let restartForSwitch = false;
      let checkInFlight = false;

      const child = spawn(getCodexExecutable(), codexArgs, {
        stdio: 'inherit',
        env: {
          ...process.env,
          CODEX_HOME: instance.codex_home,
        },
      });
      activeChild = child;

      await updateInstance(instance.id, (current) => ({
        ...current,
        last_pid: child.pid ?? null,
        last_started_at: Date.now(),
      }));

      const interval = setInterval(async () => {
        if (requestedStop || restartForSwitch || checkInFlight) {
          return;
        }

        checkInFlight = true;
        try {
          const currentInstance = await resolveInstance(instance.id);
          if (!currentInstance.bind_account_id) {
            return;
          }

          const currentAccount = await resolveAccount(currentInstance.bind_account_id);
          if ((currentAccount.auth_mode || '').toLowerCase() === 'apikey') {
            return;
          }

          try {
            await refreshAccountQuota(currentAccount.id);
          } catch {
            return;
          }

          const refreshedInstance = await resolveInstance(instance.id);
          const refreshedAccount = await resolveAccount(refreshedInstance.bind_account_id);
          if ((refreshedInstance.switch_mode || 'manual') !== 'auto') {
            return;
          }

          const currentFloor = getQuotaFloor(refreshedAccount);
          const threshold = normalizeThreshold(refreshedInstance.threshold_percent ?? 5);
          if (currentFloor == null || currentFloor >= threshold) {
            return;
          }

          const accounts = await listAccounts();
          const store = await loadInstanceStore();
          const available = accounts.filter((account) => {
            if (account.id === refreshedAccount.id) {
              return false;
            }
            if ((account.auth_mode || '').toLowerCase() === 'apikey') {
              return false;
            }
            const occupied = store.instances.find(
              (item) => item.id !== refreshedInstance.id && item.bind_account_id === account.id,
            );
            return !occupied;
          });

          const candidate = pickBestAutoSwitchAccount(refreshedInstance, available);
          if (!candidate) {
            return;
          }

          await switchInstance(refreshedInstance.id, candidate.id);
          restartForSwitch = true;
          if (!child.killed) {
            child.kill('SIGTERM');
          }
        } finally {
          checkInFlight = false;
        }
      }, refreshSeconds * 1000);
      interval.unref();

      const exitResult = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      }).finally(async () => {
        clearInterval(interval);
        activeChild = null;
        await updateInstance(instance.id, (current) => ({
          ...current,
          last_pid: null,
        }));
      });

      if (requestedStop) {
        return {
          ...exitResult,
          managed: true,
          restarted: false,
        };
      }

      if (restartForSwitch) {
        continue;
      }

      return {
        ...exitResult,
        managed: true,
        restarted: false,
      };
    }
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}
