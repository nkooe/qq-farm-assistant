const { trustedUserHeaders } = require('./user-identity');

function resolveProxyStoreConfig() {
  return {
    apiBase: String(process.env.PROXY_STORE_API_URL || '').trim().replace(/\/+$/, ''),
    apiKey: String(process.env.PROXY_STORE_API_TOKEN || '').trim(),
  };
}

async function callProxyStoreApi(path, init = {}, userId) {
  const { apiBase, apiKey } = resolveProxyStoreConfig();
  if (!apiBase || !apiKey) return { ok: false, error: '代理配置服务未配置' };
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    ...(init.headers || {}),
    ...(userId ? trustedUserHeaders(userId) : {}),
  };
  if (init.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  try {
    const response = await fetch(`${apiBase}${path}`, {
      ...init,
      headers,
      signal: init.signal || AbortSignal.timeout(15000),
    });
    let payload;
    try { payload = await response.json(); }
    catch { return { ok: false, error: `代理配置服务返回无效数据（HTTP ${response.status}）` }; }
    if (!response.ok || !payload || typeof payload !== 'object') {
      return { ok: false, error: `代理配置请求失败（HTTP ${response.status}）` };
    }
    if (Object.hasOwn(payload, 'code')) {
      if (payload.code !== 0) return { ok: false, error: String(payload.msg || '代理配置请求失败') };
      return { ok: true, data: payload.data };
    }
    return { ok: true, data: payload };
  }
  catch (error) {
    if (init.signal?.aborted) throw error;
    return { ok: false, error: '代理配置服务连接失败' };
  }
}

module.exports = { resolveProxyStoreConfig, callProxyStoreApi };
