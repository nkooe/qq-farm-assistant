const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
function load(relative, mocks = {}, globals = {}, suffix = '') {
  const filename = path.resolve(__dirname, relative); const local = createRequire(filename); const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8') + suffix, {
    module, exports: module.exports, process, Buffer, setTimeout, clearTimeout, console, ...globals,
    require: key => Object.hasOwn(mocks, key) ? mocks[key] : local(key),
  }, { filename });
  return module.exports;
}
const plain = value => JSON.parse(JSON.stringify(value));

test('ranch blacklist validates IDs and persists separately from farm and other accounts', () => {
  const store = require('../src/models/store');
  store.applyConfigSnapshot({ friendBlacklist: [{ gid: 201, skipSteal: true, skipHelp: true, skipBad: true }] }, { accountId: 'blacklist-A' });
  store.setRanchFriendBlacklist('blacklist-A', [301, 301, 302]);
  assert.deepEqual(store.getRanchFriendBlacklist('blacklist-A'), [301, 302]);
  assert.deepEqual(store.getRanchFriendBlacklist('blacklist-B'), []);
  assert.equal(store.getFriendBlacklist('blacklist-A').includes(301), false);
  const returned = store.getConfigSnapshot('blacklist-A'); returned.ranchFriendBlacklist.push(999);
  assert.deepEqual(store.getRanchFriendBlacklist('blacklist-A'), [301, 302]);
  for (const bad of [null, ['301'], [0], [-1], [1.2], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1]])
    assert.throws(() => store.setRanchFriendBlacklist('blacklist-A', bad), { code: 'INVALID_CONFIG' });
  assert.deepEqual(store.getRanchFriendBlacklist('blacklist-A'), [301, 302]);
  assert.equal(store.addRanchFriendToBlacklist('blacklist-A', 301), false);
  assert.equal(store.addRanchFriendToBlacklist('blacklist-A', 303), true);
});

test('ranch blacklist HTTP endpoints reject other accounts and use idempotent target states', async () => {
  const { registerAdminFriendRoutes } = require('../src/controllers/admin-friend-routes');
  const routes = new Map(); const saved = new Map(); const broadcasts = [];
  let allowed = true; let reads = 0;
  registerAdminFriendRoutes({ app: { get: (key, run) => routes.set(`GET ${key}`, run), post: (key, run) => routes.set(`POST ${key}`, run) },
    getAccountIdFromRequest: req => req.account, canAccessAccount: () => allowed,
    store: { getRanchFriendBlacklist: id => { reads++; return saved.get(id) || []; }, setRanchFriendBlacklist: (id, gids) => { saved.set(id, gids); return gids; } },
    provider: { broadcastConfig: async id => broadcasts.push(id) }, sendProviderError: (_res, error) => { throw error; } });
  async function call(method, body) {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
    await routes.get(`${method} /api/ranch-friend-blacklist${method === 'POST' ? '/toggle' : ''}`)({ account: 'A', body }, res);
    return res;
  }
  allowed = false;
  assert.equal((await call('GET')).statusCode, 403);
  assert.equal((await call('POST', { gid: 9, blacklisted: true })).statusCode, 403);
  assert.equal(reads, 0); allowed = true;
  for (const body of [{ gid: '9', blacklisted: true }, { gid: 9 }, { gid: -1, blacklisted: false }])
    assert.equal((await call('POST', body)).statusCode, 400);
  await call('POST', { gid: 9, blacklisted: true });
  await call('POST', { gid: 9, blacklisted: true });
  assert.deepEqual(saved.get('A'), [9]); assert.equal(saved.has('B'), false);
  await call('POST', { gid: 9, blacklisted: false }); assert.deepEqual(saved.get('A'), []);
  assert.deepEqual(broadcasts, ['A', 'A', 'A']);
});

test('maturity planner handles deadline corrections, mature push duplicates, merged plots and protected crops', () => {
  let now = 1_000_000; let protectedCrop = false;
  const serverOffsetSec = 0;
  const { createMaturityPlanner } = load('../src/services/farm-maturity.js', {
    './farm-land-analyzer': { getCurrentPhase: phases => phases[0], isExplicitMaturePhase: phase => phase?.phase === 6 },
  });
  const planner = createMaturityPlanner({ now: () => now, serverNow: () => now / 1000 + serverOffsetSec, isProtected: () => protectedCrop });
  const growing = (id, at) => ({ id, unlocked: true, plant: { id: 1, season: 1, phases: [{ phase: 2, begin_time: 900 }, { phase: 6, begin_time: at / 1000 }] } });
  planner.observe([growing(1, now + 2000), { ...growing(2, now + 100), master_land_id: 1 }], true);
  assert.equal(planner.nextAt(), now + 2000);
  protectedCrop = true; assert.equal(planner.nextAt(), Infinity); protectedCrop = false;
  planner.observe([growing(1, now + 500)]); assert.equal(planner.nextAt(), now + 500);
  now += 500; planner.consumeDue(); assert.equal(planner.nextAt(), Infinity);
  planner.observe([growing(1, now)]); assert.equal(planner.nextAt(), now + 300);
  now += 301; planner.consumeDue(); planner.observe([growing(1, now - 301)]); assert.equal(planner.nextAt(), Infinity);
  const mature = { ...growing(1, now), plant: { id: 1, season: 1, phases: [{ phase: 6, begin_time: 900 }] } };
  assert.equal(planner.observe([mature], false, true), true);
  assert.equal(planner.observe([mature], false, true), false);
  assert.equal(planner.observe([{ ...mature, plant: { ...mature.plant, season: 2 } }], false, true), true);
  planner.reset(); assert.equal(planner.nextAt(), Infinity);
  assert.equal(planner.observe([mature], false, true), true);

  const skewed = createMaturityPlanner({ now: () => now, serverNow: () => now / 1000 + 5 });
  const skewedDeadline = { ...growing(2, now + 10_000), plant: { id: 2, season: 1, phases: [
    { phase: 2, begin_time: 900 }, { phase: 6, begin_time: now / 1000 + 10 },
  ] } };
  skewed.observe([skewedDeadline], true);
  assert.equal(skewed.nextAt(), now + 5000);

  const liveNow = Date.now();
  const liveServerNow = require('../src/utils/utils').getServerTimeSec();
  const livePlanner = createMaturityPlanner({ now: Date.now });
  livePlanner.observe([{
    id: 3,
    unlocked: true,
    plant: { id: 3, season: 1, phases: [
      { phase: 2, begin_time: liveServerNow - 30 },
      { phase: 6, begin_time: liveServerNow + 10 },
    ] },
  }], true);
  assert.ok(Math.abs(livePlanner.nextAt() - (liveNow + 10_000)) < 1000);
});

test('explicit maturity uses phase 6, phase 19 or phase_id 19 but never dead crops', () => {
  const { isExplicitMaturePhase, getCurrentPhase } = require('../src/services/farm-land-analyzer');
  const { PlantPhase } = require('../src/config/config');
  for (const info of [{ phase: 6 }, { phase: 19 }, { phase: 2, phase_id: 19 }]) {
    assert.equal(isExplicitMaturePhase(info), true);
    assert.equal(getCurrentPhase([{ ...info, begin_time: 1 }], false, '').phase, PlantPhase.MATURE);
  }
  assert.equal(isExplicitMaturePhase({ phase: PlantPhase.DEAD, phase_id: 19 }), false);
});

test('missing QQ summaries retry once after 30 minutes and reset on explicit refresh or disconnect', async () => {
  const proto = require('../src/utils/proto'); await proto.loadProto();
  const events = new EventEmitter(); const requests = [];
  let now = 1_000_000; let known = [1, 2, 3, 999]; let allowed = [1, 2];
  class Clock extends Date { static now() { return now; } }
  const api = load('../src/services/friend-api.js', {
    '../config/config': { CONFIG: { platform: 'qq' } },
    '../models/store': { getKnownFriendGids: () => known, getFriendBlacklist: () => [], applyConfigSnapshot: patch => { known = patch.knownFriendGids; } },
    '../utils/utils': { toNum: Number, toLong: Number, log() {}, logWarn() {}, randomDelay: async () => {}, isTransientNetworkError: () => false },
    '../utils/network': { networkEvents: events, getUserState: () => ({ gid: 999 }), getGatewayLoad: () => ({ oldestPendingAgeMs: 0 }), sendMsgAsync: async (_service, _method, body) => {
      const ids = proto.types.GetGameFriendsRequest.decode(body).gids.map(Number); requests.push(ids);
      return { body: proto.types.GetAllFriendsReply.encode({ game_friends: ids.filter(id => allowed.includes(id)).map(gid => ({ gid })) }).finish() };
    } },
  }, { Date: Clock });
  assert.equal((await api.getAllFriends()).partial, true); assert.deepEqual(requests[0], [1, 2, 3]);
  assert.equal(api.canScanFriend(3), false); assert.equal(api.canScanFriend(1), true);
  await api.getAllFriends(); assert.deepEqual(requests.at(-1), [1, 2]);
  now += 30 * 60_000; assert.equal(api.hasDueFriendSummary(), true);
  await api.getAllFriends(); assert.deepEqual(requests.at(-1), [1, 2, 3]);
  now += 60 * 60_000; assert.equal(api.hasDueFriendSummary(), false);
  await api.getAllFriends(); assert.deepEqual(requests.at(-1), [1, 2]);
  allowed.push(3); await api.getAllFriends(true); assert.equal(api.canScanFriend(3), true);
  allowed = [1]; await api.getAllFriends(true); assert.equal(api.canScanFriend(2), false);
  events.emit('disconnect'); assert.equal(api.canScanFriend(2), true);
  api.removeKnownFriendGid(2, 'fixture'); known.push(2);
  assert.equal(api.getEffectiveKnownQqFriendGids().includes(2), false, 'persisted GIDs never clear a cooldown');
});

test('friend errors require a relationship failure and do not remove friends for ordinary RPC errors', () => {
  const { isInvalidFriendAccessError } = require('../src/services/friend-api');
  for (const text of ['friend interaction quota exceeded', '奖励不存在', '植物无效', '物品已经删除', '关系查询忙，请稍后重试']) {
    assert.equal(isInvalidFriendAccessError(Object.assign(new Error(text), { code: 1005001 })), false, text);
  }
  assert.equal(isInvalidFriendAccessError({ code: 1001048, errorMessage: 'not your friend' }), true);
  assert.equal(isInvalidFriendAccessError(new Error('code=1002002 不是好友无法拜访')), true);
  assert.equal(isInvalidFriendAccessError(new Error('code=1003001 用户不存在')), true);
  assert.equal(isInvalidFriendAccessError(new Error('code=1003001 用户不存在'), true), false);
  assert.equal(isInvalidFriendAccessError(new Error('not friend request timeout')), false);
});

function productionHarness(reply) {
  const writes = []; const stats = []; let leaves = 0; let snapshot = 0;
  const ranches = [{ ranch_inst_id: 10, husbandry_type: 1, shelves: [], hazards: [], animals: [
    { ranch_inst_id: 10, animal_inst_id: 7, can_deliver: true },
    { ranch_inst_id: 10, animal_inst_id: 8, can_deliver: false },
  ] }];
  const api = load('../src/modern/services/ranch/friends.js', {
    './transport': { inScene: run => run(), rpc: async (route, input) => {
      if (route === 'enterFriend') return { basic: { gid: input.host_gid }, homestead_cells: { facilities: [] } };
      if (route === 'leaveFriend') { leaves++; return {}; }
      if (route === 'animals') { snapshot++; return { ranches }; }
      assert.equal(route, 'produce'); writes.push(plain(input)); return reply;
    } },
    '../../utils/network': { getUserState: () => ({ gid: 999 }), getWs: () => 'session' },
    '../stats': { recordOperation: (...args) => stats.push(args) },
    './state': {},
    './operation-state': { forCurrentAccount: () => ({ spend: (_plan, run) => run() }) },
  });
  return { api, writes, stats, ranches, leaves: () => leaves, snapshot: () => snapshot };
}
const produced = id => ({ facility_inst_id: 10, kind: 1, target_id: id, costs: [], rewards: [] });
test('friend production confirms known animals without interactive quotas and reports real completed counts', async () => {
  const h = productionHarness({ op_results: [produced(7)] });
  const result = await h.api.interact('produceFriend', { hostGid: '200', direct: true });
  assert.equal(result.status, 'confirmed'); assert.equal(result.completed, 1);
  assert.deepEqual(h.writes, [{ host_gid: '200', targets: [] }]);
  assert.deepEqual(h.stats, [['helpFarming', 1, 'ranch']]); assert.equal(h.leaves(), 1);
});
for (const kind of ['other-animal', 'other-ranch', 'duplicate', 'unexpected-cost']) {
  test(`friend production rejects ${kind} receipts as unknown rather than reporting success`, async () => {
    const row = produced(kind === 'other-animal' ? 99 : 7);
    if (kind === 'other-ranch') row.facility_inst_id = 99;
    if (kind === 'unexpected-cost') row.costs = [{ id: 7003, count: 1 }];
    const h = productionHarness({ op_results: kind === 'duplicate' ? [row, row] : [row] });
    await assert.rejects(h.api.interact('produceFriend', { hostGid: '200', direct: true }), { code: 'RANCH_RESULT_UNKNOWN' });
    assert.equal(h.writes.length, 1); assert.equal(h.stats.length, 0); assert.equal(h.leaves(), 1);
  });
}
test('friend automation rechecks its switch after reads and does not repeat completed production on resume', async () => {
  const h = productionHarness({ op_results: [produced(7)] }); const progress = {};
  const enabled = action => action === 'produceFriend' && h.snapshot() < 2;
  await h.api.automateFriend(200, enabled, () => false, undefined, progress);
  assert.equal(h.writes.length, 1); assert.equal(progress.produceChecked, true);
  await h.api.automateFriend(200, enabled, () => false, undefined, progress);
  assert.equal(h.writes.length, 1); assert.equal(h.leaves(), 2);
  const cancelled = productionHarness({ op_results: [produced(7)] });
  await cancelled.api.automateFriend(200, () => false);
  assert.equal(cancelled.writes.length, 0);
});

test('feeding stages select eligible animals and quote no more than the actual bucket balance', async () => {
  const config = require('../src/modern/config/ranch-animals').animalMap.values().next().value;
  const now = require('../src/utils/utils').getServerTimeSec() * 1000;
  const raw = { cells: { facilities: [{ ranch: { animals: [1, 2, 3, 4].map(stage => ({ ranch_inst_id: 10, animal_inst_id: stage,
    animal_id: config.id, stage, can_feed: true, limited_can_used: false, grow_ready_at_ms: now + 100000,
    infant_ready_at_ms: now + 100000, produce_ready_at_ms: now + 100000, mature_ready_at_ms: now + 100000 })) } }] },
    bag: { physical_items: [], virtual_items: [{ id: 7003, count: 50 }, { id: 7004, count: 50 }] } };
  const { planAction } = require('../src/modern/services/ranch/actions');
  for (const [stage, wanted] of [['any', [1, 2, 3, 4]], ['to_production', [2]], ['near_harvest', [4]]]) {
    const plan = await planAction('feed', { all: true, bucketType: 1 }, raw, undefined, stage);
    assert.deepEqual(plan.payload.targets.map(row => row.animal_inst_id), wanted);
    assert.equal(plan.costItems[0].count, '50');
  }
  raw.cells.facilities[0].ranch.animals.forEach(animal => { animal.limited_can_used = true; });
  assert.equal((await planAction('feed', { all: true, bucketType: 2 }, raw, undefined, 'any')).count, 0);
  assert.equal((await planAction('feed', { all: true, bucketType: 1 }, raw, undefined, 'any')).count, 4);
});

test('ranch statistics stay separate across accounts, restarts and days and reject invalid counts', () => {
  const disk = new Map(); let day = 1;
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [2026, 11, day])); } }
  const api = load('../src/services/stats.js', {
    './json-db': { readJsonFile: key => disk.get(key), writeJsonFileAtomic: (key, value) => disk.set(key, plain(value)) },
  }, { Date: Clock, setTimeout: () => 1, clearTimeout() {} });
  const snap = () => plain(api.getStats({}, {}, false, {}));
  api.initStatsWithPersistence('A', 0, 0); api.recordOperation('harvest', 2); api.recordOperation('harvest', 5, 'ranch');
  for (const count of [-1, Number.NaN, 1.2, '4']) api.recordOperation('harvest', count, 'ranch');
  assert.equal(snap().operations.harvest, 2); assert.equal(snap().ranchOperations.harvest, 5);
  api.initStatsWithPersistence('B', 0, 0); assert.equal(snap().ranchOperations.harvest, 0);
  api.recordOperation('produce', 3, 'ranch'); api.saveStats(); api.initStatsWithPersistence('A', 0, 0);
  assert.equal(snap().ranchOperations.harvest, 5); assert.equal(snap().ranchOperations.produce, 0);
  day++; api.saveStats(); assert.equal(snap().ranchOperations.harvest, 0); assert.equal(snap().operations.harvest, 0);
  api.initStatsWithPersistence('B', 0, 0); assert.equal(snap().ranchOperations.produce, 0);
});

test('farm parent log filtering includes friend and warehouse without mixing ranch or system', () => {
  const { createRuntimeState } = require('../src/runtime/runtime-state');
  const state = createRuntimeState({ store: {} });
  const logs = ['farm', 'friend', 'warehouse', 'ranch', 'system'].map(module => ({ meta: { module }, tag: '系统' }));
  assert.deepEqual(state.filterLogs(logs, { module: 'farm,friend,warehouse' }).map(row => row.meta.module), ['farm', 'friend', 'warehouse']);
  assert.deepEqual(state.filterLogs(logs, { module: 'system' }).map(row => row.meta.module), ['system']);
});

test('ranch summary refresh invalidates omitted rows and rejects a changed connection', async () => {
  let rows = [{ gid: 12, name: 'fixture', big_farm_status: { can_steal: true } }]; let socket = 'first';
  const state = { gid: 999, globalSceneId: 2 };
  const api = load('../src/modern/services/ranch/friend-roster.js', {
    '../../config/config': { CONFIG: { platform: 'qq' } },
    '../../models/store': { getKnownFriendGids: () => [12] },
    '../../utils/network': { getWs: () => socket, getUserState: () => state },
    '../friend/gid-manager': { QQ_FRIEND_LIST_BATCH_SIZE: 35, fetchFriendsByGids: async () => rows },
  });
  const friends = await api.getRanchFriendList(); assert.equal(friends[0].canSteal, true);
  rows = []; await api.refreshRanchFriendStatus(friends, 0);
  assert.equal(friends[0].statusAtMs, 0, 'omitted eligibility is no longer fresh');
  rows = [{ gid: 12, big_farm_status: { can_steal: false } }]; await api.refreshRanchFriendStatus(friends, 0);
  assert.equal(friends[0].canSteal, false); assert.ok(friends[0].statusAtMs > 0);
  socket = 'second'; rows = [{ gid: 13, big_farm_status: {} }];
  assert.deepEqual(plain(await api.getRanchFriendList()), [], 'old roster cannot be reused after reconnect');
});

test('JSON IPC null optional ranch arguments do not turn a roster read into a friend visit', async () => {
  const reads = [];
  const api = load('../src/modern/services/ranch/index.js', { './state': { getState: (...args) => reads.push(args) } });
  await api.getRanchState('friends', null, null);
  assert.deepEqual(reads, [['friends', undefined, undefined]]);
});

test('queued maturity wakes are cancelled after disable, stop or replacement session', async () => {
  for (const change of ['disabled', 'stopped', 'restarted']) {
    const events = new EventEmitter(); const tasks = new Map(); let enabled = true; let reads = 0;
    const api = load('../src/services/farming-orchestrator.js', {
      '../models/store': { isAutomationOn: () => enabled, getAutomation: () => ({}) },
      '../utils/network': { getUserState: () => ({ gid: 999 }), isConnected: () => true, networkEvents: events },
      './farm-api': { getAllLands: async () => { reads++; return { lands: [] }; } },
      './scheduler': { createScheduler: () => ({ setTimeoutTask: (key, ms, run) => tasks.set(key, { ms, run }), clear: key => tasks.delete(key), clearAll: () => tasks.clear() }) },
      './farm-scheduler': { startFertilizerBuyCheckTimer() {}, stopFertilizerBuyCheckTimer() {}, refreshFertilizerBuyCheckTimer() {} },
      './mystery-scheduler': { startMysteryAutoBuyTimer() {}, stopMysteryAutoBuyTimer() {} },
    });
    api.startFarmCheckLoop({ externalScheduler: true });
    events.emit('landsChanged', [{ id: 1, unlocked: true, plant: { id: 1, phases: [{ phase: 6, begin_time: 1 }] } }], 999);
    const queued = tasks.get('farm_maturity_check'); assert.ok(queued); assert.equal(queued.ms, 0);
    if (change === 'disabled') enabled = false;
    else { api.stopFarmCheckLoop(); if (change === 'restarted') api.startFarmCheckLoop({ externalScheduler: true }); }
    await queued.run(); assert.equal(reads, 0, change);
    api.stopFarmCheckLoop(); assert.equal(events.listenerCount('ownFarmLandsUpdated'), 0);
  }
});

test('HTML and build manifests bypass old validators, missing assets return 404 and SPA routes work', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'farm-static-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'assets')); fs.writeFileSync(path.join(directory, 'index.html'), '<!doctype html><title>new</title>');
  fs.writeFileSync(path.join(directory, 'version.json'), '{"buildId":"test-new"}'); fs.writeFileSync(path.join(directory, 'assets/app-new.js'), 'export default 1;');
  const express = require('express'); const app = express();
  const api = load('../src/controllers/admin.js', {}, {}, '\nmodule.exports.staticTest = {configureStaticAssets, registerSpaFallback};');
  api.staticTest.configureStaticAssets(app, directory); api.staticTest.registerSpaFallback(app, directory);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const route of ['/', '/index.html', '/version.json', '/ranch/animals']) {
    const response = await fetch(origin + route, { headers: { 'If-None-Match': 'W/"32c-0"', 'If-Modified-Since': 'Tue, 01 Jan 2030 00:00:00 GMT' } });
    assert.equal(response.status, 200, route); assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('etag'), null); assert.equal(response.headers.get('last-modified'), null);
    await response.text();
  }
  for (const route of ['/assets/old.js', '/assets/old.css']) assert.equal((await fetch(origin + route)).status, 404);
  const asset = await fetch(`${origin  }/assets/app-new.js`); assert.equal(asset.status, 200); assert.match(asset.headers.get('cache-control'), /immutable/);
});
