const path = require('node:path');

const runtimeRoots = [
  'data', 'logs', 'core/data', 'core/logs', 'core/qq-login/native',
  'yyb-go/resource',
];
const generatedDirectories = new Set(['node_modules', '.git', 'test-results', 'playwright-report', 'coverage', '.cache']);

function isReleaseSourceAllowed(relative) {
  const name = relative.split(path.sep).join('/');
  if (name.split('/').some(part => generatedDirectories.has(part) || part === '..')) return false;
  if (runtimeRoots.some(root => name === root || name.startsWith(root + '/'))) return false;
  const basename = path.posix.basename(name);
  const privateEnv = /^\.env(?:\..*)?$/i.test(basename) && !/^\.env\.example$/i.test(basename);
  return !privateEnv && !/\.(log|db|sqlite|dmp)$/i.test(basename);
}

module.exports = { isReleaseSourceAllowed };
