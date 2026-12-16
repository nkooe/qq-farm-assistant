const { trustedUserHeaders } = require('./user-identity');

function normalizeApiBase(value = process.env.PCMANAGER_API_URL) {
  return String(value || 'http://127.0.0.1:8000').trim().replace(/\/+$/, '');
}

async function pcManagerRequest(path, { method = 'GET', body, userId, signal, timeoutMs = 45000 } = {}) {
  const base = normalizeApiBase();
  const token = String(process.env.PCMANAGER_API_TOKEN || '').trim();
  if (!base || !token) throw new Error('电脑管家服务未配置');
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(userId ? trustedUserHeaders(userId) : {}),
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const requestSignal = signal || AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: requestSignal,
    });
  }
  catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('电脑管家服务连接失败');
  }
  let payload;
  try { payload = await response.json(); }
  catch { throw new Error(`电脑管家服务返回无效数据（HTTP ${response.status}）`); }
  if (!response.ok) {
    const message = String(payload?.error || payload?.msg || '').trim();
    const sessionMissing = response.status === 404 && /qr session not found|扫码会话不存在|当前协议下没有该扫码会话/i.test(message);
    const status = sessionMissing ? 410 : [400, 404, 409, 410, 422, 429].includes(response.status) ? response.status : 502;
    throw Object.assign(new Error(sessionMissing ? '二维码已失效，请重新生成' : message || `电脑管家服务请求失败（HTTP ${response.status}）`), { status });
  }
  return payload;
}

async function getPcManagerCode({ account, appId, signal } = {}) {
  const ref = String(account?.pcmanagerRef || '').trim();
  const userId = Number(account?.userId);
  if (!ref || !Number.isSafeInteger(userId) || userId < 1000)
    return { ok: false, error: '电脑管家账号绑定无效', kind: 'configuration' };
  try {
    const response = await pcManagerRequest('/integration/farm/pcmanager/get-code', {
      method: 'POST',
      userId,
      signal,
      body: { ref, app_id: String(appId || 'wx5306c5978fdb76e4') },
    });
    const code = String(response?.data?.result?.code || response?.result?.code || '').trim();
    if (!code) return { ok: false, error: '电脑管家未返回 Code', kind: 'temporary' };
    return { ok: true, code, source: 'pcmanager' };
  }
  catch (error) {
    if (signal?.aborted) throw error;
    const message = String(error?.message || '电脑管家取码失败');
    const kind = /账号不存在|账号标识无效|登录凭据|重新扫码|需要扫码|rescan|re-scan|scan again/i.test(message) ? 'rescan' : 'temporary';
    return { ok: false, error: message, kind };
  }
}

module.exports = { normalizeApiBase, pcManagerRequest, getPcManagerCode };
