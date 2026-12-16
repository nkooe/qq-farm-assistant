const { pcManagerRequest } = require('../services/pcmanager');
const { callProxyStoreApi } = require('../services/proxy-store-client');

async function resolveFarmProxy(profileId, userId) {
  const result = await callProxyStoreApi('/internal/proxy-url', {
    method: 'POST',
    body: JSON.stringify({ proxy_profile_id: Number(profileId) }),
    signal: AbortSignal.timeout(10000),
  }, userId);
  if (!result.ok || typeof result.data?.url !== 'string') throw new Error('代理配置读取失败');
  return result.data.url;
}

function registerAdminPcManagerRoutes({
  app,
  requireAdminToken,
  getAccountsForUser,
  canAccessAccount,
  addOrUpdateAccount,
  provider,
}) {
  const sessions = new Map();
  const maxSessions = 256;
  const expireSessions = () => {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [id, session] of sessions) if (session.createdAt < cutoff) sessions.delete(id);
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
  };
  const sessionFor = (req, res) => {
    const id = String(req.body?.sessionId || '').trim();
    const session = sessions.get(id);
    if (!session) {
      res.status(404).json({ ok: false, error: '扫码会话已失效，请重新生成' });
      return null;
    }
    if (session.userId !== req.currentUser.id) {
      res.status(404).json({ ok: false, error: '扫码会话不存在' });
      return null;
    }
    return { id, ...session };
  };
  const api = handler => async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (!res.headersSent) res.status(error.status || 502).json({ ok: false, error: error.message || '电脑管家请求失败' });
    }
  };
  const remoteQR = (id, action) => `/integration/farm/pcmanager/qr/${encodeURIComponent(id)}/${action}`;
  const proxyStoreCall = async (req, path, method = 'GET', body) => {
    const result = await callProxyStoreApi(path, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    }, req.currentUser.id);
    if (!result.ok) throw new Error(result.error || '代理配置请求失败');
    return result.data;
  };

  app.post('/api/pcmanager/qr/create', requireAdminToken, api(async (req, res) => {
    expireSessions();
    const targetAccountId = String(req.body?.accountId || '').trim();
    let targetAccount = null;
    if (targetAccountId) {
      targetAccount = getAccountsForUser().find(account => String(account.id) === targetAccountId);
      if (!targetAccount || targetAccount.loginType !== 'pcmanager' || !canAccessAccount(req, targetAccountId))
        return res.status(404).json({ ok: false, error: '电脑管家账号不存在' });
    }
    const proxyMode = req.body?.proxyMode === 'static' ? 'static' : 'direct';
    const staticProxy = proxyMode === 'static'
      ? await resolveFarmProxy(req.body?.proxyProfileId, req.currentUser.id)
      : '';
    const proxyType = staticProxy ? new URL(staticProxy).protocol.replace(':', '') : 'http';
    const response = await pcManagerRequest('/integration/farm/pcmanager/qr?as_base64=true', {
      method: 'POST',
      userId: req.currentUser.id,
      body: {
        product: 'guanjia', mode: proxyMode, proxy_type: proxyType, static_proxy: staticProxy,
        ...(targetAccount?.pcmanagerRef ? { target_account_ref: targetAccount.pcmanagerRef } : {}),
      },
      timeoutMs: 50000,
    });
    const data = response?.data || response;
    const sessionId = String(data?.session_id || data?.uid || '').trim();
    const image = String(data?.image_base64 || '').trim();
    if (!sessionId || !image) throw new Error('电脑管家没有返回有效二维码');
    sessions.set(sessionId, {
      userId: req.currentUser.id,
      targetAccountId,
      proxyMode,
      proxyProfileId: proxyMode === 'static' ? Number(req.body?.proxyProfileId) : null,
      createdAt: Date.now(),
    });
    res.json({ ok: true, data: { session_id: sessionId, status: data.status || 'pending', image_base64: image } });
  }));

  app.post('/api/pcmanager/qr/poll', requireAdminToken, api(async (req, res) => {
    const session = sessionFor(req, res);
    if (!session) return;
    const response = await pcManagerRequest(remoteQR(session.id, 'poll'), { userId: req.currentUser.id, timeoutMs: 70000 });
    res.json({ ok: true, data: response?.data || response });
  }));

  app.post('/api/pcmanager/qr/cancel', requireAdminToken, api(async (req, res) => {
    const session = sessionFor(req, res);
    if (!session) return;
    sessions.delete(session.id);
    const response = await pcManagerRequest(remoteQR(session.id, 'cancel'), {
      method: 'POST', userId: req.currentUser.id, timeoutMs: 10000,
    });
    res.json({ ok: true, data: response?.data || response });
  }));

  app.post('/api/pcmanager/qr/confirm', requireAdminToken, api(async (req, res) => {
    const session = sessionFor(req, res);
    if (!session) return;
    const ownerId = req.currentUser.id;
    if (session.targetAccountId && !canAccessAccount(req, session.targetAccountId)) {
      sessions.delete(session.id);
      return res.status(403).json({ ok: false, error: '无权更新此账号' });
    }
    const confirm = await pcManagerRequest(remoteQR(session.id, 'confirm'), {
      method: 'POST', userId: ownerId, timeoutMs: 70000,
    });
    const external = confirm?.data || confirm;
    const pcmanagerRef = String(external?.id || '').trim();
    if (!pcmanagerRef) throw new Error('电脑管家没有返回账号标识');

    const allAccounts = getAccountsForUser();
    const duplicate = allAccounts.find(account => String(account.pcmanagerRef || '') === pcmanagerRef
      && String(account.id) !== session.targetAccountId);
    if (duplicate) {
      sessions.delete(session.id);
      return res.status(409).json({ ok: false, error: '该电脑管家账号已绑定' });
    }

    const updating = !!session.targetAccountId;
    let existing = null;
    if (updating) {
      if (!canAccessAccount(req, session.targetAccountId)) {
        sessions.delete(session.id);
        return res.status(403).json({ ok: false, error: '无权更新此账号' });
      }
      existing = allAccounts.find(account => String(account.id) === session.targetAccountId);
      if (!existing) {
        sessions.delete(session.id);
        return res.status(404).json({ ok: false, error: '账号不存在' });
      }
      if (existing.pcmanagerRef && String(existing.pcmanagerRef) !== pcmanagerRef) {
        sessions.delete(session.id);
        return res.status(409).json({ ok: false, error: '扫码账号与当前绑定账号不同，请新增账号' });
      }
    }
    else {
      const owned = getAccountsForUser(ownerId);
      const limit = Number(req.currentUser.accountLimit || 2);
      if (req.currentUser.role !== 'admin' && owned.length >= limit) {
        sessions.delete(session.id);
        return res.status(403).json({ ok: false, error: `账号数量已达上限（${limit}个）` });
      }
    }

    const nickname = String(external.nickname || external.alias || '').trim();
    const proxySetting = { proxyMode: session.proxyMode || 'direct', proxyProfileId: session.proxyProfileId || null };
    const accountInput = {
      ...(existing ? { id: existing.id } : {}),
      name: String(req.body?.name || existing?.name || nickname || `电脑管家账号${pcmanagerRef}`).trim(),
      // Startup performs the single authoritative Code request after saving.
      code: '',
      platform: 'wx',
      loginType: 'pcmanager',
      provider: 'builtin',
      pcmanagerRef,
      wxid: '',
      ...proxySetting,
      userId: ownerId,
      autoStart: true,
    };
    const wasRunning = !!existing && !!provider.isAccountRunning?.(existing.id);
    const saved = addOrUpdateAccount(accountInput);
    const accountId = String(existing?.id || saved.accounts?.at(-1)?.id || '');
    sessions.delete(session.id);
    if (accountId) {
      if (wasRunning) provider.restartAccount(accountId);
      else provider.startAccount(accountId);
    }
    res.json({ ok: true, data: { id: accountId, name: accountInput.name, status: 'starting', isUpdate: updating } });
  }));

  app.get('/api/pcmanager/proxy-profiles', requireAdminToken, api(async (req, res) => {
    res.json({ ok: true, data: await proxyStoreCall(req, '/proxy-profiles') });
  }));
  app.post('/api/pcmanager/proxy-profiles', requireAdminToken, api(async (req, res) => {
    res.status(201).json({ ok: true, data: await proxyStoreCall(req, '/proxy-profiles', 'POST', req.body || {}) });
  }));
  app.put('/api/pcmanager/proxy-profiles', requireAdminToken, api(async (req, res) => {
    res.json({ ok: true, data: await proxyStoreCall(req, '/proxy-profiles', 'PUT', req.body || {}) });
  }));
  app.delete('/api/pcmanager/proxy-profiles/:id', requireAdminToken, api(async (req, res) => {
    const id = encodeURIComponent(String(req.params.id || ''));
    res.json({ ok: true, data: await proxyStoreCall(req, `/proxy-profiles?id=${id}`, 'DELETE') });
  }));
  app.post('/api/pcmanager/proxy-profiles/:id/test', requireAdminToken, api(async (req, res) => {
    res.json({ ok: true, data: await proxyStoreCall(req, '/proxy-profiles/test', 'POST', { proxy_profile_id: Number(req.params.id) }) });
  }));

  app.get('/api/pcmanager/account-proxy', requireAdminToken, api(async (req, res) => {
    const accountId = String(req.query.accountId || '').trim();
    if (!canAccessAccount(req, accountId)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
    const account = getAccountsForUser().find(item => String(item.id) === accountId);
    if (!account || account.loginType !== 'pcmanager')
      return res.status(404).json({ ok: false, error: '电脑管家账号不存在' });
    res.json({ ok: true, data: { mode: account.proxyMode || 'direct', proxy_profile_id: account.proxyProfileId || null } });
  }));

  app.put('/api/pcmanager/account-proxy', requireAdminToken, api(async (req, res) => {
    const accountId = String(req.body?.accountId || '').trim();
    if (!canAccessAccount(req, accountId)) return res.status(403).json({ ok: false, error: '无权访问此账号' });
    const account = getAccountsForUser().find(item => String(item.id) === accountId);
    if (!account || account.loginType !== 'pcmanager')
      return res.status(404).json({ ok: false, error: '电脑管家账号不存在' });
    const proxyMode = req.body?.proxyMode === 'static' ? 'static' : 'direct';
    const profileId = proxyMode === 'static' ? Number(req.body?.proxyProfileId) : null;
    const proxyUrl = proxyMode === 'static' ? await resolveFarmProxy(profileId, account.userId) : '';
    const proxyType = proxyUrl ? new URL(proxyUrl).protocol.replace(':', '') : 'http';
    if (account.pcmanagerRef) {
      await pcManagerRequest(`/integration/farm/pcmanager/accounts/${encodeURIComponent(account.pcmanagerRef)}/proxy`, {
        method: 'PUT', userId: account.userId,
        body: { mode: proxyMode, proxy_type: proxyType, static_proxy: proxyUrl },
      });
    }
    addOrUpdateAccount({ id: account.id, proxyMode, proxyProfileId: profileId });
    if (provider.isAccountRunning?.(account.id)) provider.restartAccount(account.id);
    res.json({ ok: true, data: { account_id: account.id, mode: proxyMode, proxy_profile_id: profileId } });
  }));

  return {
    async syncAccountProxy(account) {
      if (account?.loginType !== 'pcmanager' || !account.pcmanagerRef) return;
      const proxyMode = account.proxyMode === 'static' ? 'static' : 'direct';
      const proxyUrl = proxyMode === 'static'
        ? await resolveFarmProxy(account.proxyProfileId, account.userId)
        : '';
      const proxyType = proxyUrl ? new URL(proxyUrl).protocol.replace(':', '') : 'http';
      await pcManagerRequest(`/integration/farm/pcmanager/accounts/${encodeURIComponent(account.pcmanagerRef)}/proxy`, {
        method: 'PUT', userId: account.userId,
        body: { mode: proxyMode, proxy_type: proxyType, static_proxy: proxyUrl },
      });
    },
    async deleteAccount(account) {
      if (account?.loginType !== 'pcmanager' || !account.pcmanagerRef) return;
      await pcManagerRequest(`/integration/farm/pcmanager/accounts/${encodeURIComponent(account.pcmanagerRef)}`, {
        method: 'DELETE', userId: account.userId, timeoutMs: 15000,
      });
    },
    async purgeUserState(userId) {
      for (const [id, session] of sessions) {
        if (session.userId === Number(userId)) {
          sessions.delete(id);
          try { await pcManagerRequest(remoteQR(id, 'cancel'), { method: 'POST', userId: 1000, timeoutMs: 10000 }); }
          catch { /* Expired QR sessions are removed by the provider. */ }
        }
      }
      for (const account of getAccountsForUser(Number(userId))) {
        if (account.loginType === 'pcmanager' && account.pcmanagerRef) {
          await pcManagerRequest(`/integration/farm/pcmanager/accounts/${encodeURIComponent(account.pcmanagerRef)}`, {
            method: 'DELETE', userId: 1000, timeoutMs: 15000,
          });
        }
      }
    },
    suspendUser(userId) {
      for (const [id, session] of sessions) if (session.userId === Number(userId)) sessions.delete(id);
    },
    suspendUserState(userId) {
      this.suspendUser(userId);
    },
    resumeUserState() {},
  };
}

module.exports = { registerAdminPcManagerRoutes };
