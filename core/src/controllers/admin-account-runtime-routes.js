const { pcManagerRequest } = require('../services/pcmanager');

function registerAdminAccountRuntimeRoutes({
  app,
  provider,
  resolveAccountReference,
  canAccessAccount,
}) {
  app.get("/api/accounts/:id/health", async (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) return res.status(403).json({ ok: false, error: "无权访问此账号" });
      const account = provider.getAccounts().accounts.find(item => String(item.id) === String(accountId));
      if (!account) return res.status(404).json({ ok: false, error: "账号不存在" });
      const runtime = provider.getAccountRuntime(accountId);
      if (account.loginType !== 'pcmanager' || !account.pcmanagerRef) {
        return res.json({ ok: true, data: { runtime, pcmanager: null, supported: false } });
      }
      const [serviceResult, credentialResult] = await Promise.allSettled([
        pcManagerRequest('/health', { userId: account.userId, timeoutMs: 4000 }),
        pcManagerRequest(`/integration/farm/pcmanager/accounts/${encodeURIComponent(account.pcmanagerRef)}/health`, { userId: account.userId, timeoutMs: 4000 }),
      ]);
      const service = serviceResult.status === 'fulfilled' ? serviceResult.value : null;
      const credentials = credentialResult.status === 'fulfilled'
        ? credentialResult.value?.data || credentialResult.value
        : null;
      return res.json({ ok: true, data: {
        runtime, supported: true,
        pcmanager: { available: service?.ok === true || service?.data?.ok === true, checkedAt: Date.now(), error: service?.ok === true || service?.data?.ok === true ? '' : '电脑管家服务暂时不可用' },
        credentials,
        credentialError: credentials ? '' : '凭据状态读取失败，请稍后重试',
      } });
    } catch {
      return res.status(500).json({ ok: false, error: "账号健康信息读取失败，请稍后重试" });
    }
  });

  app.get("/api/accounts/:id/runtime", (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) return res.status(403).json({ ok: false, error: "无权访问此账号" });
      const runtime = provider.getAccountRuntime(accountId);
      if (!runtime) return res.status(404).json({ ok: false, error: "账号不存在" });
      return res.json({ ok: true, data: runtime });
    } catch {
      return res.status(500).json({ ok: false, error: "账号运行状态读取失败，请稍后重试" });
    }
  });

  app.post("/api/accounts/:id/start", (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const started = provider.startAccount(accountId);
      if (!started) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.status(202).json({ ok: true, data: { state: "starting", message: "已接受启动请求，请以游戏连接状态为准" } });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });

  app.post("/api/accounts/:id/stop", (req, res) => {
    try {
      const accountId = resolveAccountReference(req.params.id);
      if (!canAccessAccount(req, accountId)) {
        return res.status(403).json({ ok: false, error: "无权访问此账号" });
      }

      const stopped = provider.stopAccount(accountId);
      if (!stopped) {
        return res.status(404).json({ ok: false, error: "Account not found" });
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message });
    }
  });
}

module.exports = { registerAdminAccountRuntimeRoutes };
