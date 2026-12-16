const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminPcManagerRoutes } = require('../src/controllers/admin-pcmanager-routes');

test('PCManager QR confirmation saves a WeChat account for both creation and reauthorization', async t => {
  const before = process.env.PCMANAGER_API_TOKEN;
  process.env.PCMANAGER_API_TOKEN = 'test-integration-token';
  t.after(() => {
    if (before === undefined) delete process.env.PCMANAGER_API_TOKEN;
    else process.env.PCMANAGER_API_TOKEN = before;
  });
  t.mock.method(globalThis, 'fetch', async url => ({ ok: true, status: 200, json: async () => ({ data:
    String(url).includes('/qr?') ? { session_id: 'session', image_base64: 'fixture-image' }
      : { id: 10, nickname: 'fixture' },
  }) }));
  for (const updating of [false, true]) {
    const routes = new Map();
    const accounts = updating ? [{ id: '1', userId: 1000, loginType: 'pcmanager', platform: 'wx', pcmanagerRef: '10' }] : [];
    const started = [];
    let saved;
    registerAdminPcManagerRoutes({
      app: Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, (path, ...handlers) => routes.set(`${method} ${path}`, handlers.at(-1))])),
      requireAdminToken() {}, getAccountsForUser: () => accounts, canAccessAccount: () => true,
      addOrUpdateAccount(account) {
        saved = account;
        assert.equal(account.platform, 'wx', 'WeChat Code must never be used on the QQ gateway');
        if (!updating) accounts.push({ ...account, id: '1' });
        return { accounts };
      },
      provider: { startAccount: id => started.push(id), isAccountRunning: () => false },
    });
    const request = async (path, body) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
      await routes.get(`post ${path}`)({ body, currentUser: { id: 1000, role: 'admin' } }, res);
      return res;
    };
    const created = await request('/api/pcmanager/qr/create', { ...(updating ? { accountId: '1' } : {}), proxyMode: 'direct' });
    assert.equal(created.statusCode, 200);
    const confirmed = await request('/api/pcmanager/qr/confirm', { sessionId: 'session' });
    assert.equal(confirmed.statusCode, 200, confirmed.body?.error);
    assert.equal(saved.platform, 'wx');
    assert.equal(saved.loginType, 'pcmanager');
    assert.equal(saved.code, '');
    assert.deepEqual(started, ['1']);
  }
});
