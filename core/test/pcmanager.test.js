const test = require('node:test');
const assert = require('node:assert/strict');
const { getPcManagerCode, pcManagerRequest } = require('../src/services/pcmanager');

test('missing QR sessions retain expiration semantics instead of becoming a gateway failure', async t => {
  const before = process.env.PCMANAGER_API_TOKEN;
  process.env.PCMANAGER_API_TOKEN = 'private-token';
  t.after(() => {
    if (before === undefined) delete process.env.PCMANAGER_API_TOKEN;
    else process.env.PCMANAGER_API_TOKEN = before;
  });
  for (const message of ['qr session not found', '电脑管家扫码会话不存在', '当前协议下没有该扫码会话']) {
    t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 404, json: async () => ({ msg: message }) }));
    await assert.rejects(pcManagerRequest('/integration/farm/pcmanager/qr/session/poll', { userId: 1000 }), {
      status: 410, message: '二维码已失效，请重新生成',
    });
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 409, json: async () => ({ msg: '授权尚未完成' }) }));
  await assert.rejects(pcManagerRequest('/integration/farm/pcmanager/qr/session/confirm', { method: 'POST', userId: 1000 }), {
    status: 409, message: '授权尚未完成',
  });
});

test('Code request uses the farm integration route and unwraps the service envelope', async t => {
  const before = { url: process.env.PCMANAGER_API_URL, token: process.env.PCMANAGER_API_TOKEN };
  process.env.PCMANAGER_API_URL = 'http://pcmanager.fixture';
  process.env.PCMANAGER_API_TOKEN = 'private-integration-token';
  t.after(() => {
    if (before.url === undefined) delete process.env.PCMANAGER_API_URL; else process.env.PCMANAGER_API_URL = before.url;
    if (before.token === undefined) delete process.env.PCMANAGER_API_TOKEN; else process.env.PCMANAGER_API_TOKEN = before.token;
  });

  let request;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { result: { code: 'fresh-code' } } }) };
  });
  const result = await getPcManagerCode({
    account: { userId: 1000, pcmanagerRef: 'private-account-ref' },
    appId: 'wx-test-app',
  });
  assert.deepEqual(result, { ok: true, code: 'fresh-code', source: 'pcmanager' });
  assert.equal(request.url, 'http://pcmanager.fixture/integration/farm/pcmanager/get-code');
  assert.equal(request.init.headers.Authorization, 'Bearer private-integration-token');
  assert.equal(request.init.headers['X-Farm-User-ID'], '1000');
  assert.equal(request.body.ref, 'private-account-ref');
  assert.equal(request.body.app_id, 'wx-test-app');
});

test('expired PCManager credentials request a rescan and never expose integration tokens', async t => {
  const before = { url: process.env.PCMANAGER_API_URL, token: process.env.PCMANAGER_API_TOKEN };
  process.env.PCMANAGER_API_URL = 'http://pcmanager.fixture';
  process.env.PCMANAGER_API_TOKEN = 'private-token';
  t.after(() => {
    if (before.url === undefined) delete process.env.PCMANAGER_API_URL; else process.env.PCMANAGER_API_URL = before.url;
    if (before.token === undefined) delete process.env.PCMANAGER_API_TOKEN; else process.env.PCMANAGER_API_TOKEN = before.token;
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 409, json: async () => ({ code: 409, msg: '请重新扫码' }) }));
  const result = await getPcManagerCode({ account: { userId: 1000, pcmanagerRef: 'ref' } });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'rescan');
  assert.doesNotMatch(JSON.stringify(result), /private-token|Bearer/);
});

test('unbound accounts do not make a Code request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('unexpected request'); });
  const result = await getPcManagerCode({ account: { userId: 1001, pcmanagerRef: '' } });
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'configuration');
  assert.equal(calls, 0);
});
