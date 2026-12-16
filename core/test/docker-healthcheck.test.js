const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const run = promisify(execFile);

test('container health checks the main panel and proxy store rather than only the main page', async (t) => {
  let mainStatus = 200;
  let pcmanagerStatus = 200;
  let pcmanagerOK = true;
  const main = http.createServer((_req, res) => { res.writeHead(mainStatus); res.end('panel'); });
  let proxyStoreMode = 'proxy-store-only';
  const proxyStore = http.createServer((_req, res) => { res.writeHead(pcmanagerStatus); res.end(JSON.stringify({ data: { ok: pcmanagerOK, mode: proxyStoreMode } })); });
  for (const server of [main, proxyStore]) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
  }
  const verify = () => run(process.execPath, [path.join(__dirname, '../docker/healthcheck.js')], {
    env: { ...process.env, ADMIN_PORT: String(main.address().port), PROXY_STORE_PORT: String(proxyStore.address().port) },
    timeout: 8000,
  });
  await verify();
  pcmanagerStatus = 503;
  await assert.rejects(verify(), err => err.code === 1);
  pcmanagerStatus = 200;
  pcmanagerOK = false;
  await assert.rejects(verify(), err => err.code === 1);
  pcmanagerOK = true;
  proxyStoreMode = 'full';
  await assert.rejects(verify(), err => err.code === 1);
  proxyStoreMode = 'proxy-store-only';
  mainStatus = 503;
  await assert.rejects(verify(), err => err.code === 1);
});
