const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminAccountRoutes } = require('../src/controllers/admin-account-routes');

function harness() {
  const accounts = [{ id: '1', userId: 1000, name: 'A', loginType: 'pcmanager', pcmanagerRef: 'private-ref', autoStart: false }];
  const routes = new Map();
  const calls = [];
  registerAdminAccountRoutes({
    app: {
      get(path, handler) { routes.set(`GET ${path}`, handler); },
      post(path, handler) { routes.set(`POST ${path}`, handler); },
      delete(path, handler) { routes.set(`DELETE ${path}`, handler); },
    },
    provider: {
      getAccounts: () => ({ accounts }),
      isAccountRunning: () => false,
      startAccount: id => calls.push(['start', id]),
      restartAccount: id => calls.push(['restart', id]),
      stopAccount: id => calls.push(['stop', id]),
    },
    getAccountsForUser: () => accounts,
    canAccessAccount: () => true,
    resolveAccountReference: id => String(id),
    findAccountByRef: (items, id) => items.find(item => item.id === String(id)),
    addOrUpdateAccount: account => {
      calls.push(['save', account]);
      if (account.id) Object.assign(accounts.find(item => item.id === account.id), account);
      else accounts.push({ autoStart: true, ...account, id: String(accounts.length + 1) });
      return { accounts };
    },
  });
  const request = (method, path, body = {}) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    return Promise.resolve(routes.get(`${method} ${path}`)({ currentUser: { id: 1000, role: 'admin' }, body }, res)).then(() => res);
  };
  return { accounts, calls, request };
}

test('legacy application treasure login records are rejected at the account API', async () => {
  const h = harness();
  const result = await h.request('POST', '/api/accounts', { name: 'legacy', loginType: 'yyb', code: 'old-code' });
  assert.equal(result.statusCode, 400);
  assert.match(result.body.error, /旧版登录方式已移除/);
  assert.equal(h.accounts.length, 1);
  assert.deepEqual(h.calls, []);
});

test('browser account edits cannot supply a PCManager reference or external provider', async () => {
  const h = harness();
  const result = await h.request('POST', '/api/accounts', { id: '1', pcmanagerRef: 'forged' });
  assert.equal(result.statusCode, 400);
  assert.deepEqual(h.calls, []);
  const changeProvider = await h.request('POST', '/api/accounts', { id: '1', loginType: 'manual', code: 'forged-code' });
  assert.equal(changeProvider.statusCode, 400);
  assert.match(changeProvider.body.error, /请使用扫码更新/);
  const provider = await h.request('POST', '/api/accounts', { id: '1', provider: 'thirdparty' });
  assert.equal(provider.statusCode, 400);
  assert.equal(h.accounts[0].pcmanagerRef, 'private-ref');
});

test('account list hides the external PCManager reference', async () => {
  const h = harness();
  const result = await h.request('GET', '/api/accounts');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.data.accounts[0].pcmanagerRef, undefined);
  assert.doesNotMatch(JSON.stringify(result.body), /private-ref/);
});
