const { runExclusiveAutomationTask } = require('./automation-lock');
const { CONFIG } = require('../config/config');
const { getPlantById, getItemById } = require('../config/gameConfig');
const { getUserState, isConnected, networkEvents } = require('../utils/network');
const { toNum, log, logWarn, randomDelay, isTransientNetworkError } = require('../utils/utils');
const { isAutomationOn, getAutomation, getPrioritize2x2Crops } = require('../models/store');
const { recordOperation } = require('./stats');
const { createScheduler } = require('./scheduler');
const { getAllLands, harvest, farming, unlockLand, upgradeLand } = require('./farm-api');
const { analyzeLands, resolveRemovableHarvestedLands } = require('./farm-land-analyzer');
const { runFertilizerByConfig } = require('./farm-fertilizer');
const { isRipeningOnlyMode, runRipeningFertilizer } = require('./farm-ripening');
const { autoPlantEmptyLands, getRemainingPlantDelayMs } = require('./planting-service');
const { startFertilizerBuyCheckTimer, stopFertilizerBuyCheckTimer, refreshFertilizerBuyCheckTimer } = require('./farm-scheduler');
const { startMysteryAutoBuyTimer, stopMysteryAutoBuyTimer } = require('./mystery-scheduler');
const { farmOperationGuard } = require('./farm-operation-guard');
const { createMaturityPlanner } = require('./farm-maturity');

// ─── 状态标记 ───

let isCheckingFarm = false;
let isFirstFarmCheck = true;
let farmLoopRunning = false;
let farmGeneration = 0;
let plantPacing = { lastPlantAt: null, defer: true };
let externalSchedulerMode = false;
let pushCheckAt = Infinity;
let wakeQueued = false;
const maturity = createMaturityPlanner({ isProtected: plantId => getAutomation().farm_harvest_tiangong === false
  && Number(getItemById(getPlantById(plantId)?.seed_id)?.rarity) === 4 });
let shouldRefresh2x2Plan = true;

const farmScheduler = createScheduler('farm');

// ─── 核心巡田逻辑 ───

/**
 * 检查并执行农场操作
 * @returns {boolean} 是否有需要执行的操作
 */
async function checkFarm() {
  const userState = getUserState();
  if (isCheckingFarm || farmOperationGuard.isPending() || !userState.gid || !isAutomationOn('farm') || !isConnected()) {
    return false;
  }

  isCheckingFarm = true;
  pushCheckAt = Infinity;
  maturity.consumeDue();
  try {
    const result = await runFarmOperation('all');
    isFirstFarmCheck = false;
    return !!(result && result.hadWork);
  } catch (err) {
    if (!isTransientNetworkError(err)) {
      logWarn('巡田', `检查失败: ${err.message}`);
    }
    return false;
  } finally {
    isCheckingFarm = false;
    armFarmWake();
  }
}

/**
 * 执行农场操作
 * @param {string} opType - 操作类型：'all' | 'harvest' | 'plant' | 'clear' | 'upgrade'
 */
async function runFarmOperation(opType) {
  return farmOperationGuard.run(() =>
    runExclusiveAutomationTask('farm_operation', () => performFarmOperation(opType)));
}

async function performFarmOperation(opType) {
  const generation = farmGeneration;
  const canContinue = () => opType !== 'all' || (generation === farmGeneration && isConnected() && isAutomationOn('farm'));
  const landsReply = await getAllLands();
  if (!canContinue()) return { hadWork: false, actions: [] };
  if (!landsReply.lands || landsReply.lands.length === 0) {
    if (opType !== 'all') log('农场', '没有土地数据');
    return { hadWork: false, actions: [] };
  }

  const lands = landsReply.lands;
  let fertilizerSnapshot = lands;
  const analysis = analyzeLands(lands, isFirstFarmCheck);
  const labels = [];

  // 构建状态标签
  if (analysis.harvestable.length) labels.push(`收:${  analysis.harvestable.length}`);
  if (analysis.needWeed.length) labels.push(`草:${  analysis.needWeed.length}`);
  if (analysis.needBug.length) labels.push(`虫:${  analysis.needBug.length}`);
  if (analysis.needGoldenBug.length) labels.push(`金虫:${  analysis.needGoldenBug.length}`);
  if (analysis.needWater.length) labels.push(`水:${  analysis.needWater.length}`);
  if (analysis.dead.length) labels.push(`枯:${  analysis.dead.length}`);
  if (analysis.empty.length) labels.push(`空:${  analysis.empty.length}`);
  if (analysis.unlockable.length) labels.push(`解:${  analysis.unlockable.length}`);
  if (analysis.upgradable.length) labels.push(`升:${  analysis.upgradable.length}`);
  labels.push(`长:${  analysis.growing.length}`);

  const actions = [];

  // ── 一键务农（浇水/除草/除虫）──
  if (opType === 'all' || opType === 'clear') {
    const skipOwnWeedBug = opType === 'all' && isAutomationOn('skip_own_weed_bug');
    const ordinaryLandIds = skipOwnWeedBug
      ? [...analysis.needWater]
      : [...analysis.needWeed, ...analysis.needBug, ...analysis.needWater];
    const goldenBugLandIds = isAutomationOn('golden_bug_clear')
      ? analysis.needGoldenBug
      : [];
    const farmingLandIds = [...new Set([...ordinaryLandIds, ...goldenBugLandIds])];

    if (farmingLandIds.length > 0) {
      fertilizerSnapshot = undefined;
      try {
        await farming(farmingLandIds);
        const parts = [];
        if (!skipOwnWeedBug && analysis.needWeed.length > 0) parts.push(`草${analysis.needWeed.length}`);
        if (!skipOwnWeedBug && analysis.needBug.length > 0) parts.push(`虫${analysis.needBug.length}`);
        if (analysis.needWater.length > 0) parts.push(`水${analysis.needWater.length}`);
        if (goldenBugLandIds.length > 0) {
          parts.push(`黄金虫${goldenBugLandIds.length}`);
          recordOperation('goldenBugClear', goldenBugLandIds.length);
        }
        actions.push(`一键务农${parts.join('/')}`);
        recordOperation('farming', farmingLandIds.length);
      } catch (err) { logWarn('一键务农', err.message); }
    }
  }

  // ── 收获 ──
  let harvestedLands = [];
  let harvestResult = null;
  let removeResult = null;

  if (!canContinue()) return { hadWork: actions.length > 0, actions };
  if (opType === 'all' || opType === 'harvest') {
    const protectedIds = opType === 'all' && getAutomation().farm_harvest_tiangong === false
      ? new Set(analysis.harvestableInfo.filter(info => Number(getItemById(getPlantById(info.plantId)?.seed_id)?.rarity) === 4).map(info => info.landId)) : new Set();
    const harvestable = analysis.harvestable.filter(id => !protectedIds.has(id));
    if (harvestable.length > 0) {
      fertilizerSnapshot = undefined;
      try {
        harvestResult = await harvest(harvestable);
        log('收获', `收获完成 ${harvestable.length} 块土地`, {
          module: 'farm', event: '收获作物', result: 'ok',
          count: harvestable.length, landIds: [...harvestable]
        });
        actions.push(`收获${  harvestable.length}`);
        recordOperation('harvest', harvestable.length);
        harvestedLands = [...harvestable];

        networkEvents.emit('farmHarvested', {
          count: harvestable.length,
          landIds: [...harvestable],
          opType
        });
      } catch (err) {
        logWarn('收获', err.message, { module: 'farm', event: '收获作物', result: 'error' });
      }
    }
  }

  // ── 种植 ──
  if (!canContinue()) return { hadWork: actions.length > 0, actions };
  if (opType === 'all' || opType === 'plant') {
    const emptyLands = [...new Set(analysis.empty)];
    let deadLands = [...new Set(analysis.dead)];

    // 收获后检查可铲除的地块
    if (opType === 'all' && harvestedLands.length > 0) {
      await randomDelay(200, 800);
      if (!canContinue()) return { hadWork: actions.length > 0, actions };
      removeResult = await resolveRemovableHarvestedLands(harvestedLands, harvestResult);
      deadLands = [...new Set([...deadLands, ...removeResult.removable])];
    }

    const shouldRefresh2x2 = shouldRefresh2x2Plan && getPrioritize2x2Crops();
    if (!canContinue()) return { hadWork: actions.length > 0, actions };
    if (deadLands.length > 0 || emptyLands.length > 0 || shouldRefresh2x2) {
      fertilizerSnapshot = undefined;
      try {
        const pacing = opType === 'all' ? plantPacing : { lastPlantAt: null };
        if (opType === 'all') pacing.canContinue = canContinue;
        const plantResult = await autoPlantEmptyLands(deadLands, emptyLands, lands, pacing);
        if (pacing.deferred && farmLoopRunning && generation === farmGeneration) {
          farmScheduler.setTimeoutTask('plant_continue', Math.max(50, getRemainingPlantDelayMs(pacing)), () => {
            if (farmLoopRunning && generation === farmGeneration && pacing === plantPacing) return checkFarm();
          });
        }
        const removedCount = Number(plantResult && plantResult.removedCount) || 0;
        const plantedCount = Number(plantResult && (plantResult.occupiedCount || plantResult.plantedCount)) || 0;
        if (removedCount > 0) {
          actions.push(`铲除${  removedCount}`);
        }
        if (plantedCount > 0) {
          actions.push(`种植${  plantedCount}`);
          recordOperation('plant', plantedCount);
        }
      } catch (err) {
        logWarn('种植', err.message);
      } finally {
        shouldRefresh2x2Plan = false;
      }
    }
  }

  // ── 多季作物补肥 ──
  if (!canContinue()) return { hadWork: actions.length > 0, actions };
  if (opType === 'all' && removeResult && Array.isArray(removeResult.growing) &&
      removeResult.growing.length > 0 && isAutomationOn('fertilizer_multi_season') &&
      !['none', 'final_normal', 'normal_ripen', 'organic_ripen'].includes(getAutomation().fertilizer)) {
    fertilizerSnapshot = undefined;
    const multiSeasonLands = [...new Set(
      removeResult.growing.map(id => toNum(id)).filter(Boolean)
    )];
    if (multiSeasonLands.length > 0) {
      log('施肥', `检测到多季作物进入后续季，准备执行多季补肥，目标地块 ${multiSeasonLands.length} 块`, {
        module: 'farm', event: '多季节施肥', result: 'trigger',
        count: multiSeasonLands.length, landIds: multiSeasonLands
      });
      try {
        await runFertilizerByConfig(multiSeasonLands, { reason: 'multi_season', canContinue });
      } catch (err) {
        logWarn('施肥', `多季补肥执行失败: ${err.message}`, {
          module: 'farm', event: '多季节施肥', result: 'error'
        });
      }
    }
  }

  // ── 土地升级/解锁 ──
  if (!canContinue()) return { hadWork: actions.length > 0, actions };
  const shouldUpgrade = opType === 'all' && isAutomationOn('land_upgrade');
  if (shouldUpgrade || opType === 'upgrade') {
    if (analysis.unlockable.length || analysis.upgradable.length) fertilizerSnapshot = undefined;
    // 解锁土地
    if (analysis.unlockable.length > 0) {
      let unlockedCount = 0;
      for (const landId of analysis.unlockable) {
        if (!canContinue()) break;
        try {
          await unlockLand(landId, false);
          log('解锁', `土地#${landId} 解锁成功`, {
            module: 'farm', event: '解锁土地', result: 'ok', landId
          });
          unlockedCount++;
        } catch (err) {
          logWarn('解锁', `土地#${landId} 解锁失败: ${err.message}`, {
            module: 'farm', event: '解锁土地', result: 'error', landId
          });
        }
        await randomDelay(200, 500);
      }
      if (unlockedCount > 0) actions.push(`解锁${  unlockedCount}`);
    }

    // 升级土地
    if (analysis.upgradable.length > 0) {
      let upgradedCount = 0;
      for (const landId of analysis.upgradable) {
        if (!canContinue()) break;
        try {
          const result = await upgradeLand(landId);
          const newLevel = result.land ? toNum(result.land.level) : '?';
          log('升级', `土地#${landId} 升级成功 → 等级${newLevel}`, {
            module: 'farm', event: '升级土地', result: 'ok', landId, level: newLevel
          });
          upgradedCount++;
        } catch (err) {
          log('升级', `土地#${landId} 升级失败: ${err.message}`, {
            module: 'farm', event: '升级土地', result: 'error', landId
          });
        }
        await randomDelay(200, 500);
      }
      if (upgradedCount > 0) {
        actions.push(`升级${  upgradedCount}`);
        recordOperation('upgrade', upgradedCount);
      }
    }
  }

  // ── 智能施肥（巡田时触发）──
  if (!canContinue()) return { hadWork: actions.length > 0, actions };
  if (opType === 'all') {
    const fertilizerMode = getAutomation().fertilizer || 'none';
    if (fertilizerMode === 'smart' || isRipeningOnlyMode(fertilizerMode)) {
      try {
        const count = await runRipeningFertilizer(getAutomation(), fertilizerSnapshot, true,
          () => canContinue() && getAutomation().fertilizer === fertilizerMode);
        if (!canContinue()) return { hadWork: actions.length > 0, actions };
        if (count > 0) {
          actions.push(`催熟${count}`);
          const latest = await getAllLands();
          if (!canContinue()) return { hadWork: actions.length > 0, actions };
          const state = analyzeLands(latest.lands || [], false);
          const protectedIds = getAutomation().farm_harvest_tiangong === false
            ? new Set(state.harvestableInfo.filter(info => Number(getItemById(getPlantById(info.plantId)?.seed_id)?.rarity) === 4).map(info => info.landId)) : new Set();
          const ids = state.harvestable.filter(id => !protectedIds.has(id));
          if (ids.length) {
            const reply = await harvest(ids);
            actions.push(`收获${ids.length}`);
            recordOperation('harvest', ids.length);
            networkEvents.emit('farmHarvested', { count: ids.length, landIds: ids, opType });
            if (!canContinue()) return { hadWork: actions.length > 0, actions };
            if (isAutomationOn('fertilizer_multi_season') && !isRipeningOnlyMode(fertilizerMode)) {
              const next = await resolveRemovableHarvestedLands(ids, reply);
              if (canContinue() && next.growing.length) await runFertilizerByConfig(next.growing, { reason: 'multi_season', canContinue });
            }
          }
        }
      } catch (cause) { logWarn('施肥', `催熟检查失败: ${cause.message}`); }
    } else if (fertilizerMode === 'smart_only' || fertilizerMode === 'smart_normal' ||
        fertilizerMode === 'final_normal' || fertilizerMode === 'final_organic') {
      try {
        const fertResult = await runFertilizerByConfig([], { skipNormal: true, canContinue });
        if (fertResult.organic > 0) actions.push(`有机肥${  fertResult.organic}`);
        else if (fertResult.normal > 0) actions.push(`普通肥${  fertResult.normal}`);
      } catch (err) {
        logWarn('施肥', `巡田时施肥失败: ${err.message}`);
      }
    }
  }

  // ── 日志输出 ──
  const summary = actions.length > 0 ? ` → ${actions.join('/')}` : '';
  if (actions.length > 0) {
    log('农场', `[${labels.join(' ')}]${summary}`, {
      module: 'farm', event: '农场循环', opType, actions
    });
  }

  return { hadWork: actions.length > 0, actions };
}

// ── 定时巡田循环 ──

function scheduleNextFarmCheck(intervalMs = CONFIG.farmCheckInterval) {
  if (externalSchedulerMode) return;
  if (!farmLoopRunning) return;
  farmScheduler.setTimeoutTask('farm_check_loop', Math.max(0, intervalMs), async () => {
    if (!farmLoopRunning) return;
    await checkFarm();
    if (!farmLoopRunning) return;
    scheduleNextFarmCheck(CONFIG.farmCheckInterval);
  });
}

function startFarmCheckLoop(options = {}) {
  if (farmLoopRunning) return;
  externalSchedulerMode = !!options.externalScheduler;
  farmLoopRunning = true;
  farmGeneration++;
  wakeQueued = false;
  plantPacing = { lastPlantAt: null, defer: true };
  shouldRefresh2x2Plan = true;
  networkEvents.on('landsChanged', onLandsChangedPush);
  networkEvents.on('ownFarmLandsUpdated', onOwnFarmLandsUpdated);
  if (!externalSchedulerMode) scheduleNextFarmCheck(1000); // 1 秒后首次检查
  startFertilizerBuyCheckTimer();
  startMysteryAutoBuyTimer();
}

/** 收到地块变化推送时的响应 */
function onLandsChangedPush(lands, hostGid) {
  if (!farmLoopRunning || !isAutomationOn('farm') || !isConnected()) return;
  shouldRefresh2x2Plan = true;
  const urgent = hostGid === getUserState().gid && maturity.observe(lands, false, true);
  if (isAutomationOn('farm_push')) pushCheckAt = Math.min(pushCheckAt, Date.now() + (urgent ? 0 : 500));
  armFarmWake();
}
function onOwnFarmLandsUpdated(lands, full) {
  if (!farmLoopRunning) return;
  maturity.observe(lands, full);
  armFarmWake();
}
function armFarmWake() {
  if (!farmLoopRunning || wakeQueued || isCheckingFarm) return;
  farmScheduler.clear('farm_maturity_check');
  if (!isAutomationOn('farm') || !isConnected()) return;
  const at = Math.min(maturity.nextAt(), isAutomationOn('farm_push') ? pushCheckAt : Infinity);
  if (!Number.isFinite(at)) return;
  const generation = farmGeneration;
  farmScheduler.setTimeoutTask('farm_maturity_check', Math.max(farmOperationGuard.isPending() ? 500 : 0, at - Date.now()), async () => {
    wakeQueued = true;
    try {
      await runExclusiveAutomationTask('farm_maturity_check', async () => {
        if (farmLoopRunning && generation === farmGeneration) await checkFarm();
      }, { detached: true });
    } finally {
      if (generation === farmGeneration) { wakeQueued = false; armFarmWake(); }
    }
  });
}

function stopFarmCheckLoop() {
  farmLoopRunning = false;
  farmGeneration++;
  externalSchedulerMode = false;
  farmScheduler.clearAll();
  maturity.reset();
  pushCheckAt = Infinity;
  networkEvents.removeListener('landsChanged', onLandsChangedPush);
  networkEvents.removeListener('ownFarmLandsUpdated', onOwnFarmLandsUpdated);
  stopFertilizerBuyCheckTimer();
  stopMysteryAutoBuyTimer();
}

function refreshFarmCheckLoop(delayMs = 0) {
  if (!farmLoopRunning) return;
  refreshFertilizerBuyCheckTimer();
  shouldRefresh2x2Plan = true;
  if (!isAutomationOn('farm_push')) pushCheckAt = Infinity;
  armFarmWake();
  scheduleNextFarmCheck(delayMs);
}

module.exports = {
  checkFarm,
  runFarmOperation,
  startFarmCheckLoop,
  stopFarmCheckLoop,
  refreshFarmCheckLoop
};
