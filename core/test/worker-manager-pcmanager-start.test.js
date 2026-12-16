const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-worker-start-'));
process.env.FARM_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createDataProvider } = require('../src/runtime/data-provider');
const { createScheduler } = require('../src/services/scheduler');
const { createLoginRecovery } = require('../src/services/login-recovery');
const store = require('../src/models/store');

function harness(t, reconnect = {}, overrides = {}) {
  const workers = {};
  const requests = new Map();
  const accounts = [];
  const scheduler = createScheduler('worker_manager');
  scheduler.clearAll();
  t.after(() => scheduler.clearAll());
  const config = { autoReconnect: false, ...reconnect };
  t.mock.method(store, 'getAccounts', () => ({ accounts }));
  t.mock.method(store, 'getUserWxConfig', () => config);
  const envBefore = { url: process.env.PCMANAGER_API_URL, key: process.env.PCMANAGER_API_TOKEN };
  process.env.PCMANAGER_API_URL = 'http://pcmanager.test';
  process.env.PCMANAGER_API_TOKEN = 'test-token';
  t.after(() => {
    if (envBefore.url === undefined) delete process.env.PCMANAGER_API_URL;
    else process.env.PCMANAGER_API_URL = envBefore.url;
    if (envBefore.key === undefined) delete process.env.PCMANAGER_API_TOKEN;
    else process.env.PCMANAGER_API_TOKEN = envBefore.key;
  });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { ref } = JSON.parse(init.body);
    return new Promise(resolve => {
      requests.set(ref, () => resolve({ ok: true, status: 200, json: async () => ({ code: 0, data: { result: { code: `code-${ref}` } } }) }));
    });
  });
  const created = [];
  class FakeWorker extends EventEmitter {
    constructor(_path, options) {
      super();
      this.id = options.workerData.accountId;
      this.messages = [];
      created.push(this);
    }
    postMessage(message) {
      this.messages.push(message);
      if (message.type === 'stop') this.emit('exit', 0);
    }
    terminate() { this.emit('exit', 0); }
  }
  const manager = createWorkerManager({
    getAccountAccessRejection: () => null,
    WorkerThread: FakeWorker,
    resolveAccountProxy: async () => '',
    processRef: { pkg: false },
    workers,
    workerScriptPath: 'fake-worker',
    globalLogs: [],
    log() {}, addAccountLog() {}, normalizeStatusForPanel: value => value,
    addOrUpdateAccount(patch) { const account = accounts.find(a => a.id === patch.id); if (account) Object.assign(account, patch); },
    triggerOfflineReminder: async () => ({ ok: false, status: 'disabled' }),
    buildConfigSnapshotForAccount: id => ({ accountId: id, clientVersion: '1.15.0_qq', wxClientVersion: '1.16.0_wx' }),
    ...overrides,
  });
  return { manager, workers, created, requests, accounts, scheduler, config };
}

test('worker ranch blacklist messages persist only valid IDs in the current account and ignore a replaced worker', async t => {
  const h = harness(t); const saved = [];
  t.mock.method(store, 'addRanchFriendToBlacklist', (id, gid) => { saved.push([id, gid]); return true; });
  t.mock.method(store, 'addFriendToBlacklist', () => assert.fail('farm blacklist must be independent'));
  const account = { id: 'ranch-A', userId: 1001, name: 'fixture', platform: 'qq', autoStart: true };
  h.accounts.push(account);
  assert.equal(await h.manager.startWorker(account), true);
  const native = h.created[0];
  for (const gid of ['12', 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1]) native.emit('message', { type: 'ranch_friend_blacklist_add', gid });
  assert.deepEqual(saved, []);
  native.emit('message', { type: 'ranch_friend_blacklist_add', gid: 12 });
  assert.deepEqual(saved, [['ranch-A', 12]]);
  assert.equal(native.messages.at(-1).type, 'config_sync');
  h.workers[account.id] = { process: {} };
  native.emit('message', { type: 'ranch_friend_blacklist_add', gid: 13 });
  assert.deepEqual(saved, [['ranch-A', 12]]);
});

test('selected proxy reaches the worker and an unavailable proxy creates no direct worker', async (t) => {
  const h = harness(t, {}, { resolveAccountProxy: async account => {
    if (account.proxyProfileId !== 7) throw new Error('代理配置不可用');
    return 'http://fixture-proxy:8080';
  } });
  const good = { autoStart: true, userId: 1000, id: 'proxy-good', name: 'P', platform: 'qq', proxyMode: 'static', proxyProfileId: 7 };
  h.accounts.push(good);
  const bad = { ...good, id: 'proxy-failed', proxyProfileId: 8 }; h.accounts.push(bad);
  assert.equal(await h.manager.startWorker(good), true);
  assert.equal(h.created[0].messages[0].config.proxyURL, 'http://fixture-proxy:8080');
  assert.equal(await h.manager.startWorker(bad), false);
  assert.equal(h.created.length, 1);
  assert.equal(h.manager.getWorkerRuntime('proxy-failed').state, 'failed');
});

for (const change of ['missing', 'stopped', 'credentials']) {
  test(`worker startup rejects ${change} persisted state before refreshing credentials`, async t => {
    let refreshes = 0;
    const h = harness(t, {}, { refreshQqCode: async () => { refreshes++; return 'fixture-code'; } });
    const account = { id: '1', userId: 1001, platform: 'qq', autoStart: true, qqLoginProfile: 'fixture', code: 'old' };
    if (change !== 'missing') h.accounts.push({ ...account, ...(change === 'stopped' ? { autoStart: false } : { code: 'new' }) });
    assert.equal(await h.manager.startWorker(account, { automatic: true }), false);
    assert.equal(refreshes, 0);
    assert.equal(h.created.length, 0);
    assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  });
}

for (const change of ['stopped', 'deleting']) {
  test(`late startup refresh rechecks ${change} intent even without an explicit cancellation`, async t => {
    let finish;
    const h = harness(t, {}, { refreshQqCode: () => new Promise(resolve => { finish = resolve; }) });
    const account = { id: '1', userId: 1001, platform: 'qq', autoStart: true, qqLoginProfile: 'fixture' };
    h.accounts.push({ ...account });
    const pending = h.manager.startWorker(account, { automatic: true });
    if (change === 'stopped') h.accounts[0].autoStart = false;
    else h.accounts[0].deleting = true;
    finish('fixture-late-code');
    assert.equal(await pending, false);
    assert.equal(h.created.length, 0);
    assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  });
}

test('native QQ reconnection refreshes its own credentials with WX reconnect disabled and never calls PCManager', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const messages = []; const saved = []; let refreshes = 0; let pcmanagerCalls = 0;
  const h = harness(t, { autoReconnect: false }, {
    refreshQqCode: async () => { refreshes++; return `fixture_QQ_FRESH_CODE_1234567${  refreshes}`; },
    addOrUpdateAccount: patch => saved.push(patch),
    log: (_tag, message) => messages.push(message),
    addAccountLog: (_action, message) => messages.push(message),
  });
  t.mock.method(globalThis, 'fetch', async () => { pcmanagerCalls++; throw new Error('Must not call WX or PCManager'); });
  const account = { autoStart: true, id: 'qq-1', name: 'QQ', userId: 1001, platform: 'qq', loginType: 'manual', qqLoginProfile: 'fixture-profile', uin: '12345678', code: 'old' };
  h.accounts.push(account);
  assert.equal(await h.manager.startWorker(account), true);
  assert.equal(h.created[0].messages[0].config.code, 'fixture_QQ_FRESH_CODE_12345671');
  h.created[0].emit('message', { type: 'ws_error', code: 400, message: 1004 });
  assert.equal(h.manager.getWorkerRuntime('qq-1').state, 'reconnecting');
  t.mock.timers.tick(60000); await setImmediate();
  assert.equal(refreshes, 2); assert.equal(pcmanagerCalls, 0); assert.equal(saved.length, 2);
  assert.equal(h.created[1].messages[0].config.code, 'fixture_QQ_FRESH_CODE_12345672');
  assert(messages.some(message => message.includes('QQ 原生登录态重连')));
  assert(!messages.some(message => message.includes('电脑管家')));
});

test('legacy QQ does not reuse a stale Code through the enabled WX reconnect queue', async t => {
  const messages = [];
  const h = harness(t, { autoReconnect: true }, { log: (_tag, message) => messages.push(message), addAccountLog: (_action, message) => messages.push(message) });
  const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', loginType: 'manual', code: 'old' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  h.created[0].emit('message', { type: 'ws_reconnect_failed', reason: 'heartbeat_timeout' });
  assert.equal(h.scheduler.has('reconnect_attempt_qq-1'), false);
  assert(messages.some(message => message.includes('QQ 扫码更新一次')));
  assert(!messages.some(message => message.includes('电脑管家')));
});

test('stopping a QQ credential refresh cancels it without persisting or starting a worker', async t => {
  let finish; let signal; const saved = [];
  const h = harness(t, {}, { refreshQqCode: async (_account, options) => { signal = options.signal; return new Promise(resolve => { finish = resolve; }); }, addOrUpdateAccount: patch => saved.push(patch) });
  const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', qqLoginProfile: 'fixture-profile' }; h.accounts.push(account);
  const pending = h.manager.startWorker(account);
  h.manager.stopWorker('qq-1'); finish('fixture_QQ_CODE_12345678');
  assert.equal(await pending, false); assert.equal(signal.aborted, true);
  assert.equal(saved.length, 0); assert.equal(h.created.length, 0);
  assert.equal(h.scheduler.has('reconnect_attempt_qq-1'), false);
});

for (const change of ['profile', 'proxy', 'deleted']) {
  test(`QQ credential refresh cannot start an account changed during the request: ${change}`, async t => {
    let finish; const saved = [];
    const h = harness(t, {}, { refreshQqCode: () => new Promise(resolve => { finish = resolve; }), addOrUpdateAccount: patch => saved.push(patch) });
    const account = { autoStart: true, id: 'qq-1', userId: 1001, platform: 'qq', qqLoginProfile: 'old-profile', proxyMode: 'direct', uin: '12345678' };
    h.accounts.push({ ...account });
    const pending = h.manager.startWorker(account);
    if (change === 'profile') h.accounts[0].qqLoginProfile = 'new-profile';
    if (change === 'proxy') h.accounts[0].proxyMode = 'static';
    if (change === 'deleted') h.accounts.length = 0;
    finish('fixture_STALE_CODE_12345678');
    assert.equal(await pending, false);
    assert.deepEqual(saved, []);
    assert.equal(h.created.length, 0);
    assert.equal(h.scheduler.has('reconnect_attempt_qq-1'), false);
  });
}

test('new scan credentials replace a pending startup instead of sharing its stale result', async t => {
  let finish; let calls = 0;
  const h = harness(t, {}, { refreshQqCode: async () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', qqLoginProfile: 'old-profile', code: 'old' };
  h.accounts.push({ ...account });
  const old = h.manager.startWorker(account);
  Object.assign(h.accounts[0], { qqLoginProfile: 'new-profile', code: 'new-scan' });
  assert.equal(await h.manager.startWorker({ ...h.accounts[0] }, { skipQqRefresh: true }), true);
  finish('stale');
  assert.equal(await old, false);
  assert.equal(calls, 1);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].messages[0].config.code, 'new-scan');
});

test('QQ scan recovery removes an old rescan failure only after a confirmed game connection', async t => {
  const snapshots = [];
  const h = harness(t, {}, {
    refreshQqCode: async () => { throw Object.assign(new Error('scan required'), { kind: 'rescan' }); },
    onStatusSync: id => snapshots.push(h.manager.getWorkerRuntime(id)),
  });
  const account = { id: '1', userId: 1000, autoStart: true, platform: 'qq', qqLoginProfile: 'fixture', code: 'old' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  assert.equal(h.manager.getWorkerRuntime('1').login.kind, 'rescan');
  account.code = 'new-scan';
  assert.equal(await h.manager.startWorker(account, { skipQqRefresh: true }), true);
  assert.equal(h.manager.getWorkerRuntime('1').login.state, 'failed');
  h.created[0].emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  const runtime = h.manager.getWorkerRuntime('1');
  assert.equal(runtime.state, 'online');
  assert.equal(runtime.login, null);
  assert.equal(runtime.reconnect, null);
  assert.equal(snapshots[0].login, null, 'the emitted online snapshot is already consistent');
  h.created[0].emit('message', { type: 'status_sync', data: { connection: { connected: false } } });
  assert.equal(h.manager.getWorkerRuntime('1').login, null, 'a later disconnect cannot reveal the old rescan failure');
});

for (const platform of ['qq', 'wx']) {
  test(`${platform} server kicks keep automatic recovery enabled and refresh Code with isolated backoff`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const events = []; let refreshes = 0;
    const h = harness(t, { autoReconnect: true }, {
      refreshQqCode: async () => `fresh-${++refreshes}`,
      addAccountLog: action => events.push(action),
    });
    t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ code: 0, data: { result: { code: `fresh-${++refreshes}` } } }) }));
    const account = { id: '1', userId: 1000, autoStart: true, platform,
      ...(platform === 'qq' ? { qqLoginProfile: 'fixture' } : { loginType: 'pcmanager', pcmanagerRef: 'fixture' }) };
    const other = { id: '2', userId: 1001, autoStart: true, platform: 'wx', loginType: 'manual', code: 'other' };
    h.accounts.push(account, other);
    await h.manager.startWorker(account);
    await h.manager.startWorker(other);
    h.created[1].emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
    for (const [index, delay] of [60000, 300000, 600000, 600000].entries()) {
      const proc = h.workers['1'].process;
      proc.emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
      proc.emit('message', { type: 'account_kicked', reason: 'other login' });
      assert.equal(account.autoStart, true);
      const runtime = h.manager.getWorkerRuntime('1');
      assert.equal(runtime.state, 'reconnecting');
      assert.equal(runtime.reconnect.kind, 'kicked');
      assert.equal(runtime.reconnect.attempt, index + 1);
      assert.equal(runtime.reconnect.nextRetryAt - Date.now(), delay);
      t.mock.timers.tick(delay - 1); await setImmediate();
      assert.equal(refreshes, index + 1);
      t.mock.timers.tick(1); await setImmediate();
      assert.equal(refreshes, index + 2);
      assert.equal(h.workers['1'].process.messages[0].config.code, `fresh-${index + 2}`);
      assert.equal(h.manager.getWorkerRuntime('2').state, 'online');
    }
    assert(events.includes('kickout_reconnect'));
    assert(!events.includes('kickout_paused'));
  });
}

test('late network errors from a stopping kicked worker cannot replace its scheduled retry', async t => {
  const h = harness(t, { autoReconnect: true });
  const account = { id: '1', userId: 1000, autoStart: true, platform: 'wx', loginType: 'manual', code: 'fixture' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  const proc = h.created[0];
  proc.postMessage = message => proc.messages.push(message);
  proc.emit('message', { type: 'account_kicked', reason: 'unknown kick reason' });
  const plan = h.manager.getWorkerRuntime('1').reconnect;
  proc.emit('message', { type: 'ws_error', code: 400 });
  proc.emit('message', { type: 'ws_reconnect_failed', reason: 'closed' });
  assert.deepEqual(h.manager.getWorkerRuntime('1').reconnect, plan);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), true);
  proc.emit('exit', 0);
});

test('a replaced worker cannot clear the current login state or pause the replacement', async t => {
  const h = harness(t, { autoReconnect: true });
  const account = { id: '1', userId: 1000, autoStart: true, platform: 'wx', loginType: 'manual', code: 'fixture' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  const old = h.created[0];
  h.manager.stopWorker('1');
  await h.manager.startWorker(account);
  old.emit('message', { type: 'account_kicked', reason: 'stale kick' });
  old.emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  old.emit('error', new Error('old worker error'));
  old.emit('exit', 1);
  assert.equal(account.autoStart, true);
  assert.equal(h.manager.getWorkerRuntime('1').connected, false);
  assert.equal(h.manager.getWorkerRuntime('1').error, '');
  assert.equal(h.manager.getWorkerRuntime('1').reconnect, null);
});

for (const order of ['manual-first', 'startup-first']) {
  test(`manual PCManager refresh and automatic startup commit one shared result: ${order}`, async t => {
    const h = harness(t); let requests = 0; let finish;
    const account = { autoStart: true, userId: 1000, id: 'shared-pcmanager', platform: 'wx', loginType: 'pcmanager', pcmanagerRef: 'shared', code: 'old' };
    h.accounts.push(account);
    t.mock.method(globalThis, 'fetch', async () => { requests++; return new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ code: 0, data: { result: { code: 'shared-fresh' } } }) }); }); });
    const provider = createDataProvider({
      getAccountAccessRejection: () => null,
      workers: h.workers, globalLogs: [], accountLogs: [], getAccounts: () => ({ accounts: h.accounts }),
      store: { addOrUpdateAccount: patch => Object.assign(account, patch) },
      getWorkerRuntime: h.manager.getWorkerRuntime, refreshPcManagerCodeIfNeeded: h.manager.refreshPcManagerCodeIfNeeded,
      restartWorker: h.manager.restartWorker,
    });
    const tasks = [];
    if (order === 'manual-first') {
      tasks.push(provider.refreshAccountCode(account.id)); await setImmediate();
      tasks.push(h.manager.startWorker({ ...account }, { automatic: true }));
    } else {
      tasks.push(h.manager.startWorker({ ...account }, { automatic: true }));
      tasks.push(provider.refreshAccountCode(account.id)); await setImmediate();
    }
    finish(); const results = await Promise.all(tasks);
    assert.equal(results[order === 'manual-first' ? 0 : 1].ok, true);
    assert.equal(requests, 1); assert.equal(h.created.length, 1);
    assert.equal(account.code, 'shared-fresh');
    assert.equal(h.workers[account.id].process.messages[0].config.code, 'shared-fresh');
  });
}

test('repeating an accepted PCManager start preserves the in-flight credential request', async t => {
  const loginRecovery = createLoginRecovery();
  const h = harness(t, {}, { loginRecovery });
  const account = { id: 'repeat-start', userId: 1000, autoStart: true, platform: 'wx', loginType: 'pcmanager', pcmanagerRef: 'repeat', code: 'old' };
  h.accounts.push(account);
  const provider = createDataProvider({
    getAccountAccessRejection: () => null,
    workers: h.workers, globalLogs: [], accountLogs: [],
    getAccounts: () => ({ accounts: h.accounts.map(item => ({ ...item })) }),
    store: { addOrUpdateAccount: patch => Object.assign(account, patch) },
    getWorkerRuntime: h.manager.getWorkerRuntime,
    startWorker: h.manager.startWorker, restartWorker: h.manager.restartWorker,
    cancelCodeRefresh: id => loginRecovery.cancel(id),
    scheduleAutoCodeRefresh() {}, addAccountLog() {},
  });
  assert.equal(provider.startAccount(account.id), true);
  assert.equal(h.manager.getWorkerRuntime(account.id).state, 'starting');
  assert.equal(provider.startAccount(account.id), true);
  assert.equal(loginRecovery.getState(account.id).state, 'requesting');
  h.requests.get('repeat')();
  await setImmediate();
  assert.equal(h.created.length, 1);
  h.created[0].emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  assert.equal(h.manager.getWorkerRuntime(account.id).state, 'online');
});

for (const change of ['stop', 'deleted', 'proxy', 'code']) {
  test(`worker restart cannot resurrect a changed account after ${change}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = harness(t);
    const account = { autoStart: true, userId: 1000, id: 'restart-1', platform: 'qq', code: 'old' };
    h.accounts.push({ ...account });
    assert.equal(await h.manager.startWorker(account), true);
    const process = h.created[0];
    process.postMessage = message => process.messages.push(message);
    const restarting = h.manager.restartWorker({ ...account });
    if (change === 'stop') h.manager.stopWorker(account.id);
    if (change === 'deleted') h.accounts.length = 0;
    if (change === 'proxy') h.accounts[0].proxyMode = 'static';
    if (change === 'code') h.accounts[0].code = 'new';
    process.emit('exit', 0); await restarting;
    t.mock.timers.tick(2000); await setImmediate();
    assert.equal(h.created.length, 1);
    assert.equal(h.workers[account.id], undefined);
  });
}

test('restart waits for confirmed exit before starting its replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t);
  const account = { autoStart: true, userId: 1000, id: 'restart-timeout', platform: 'qq', code: 'old' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  h.created[0].postMessage = message => h.created[0].messages.push(message);
  const restarting = h.manager.restartWorker({ ...account });
  assert.equal(h.created.length, 1);
  h.created[0].emit('exit', 0); await restarting;
  t.mock.timers.tick(2000); await setImmediate();
  assert.equal(h.created.length, 2);
  assert.equal(h.workers[account.id].process, h.created[1]);
});

test('user cleanup waits for a thread exit even without child-process exitCode fields', async t => {
  const h = harness(t);
  const account = { autoStart: true, userId: 1000, id: 'delete-thread', platform: 'qq', code: 'fixture' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  const worker = h.created[0];
  assert.equal(worker.exitCode, undefined);
  worker.postMessage = message => worker.messages.push(message);
  let stopped = false;
  const operation = h.manager.stopWorkerAndWait(account.id).then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  assert.equal(worker.messages.at(-1).type, 'stop');
  worker.emit('exit', 0);
  await operation;
  assert.equal(stopped, true);
  assert.equal(h.workers[account.id], undefined);
});

test('a force-kill timeout retains the worker so a deletion retry still waits for its real exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t); const account = { id: '1', userId: 1001, platform: 'qq', autoStart: true }; h.accounts.push(account);
  await h.manager.startWorker(account); const worker = h.created[0];
  worker.postMessage = message => worker.messages.push(message); worker.terminate = () => {};
  const first = h.manager.stopWorkerAndWait(account.id);
  await assert.rejects(h.manager.callWorkerApi(account.id, 'doFarmOp', 'harvest'), /正在停止/);
  const failure = assert.rejects(first, /停止超时/);
  t.mock.timers.tick(7000); await failure;
  assert.equal(h.workers[account.id].process, worker);
  let completed = false; const retry = h.manager.stopWorkerAndWait(account.id).then(() => { completed = true; });
  await setImmediate(); assert.equal(completed, false);
  assert.doesNotThrow(() => worker.emit('message', { type: 'status_sync', data: { status: { name: 'late-name', uin: '12345678' } } }));
  assert.equal(account.nick, undefined);
  worker.emit('exit', 0); await retry; assert.equal(completed, true);
});

test('broken stop IPC still waits for forced termination and confirmed exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t); const account = { id: '1', userId: 1001, platform: 'qq', autoStart: true }; h.accounts.push(account);
  await h.manager.startWorker(account); const worker = h.created[0];
  worker.postMessage = () => { throw new Error('fixture IPC closed'); };
  let completed = false;
  const stopped = h.manager.stopWorkerAndWait(account.id).then(() => { completed = true; });
  const settled = Promise.allSettled([stopped]);
  assert.equal(h.scheduler.has('force_kill_1'), true);
  assert.equal(completed, false);
  t.mock.timers.tick(1000);
  assert.deepEqual((await settled).map(result => result.status), ['fulfilled']);
  assert.equal(completed, true);
  assert.equal(h.workers[account.id], undefined);
});

test('temporary QQ credential failures keep retrying at 1, 5, 10 and then 10 minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); let calls = 0;
  const h = harness(t, { autoReconnect: false }, { refreshQqCode: async () => { calls++; throw new Error('temporary failure'); } });
  const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', qqLoginProfile: 'fixture-profile' }; h.accounts.push(account);
  await h.manager.startWorker(account);
  for (const [index, delay] of [60000, 300000, 600000, 600000, 600000].entries()) {
    const plan = h.manager.getWorkerRuntime('qq-1').reconnect;
    assert.equal(plan.nextRetryAt - Date.now(), delay);
    assert.equal(plan.attempt, index + 1);
    t.mock.timers.tick(delay); await setImmediate();
  }
  assert.equal(calls, 6); assert.equal(h.created.length, 0);
  assert.equal(h.manager.getWorkerRuntime('qq-1').reconnect.state, 'scheduled');
});

for (const kind of ['rescan', 'configuration']) {
  test(`QQ ${kind} stops without consuming automatic attempts`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] }); let calls = 0;
    const h = harness(t, {}, { refreshQqCode: async () => { calls++; throw Object.assign(new Error('requires user action'), { kind }); } });
    const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', qqLoginProfile: 'fixture-profile' }; h.accounts.push(account);
    await h.manager.startWorker(account);
    assert.equal(h.manager.getWorkerRuntime(account.id).reconnect.state, kind === 'rescan' ? 'needs_rescan' : 'blocked');
    assert.equal(h.scheduler.has('reconnect_attempt_qq-1'), false);
    t.mock.timers.tick(600000); await setImmediate(); assert.equal(calls, 1);
  });
}

test('busy QQ service uses the same bounded delay and a manual stop cancels further retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); let calls = 0;
  const h = harness(t, {}, { refreshQqCode: async () => { calls++; throw Object.assign(new Error('busy'), { status: 429 }); } });
  const account = { autoStart: true, userId: 1000, id: 'qq-1', platform: 'qq', qqLoginProfile: 'fixture-profile' }; h.accounts.push(account);
  await h.manager.startWorker(account);
  for (const delay of [60000, 300000, 600000, 600000]) { t.mock.timers.tick(delay); await setImmediate(); }
  assert.equal(calls, 5);
  assert.equal(h.manager.getWorkerRuntime(account.id).reconnect.kind, 'busy');
  h.manager.stopWorker(account.id);
  t.mock.timers.tick(600000); await setImmediate();
  assert.equal(calls, 5);
  assert.equal(h.scheduler.has('reconnect_attempt_qq-1'), false);
});

test('PCManager explicit rescan response stops retries and never calls the credential watcher', async t => {
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', loginType: 'pcmanager', pcmanagerRef: 'wx-a' }; h.accounts.push(account);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 409, json: async () => ({ code: 409, msg: 're-scan required' }) }));
  await h.manager.startWorker(account);
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.state, 'needs_rescan');
  assert.equal(h.scheduler.has('credential_recovery'), false);
});

test('stopping a PCManager request aborts the actual upstream signal', async t => {
  const h = harness(t); let signal;
  const account = { autoStart: true, userId: 1000, id: '1', loginType: 'pcmanager', pcmanagerRef: 'wx-a' }; h.accounts.push(account);
  t.mock.method(globalThis, 'fetch', async (_url, options) => { signal = options.signal; return new Promise(() => {}); });
  const pending = h.manager.startWorker(account);
  h.manager.stopWorker('1');
  assert.equal(signal.aborted, true); assert.equal(await pending, false);
  assert.equal(h.created.length, 0);
});

for (const change of ['deleted', 'identity', 'proxy', 'code']) {
  test(`PCManager startup ignores a late credential after ${change}`, async t => {
    const h = harness(t);
    const account = { autoStart: true, userId: 1000, id: '1', loginType: 'pcmanager', pcmanagerRef: 'wx-a', code: 'old' }; h.accounts.push({ ...account });
    const pending = h.manager.startWorker(account);
    if (change === 'deleted') h.accounts.length = 0;
    if (change === 'identity') h.accounts[0].pcmanagerRef = 'wx-b';
    if (change === 'proxy') h.accounts[0].proxyProfileId = 7;
    if (change === 'code') h.accounts[0].code = 'manual-new-code';
    h.requests.get('wx-a')();
    assert.equal(await pending, false); assert.equal(h.created.length, 0);
    if (change !== 'deleted') assert.notEqual(h.accounts[0].code, 'code-wx-a');
  });
}

test('concurrent starts of one PCManager account create only one worker', async (t) => {
  const h = harness(t);
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', platform: 'wx', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  const first = h.manager.startWorker(account);
  const second = h.manager.startWorker({ ...account });
  assert.equal(h.manager.getWorkerRuntime('1').state, 'starting');
  assert.equal(h.manager.getWorkerRuntime('1').connected, false);
  assert.equal(h.requests.size, 1);
  h.requests.get('wx-a')();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].messages[0].config.code, 'code-wx-a');
  assert.equal(h.created[0].messages[0].config.platform, 'wx');
  assert.equal(h.created[0].messages[0].config.clientVersion, '1.15.0_qq');
  assert.equal(h.created[0].messages[0].config.wxClientVersion, '1.16.0_wx');
  assert.equal(h.created[0].messages[0].config.platform, 'wx');
  assert.equal(h.manager.getWorkerRuntime('1').state, 'starting');
  h.workers['1'].status = { connection: { connected: true } };
  assert.equal(h.manager.getWorkerRuntime('1').state, 'online');
});

test('runtime friend state is persisted by the parent before syncing it back to the worker', async t => {
  const h = harness(t);
  const writes = [];
  t.mock.method(store, 'applyConfigSnapshot', (patch, options) => writes.push({ patch, options }));
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'fixture', loginType: 'manual', code: 'fixture' });
  await h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'fixture', loginType: 'manual', code: 'fixture' });
  const worker = h.created[0];
  worker.emit('message', { type: 'automation_patch', patch: { friendHelpExpExhausted: true } });
  assert.deepEqual(writes, [{ patch: { friendHelpExpExhausted: true }, options: { accountId: '1' } }]);
  assert.equal(worker.messages.at(-1).type, 'config_sync');
});

test('known friend updates reach the parent and failed storage writes do not crash it', async t => {
  const h = harness(t);
  const writes = [];
  t.mock.method(store, 'setKnownFriendGids', (id, gids) => writes.push({ id, gids }));
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'fixture', loginType: 'manual', code: 'fixture' });
  await h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'fixture', loginType: 'manual', code: 'fixture' });
  const worker = h.created[0];
  worker.emit('message', { type: 'known_friend_gids_sync', gids: [101, 102] });
  assert.deepEqual(writes, [{ id: '1', gids: [101, 102] }]);
  t.mock.method(store, 'applyConfigSnapshot', () => { throw Object.assign(new Error('fixture storage failure'), { code: 'STORAGE_WRITE_FAILED' }); });
  const before = worker.messages.length;
  assert.doesNotThrow(() => worker.emit('message', { type: 'automation_patch', patch: { friendBadRetryDate: '2026-10-24' } }));
  assert.equal(worker.messages.length, before);
});

test('PCManager refresh failure is visible and never starts a worker with a stale code', async (t) => {
  const h = harness(t);
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => ({ code: 502, msg: 'proxy unavailable' }) }));
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a', code: 'stale' });
  const started = await h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a', code: 'stale' });
  assert.equal(started, false);
  assert.equal(h.created.length, 0);
  assert.equal(h.manager.getWorkerRuntime('1').state, 'failed');
  assert.match(h.manager.getWorkerRuntime('1').error, /proxy unavailable/);
  h.manager.stopWorker('1');
  assert.equal(h.manager.getWorkerRuntime('1').state, 'stopped');
});

test('two PCManager identities start independently and stopping A preserves B', async (t) => {
  const h = harness(t);
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  const first = h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  h.accounts.push({ autoStart: true, userId: 1000, id: '2', name: 'B', loginType: 'pcmanager', pcmanagerRef: 'wx-b' });
  const second = h.manager.startWorker({ autoStart: true, userId: 1000, id: '2', name: 'B', loginType: 'pcmanager', pcmanagerRef: 'wx-b' });
  h.requests.get('wx-b')();
  await second;
  assert.deepEqual(Object.keys(h.workers), ['2']);
  h.requests.get('wx-a')();
  await first;
  assert.equal(h.created.length, 2);
  h.manager.stopWorker('1');
  assert.deepEqual(Object.keys(h.workers), ['2']);
  assert.equal(h.workers['2'].process.messages[0].config.code, 'code-wx-b');
});

test('runtime diagnostics hide upstream proxy credentials and tokens', async (t) => {
  const h = harness(t);
  const message = 'proxy handshake failed at socks5://user:secret-pass@proxy.test:1080?key=secret-key Bearer secret-token refresh_token=secret-refresh';
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => ({ code: 502, msg: message }) }));
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  await h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  const runtime = h.manager.getWorkerRuntime('1');
  assert.equal(runtime.state, 'failed');
  assert.match(runtime.error, /proxy handshake failed/);
  assert.doesNotMatch(runtime.error, /secret-|user:|proxy\.test/);
});

test('stopping an account during code refresh cancels its pending startup', async (t) => {
  const h = harness(t);
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  const pending = h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' });
  h.manager.stopWorker('1');
  h.requests.get('wx-a')();
  assert.equal(await pending, false);
  assert.equal(h.created.length, 0);
  assert.deepEqual(Object.keys(h.workers), []);
});

test('PCManager startup refresh failures retry until a fresh code is obtained', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a', code: 'stale' };
  h.accounts.push(account);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const payload = ++calls < 3
      ? { code: 502, msg: 'refresh temporarily unavailable' }
      : { code: 0, data: { result: { code: 'fresh-code' } } };
    return { ok: payload.code === 0, status: payload.code === 0 ? 200 : 502, json: async () => payload };
  });

  const results = await Promise.all([h.manager.startWorker(account), h.manager.startWorker(account)]);
  assert.deepEqual(results, [false, false]);
  assert.equal(calls, 1);
  assert.equal(h.manager.getWorkerRuntime('1').state, 'reconnecting');
  assert.match(h.manager.getWorkerRuntime('1').error, /temporarily unavailable/);
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.attempt, 1);
  assert.equal(h.scheduler.getSnapshot().tasks.filter(task => task.name === 'reconnect_attempt_1').length, 1);

  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(h.created.length, 0);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), true);

  t.mock.timers.tick(300000);
  await setImmediate();
  assert.equal(calls, 3);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].messages[0].config.code, 'fresh-code');
  assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
});

test('persistent PCManager refresh failures continue fetching Code after the former third attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = harness(t, { autoReconnect: true }); let calls = 0;
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return { ok: false, status: 502, json: async () => ({ code: 502, msg: 'refresh failed' }) };
  });
  await h.manager.startWorker(account);
  for (const delay of [60000, 300000, 600000, 600000, 600000]) { t.mock.timers.tick(delay); await setImmediate(); }
  assert.equal(calls, 6);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), true);
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.attempt, 6);
  assert.equal(h.created.length, 0);
});

test('a disconnected worker retains its reason and scheduled retry instead of appearing stopped', async t => {
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'manual', code: 'fixture' };
  h.accounts.push(account);
  await h.manager.startWorker(account);
  h.created[0].emit('message', { type: 'ws_reconnect_failed', reason: 'heartbeat_timeout' });
  const runtime = h.manager.getWorkerRuntime('1');
  assert.equal(runtime.state, 'reconnecting');
  assert.match(runtime.error, /heartbeat_timeout/);
  assert.equal(runtime.reconnect.attempt, 1);
  assert.ok(runtime.reconnect.nextRetryAt > Date.now());
  h.manager.stopWorker('1');
  assert.equal(h.manager.getWorkerRuntime('1').state, 'stopped');
  assert.equal(h.manager.getWorkerRuntime('1').reconnect, null);
});

for (const change of ['disabled', 'deleted', 'autostart_off', 'credentials', 'access_revoked']) {
  test(`a scheduled retry respects ${change} without fetching Code or creating a worker`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let revoked = false;
    const h = harness(t, { autoReconnect: true }, { getAccountAccessRejection: () => revoked ? { error: 'expired' } : null });
    const account = { autoStart: true, userId: 1000, id: '1', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
    h.accounts.push(account); let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => { calls++; return { json: async () => ({ code: 502, msg: 'temporary' }) }; });
    await h.manager.startWorker(account);
    if (change === 'disabled') h.config.autoReconnect = false;
    if (change === 'deleted') h.accounts.length = 0;
    if (change === 'autostart_off') account.autoStart = false;
    if (change === 'credentials') account.pcmanagerRef = 'changed';
    if (change === 'access_revoked') revoked = true;
    t.mock.timers.tick(60000); await setImmediate();
    assert.equal(calls, 1);
    assert.equal(h.created.length, 0);
    assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  });
}

test('game connection timeout and unexpected process exit re-enter Code recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, { autoReconnect: true }); let calls = 0;
  const account = { autoStart: true, userId: 1000, id: '1', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: { result: { code: `fresh-${++calls}` } } }) }));
  await h.manager.startWorker(account);
  t.mock.timers.tick(90000); await setImmediate();
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.attempt, 1);
  t.mock.timers.tick(60000); await setImmediate();
  assert.equal(calls, 2);
  h.created[1].emit('exit', 1);
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.attempt, 2);
  t.mock.timers.tick(300000); await setImmediate();
  assert.equal(calls, 3);
  assert.equal(h.created[2].messages[0].config.code, 'fresh-3');
});

test('backoff resets only after ten uninterrupted minutes of confirmed game connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', platform: 'wx', code: 'fixture' };
  h.accounts.push(account); await h.manager.startWorker(account);
  h.created[0].emit('message', { type: 'account_kicked' });
  t.mock.timers.tick(60000); await setImmediate();
  const proc = h.created[1];
  proc.emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  t.mock.timers.tick(599999); await setImmediate();
  proc.emit('message', { type: 'status_sync', data: { connection: { connected: true } } });
  t.mock.timers.tick(1); await setImmediate();
  proc.emit('message', { type: 'account_kicked' });
  assert.equal(h.manager.getWorkerRuntime('1').reconnect.attempt, 1);
});

test('offline reminder history waits for delivery and never claims a skipped reminder was sent', async t => {
  let finish;
  const entries = [];
  const h = harness(t, {}, { triggerOfflineReminder: () => new Promise(resolve => { finish = resolve; }),
    addAccountLog: (...entry) => entries.push(entry) });
  h.accounts.push({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'manual', code: 'fixture' });
  await h.manager.startWorker({ autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'manual', code: 'fixture' });
  h.workers['1'].disconnectedSince = Date.now() - 61000;
  h.created[0].emit('message', { type: 'status_sync', data: { connection: { connected: false } } });
  assert.equal(entries.some(entry => entry[0] === 'offline_reminder'), false);
  finish({ ok: false, status: 'unconfigured' });
  await setImmediate();
  const reminder = entries.find(entry => entry[0] === 'offline_reminder');
  assert.match(reminder[1], /未配置/);
  assert.doesNotMatch(reminder[1], /已发送/);
});

test('stopping a failed account without a worker cancels its scheduled retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return { json: async () => ({ code: 502, msg: 'refresh failed' }) };
  });
  await h.manager.startWorker(account);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), true);
  h.manager.stopWorker('1');
  assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 1);
  assert.equal(h.manager.getWorkerRuntime('1').state, 'stopped');
});

test('offline auto deletion waits for the shared transaction and handles cleanup rejection', async t => {
  let rejectDeletion; let called = 0; const messages = [];
  const h = harness(t, {}, { getOfflineAutoDeleteMs: () => 1,
    deleteAccount: () => { called++; return new Promise((_resolve, reject) => { rejectDeletion = reject; }); },
    log: (_tag, message) => messages.push(message),
  });
  const account = { id: '1', userId: 1001, platform: 'qq', autoStart: true }; h.accounts.push(account);
  await h.manager.startWorker(account);
  const worker = h.created[0]; h.workers['1'].disconnectedSince = Date.now() - 100;
  worker.emit('message', { type: 'status_sync', data: { connection: { connected: false } } });
  await setImmediate(); assert.equal(called, 1);
  assert.equal(worker.messages.some(message => message.type === 'stop'), false, 'the transaction owns cancellation and confirmed exit');
  rejectDeletion(new Error('fixture cleanup failure')); await setImmediate();
  assert(messages.some(message => /删除离线账号失败/.test(message)));
  assert(!messages.some(message => /已自动删除/.test(message)));
});

test('stop during an automatic refresh prevents further startup and retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t, { autoReconnect: true });
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  t.mock.method(globalThis, 'fetch', async () => ({ json: async () => ({ code: 502, msg: 'refresh failed' }) }));
  await h.manager.startWorker(account);
  let finish;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { finish = resolve; }));
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(typeof finish, 'function');
  h.manager.stopWorker('1');
  finish({ json: async () => ({ code: 502, msg: 'refresh failed' }) });
  await setImmediate();
  assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  assert.equal(h.manager.getWorkerRuntime('1').state, 'stopped');
  assert.equal(h.created.length, 0);
});

test('disabled reconnect, deleted accounts and changed settings prevent automatic starts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness(t);
  const account = { autoStart: true, userId: 1000, id: '1', name: 'A', loginType: 'pcmanager', pcmanagerRef: 'wx-a' };
  h.accounts.push(account);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return { json: async () => ({ code: 502, msg: 'refresh failed' }) };
  });
  await h.manager.startWorker(account);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
  h.config.autoReconnect = true;
  await h.manager.startWorker(account);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), true);
  h.config.autoReconnect = false;
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 2);
  h.config.autoReconnect = true;
  await h.manager.startWorker(account);
  h.accounts.length = 0;
  t.mock.timers.tick(60000);
  await setImmediate();
  assert.equal(calls, 3);
  assert.equal(h.scheduler.has('reconnect_attempt_1'), false);
});

test('QQ native sessions survive farm reconnect and worker restart, and manual stop waits for the native client', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = []; let finishStop;
  const h = harness(t, {}, {
    refreshQqCode: async () => 'fixture_RESIDENT_FRESH_CODE',
    getQqSessionState: () => ({ state: 'online', connected: true }),
    stopQqSession: account => { stopped.push(account.id); return new Promise(resolve => { finishStop = resolve; }); },
  });
  const account = { autoStart: true, id: '1', userId: 1001, name: 'Q', platform: 'qq', uin: '12345678', qqLoginProfile: 'fixture' };
  h.accounts.push(account);
  assert.equal(await h.manager.startWorker(account), true);
  h.created[0].emit('message', { type: 'ws_reconnect_failed', reason: 'heartbeat_timeout' });
  assert.deepEqual(stopped, []);
  assert.deepEqual(h.manager.getWorkerRuntime('1').qqSession, { state: 'online', connected: true });
  t.mock.timers.tick(60000); await setImmediate();
  assert.equal(h.created.length, 2);
  await h.manager.restartWorker(account);
  assert.deepEqual(stopped, []);
  let done = false;
  const stop = h.manager.stopWorkerAndWait('1').then(() => { done = true; });
  await setImmediate();
  assert.deepEqual(stopped, ['1']); assert.equal(done, false);
  finishStop(); await stop;
  assert.equal(done, true);
});
