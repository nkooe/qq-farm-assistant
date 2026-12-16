const { callProxyStoreApi } = require('./proxy-store-client');

function createUserDeletion({ userStore, store, provider, qqLogin, invalidateSessions, purgeRefreshJobs, purgeProxyStoreUser, purgePcManagerState = async () => {}, purgeLogs = require('./logger').purgeUserLogs }) {
  const deleting = new Map();
  async function perform(userId) {
    const begun = userStore.beginUserDeletion(userId);
    if (!begun.ok) throw new Error(begun.error);
    const accountIds = store.getAccountsByUser(userId).accounts.map(account => String(account.id));
    invalidateSessions(session => session.id === userId);
    // Cancellation is issued before waiting for workers and native login processes.
    const jobs = purgeRefreshJobs(userId, accountIds);
    await Promise.all([provider.removeUserData(userId), jobs, purgePcManagerState(userId)]);
    await qqLogin.purgeUser(userId);
    if (purgeProxyStoreUser) await purgeProxyStoreUser(userId);
    else {
      const result = await callProxyStoreApi('/internal/users', {
        method: 'DELETE', body: JSON.stringify({ userId }),
      }, 1000);
      if (!result.ok || result.data?.deleted !== true) throw new Error('代理配置数据清理失败，用户保持停用状态，请检查服务后重试删除');
    }
    await purgeLogs(userId, accountIds);
    store.deleteAccountsByUser(userId);
    store.deleteUserConfig(userId);
    const result = userStore.deleteUser(userId, true);
    if (!result.ok) throw new Error(result.error);
    return result;
  }
  return function deleteUser(userId) {
    if (deleting.has(userId)) return deleting.get(userId);
    const operation = perform(userId).finally(() => deleting.delete(userId));
    deleting.set(userId, operation);
    return operation;
  };
}

module.exports = { createUserDeletion };
