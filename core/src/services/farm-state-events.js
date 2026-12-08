const network = require('../utils/network');
function captureFarmSession() {
  return { socket: network.getWs(), gid: network.getUserState().gid };
}
function observeFarmReply(reply, session, full = false) {
  if (!session.socket || network.getWs() !== session.socket || network.getUserState().gid !== session.gid) return;
  const lands = reply.lands || (Array.isArray(reply.land) ? reply.land : reply.land ? [reply.land] : []);
  if (Array.isArray(lands) && (full || lands.length)) network.networkEvents.emit('ownFarmLandsUpdated', lands, full);
}
module.exports = { captureFarmSession, observeFarmReply };
