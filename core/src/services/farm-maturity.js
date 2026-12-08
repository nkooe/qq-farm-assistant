const { PlantPhase } = require('../config/config');
const { getCurrentPhase, isExplicitMaturePhase } = require('./farm-land-analyzer');
const { toNum, toTimeSec, getServerTimeSec } = require('../utils/utils');

// 每个账号 Worker 独享；只安排读取，收获仍走原有串行队列和实时土地核验。
function createMaturityPlanner({ now = Date.now, serverNow = getServerTimeSec, isProtected = () => false } = {}) {
  const deadlines = new Map();
  const maturePushes = new Map();
  function eligible(land) {
    const id = toNum(land?.id); const master = toNum(land?.master_land_id);
    return id > 0 && land.unlocked && (!master || master === id);
  }
  function observe(lands, full = false, push = false) {
    if (full) deadlines.clear();
    let urgent = false;
    for (const land of Array.isArray(lands) ? lands : []) {
      const id = toNum(land?.id);
      deadlines.delete(id);
      if (!eligible(land)) { maturePushes.delete(id); continue; }
      const plant = land.plant;
      const phases = plant?.phases;
      if (!phases?.length) { maturePushes.delete(id); continue; }
      const plantId = toNum(plant.id);
      const current = getCurrentPhase(phases, false, '');
      const mature = isExplicitMaturePhase(current);
      const key = `${plantId}:${toNum(plant.season)}:${String(phases[0].begin_time)}`;
      if (push && mature && maturePushes.get(id) !== key && !isProtected(plantId)) {
        maturePushes.set(id, key);
        urgent = true;
      }
      if (!mature) maturePushes.delete(id);
      if (mature || current?.phase === PlantPhase.DEAD) continue;
      const deadline = phases.find(isExplicitMaturePhase);
      if (!deadline) continue;
      const localNow = now();
      const due = localNow + (toTimeSec(deadline.begin_time) - serverNow()) * 1000;
      // 到点服务器仍报生长中时，仅在 300ms 后补查一次，随后交回常规巡田。
      const at = due > localNow ? due : due + 300;
      if (Number.isFinite(at) && at > localNow) deadlines.set(id, { at, plantId });
    }
    if (full) {
      const ids = new Set(lands.map(land => toNum(land.id)));
      for (const id of maturePushes.keys()) if (!ids.has(id)) maturePushes.delete(id);
    }
    return urgent;
  }
  function nextAt() {
    let at = Infinity;
    for (const entry of deadlines.values()) if (!isProtected(entry.plantId)) at = Math.min(at, entry.at);
    return at;
  }
  function consumeDue() {
    for (const [id, entry] of deadlines) if (entry.at <= now()) deadlines.delete(id);
  }
  function reset() { deadlines.clear(); maturePushes.clear(); }
  return { observe, nextAt, consumeDue, reset };
}
module.exports = { createMaturityPlanner };
