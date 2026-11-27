import { fork, spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { startLocalDatabase, applyLocalEnvironment } from './local-database.mjs';
import { runtimeEnvironment, startApi, stopProcess } from './service-process.mjs';

let database;
let protectedDatabase;
let app;
let protectedApp;
let vite;
let worker;
let exitCode = 1;
const startedAt = new Date().toISOString();
try {
  database = await startLocalDatabase({ temporary: true });
  const origin = 'http://127.0.0.1:5174';
  applyLocalEnvironment(database, { origin });
  const { migrateAndSeed } = await import('../dist/packages/database/src/setup.js');
  await migrateAndSeed(database.adminUrl, database.appPassword, database.workerPassword);
  protectedDatabase = await startLocalDatabase({ temporary: true, domain: 'protected' });
  const { migrateAndSeedProtected } = await import('../dist/packages/protected-database/src/setup.js');
  await migrateAndSeedProtected(protectedDatabase.adminUrl, protectedDatabase.appPassword);
  app = await startApi('core', runtimeEnvironment('core', database, origin), 3001);
  protectedApp = await startApi('protected', runtimeEnvironment('protected', protectedDatabase, origin));
  worker = fork(resolve('scripts/worker-host.mjs'), [], { env: runtimeEnvironment('worker', database, origin), execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  vite = await createServer({
    configFile: resolve('apps/web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 5174, strictPort: true, proxy: {
      '/v1': { target: app.url, changeOrigin: false },
      '/protected/v1': { target: protectedApp.url, changeOrigin: false },
    } },
  });
  await vite.listen();
  const child = spawn(process.execPath, [resolve('node_modules/playwright/cli.js'), 'test', '--reporter=list,json', '--output', join(database.directory, 'browser-artifacts'), ...process.argv.slice(2)], {
    env: { ...runtimeEnvironment('core', database, origin), E2E_BASE_URL: origin, PLAYWRIGHT_BASE_URL: origin, BASE_URL: origin,
      WORKER_DATABASE_URL: database.workerUrl, TEST_ADMIN_DATABASE_URL: database.adminUrl, PROTECTED_BASE_URL: origin,
      PROTECTED_DATABASE_URL: protectedDatabase.appUrl, TEST_PROTECTED_ADMIN_DATABASE_URL: protectedDatabase.inspectionUrl,
      PLAYWRIGHT_JSON_OUTPUT_FILE: join(database.directory, 'browser-report.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  for (const [stream, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    stream.on('data', chunk => { output.push(chunk); destination.write(chunk); });
  }
  exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
  await writeFile(join(database.directory, 'browser-output.txt'), Buffer.concat(output));
  await writeFile(join(database.directory, 'result.json'), JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), exitCode, arguments: process.argv.slice(2), node: process.version, protectedDatabase: protectedDatabase.directory, scope: 'D1-D3, D4 protection and appointment collaboration slices; not complete D4 or P0 acceptance' }, null, 2));
  console.log(`本轮浏览器验收证据保存在 ${database.directory}；测试数据库独立于开发数据。`);
} catch (error) {
  // 异常要反映到退出码，否则验收失败会被当成通过
  exitCode = 1;
  console.error(error.message || '浏览器验收启动失败。');
} finally {
  if (vite) await vite.close();
  // 先停进程再停数据库：数据库先关会让还持连接的进程 stop() 报错
  const stopNamed = async (entries) => {
    const results = await Promise.allSettled(entries.map(([, promise]) => promise));
    return results
      .map((result, index) => (result.status === 'rejected' ? { name: entries[index][0], reason: result.reason } : null))
      .filter(Boolean);
  };
  const serviceFailures = await stopNamed([['worker', stopProcess(worker)], ['core', app?.stop()], ['protected', protectedApp?.stop()]]);
  const databaseFailures = await stopNamed([['database', database?.stop()], ['protectedDatabase', protectedDatabase?.stop()]]);
  const failures = [...serviceFailures, ...databaseFailures];
  if (failures.length) {
    for (const failure of failures) console.error(`关闭失败：${failure.name} — ${failure.reason?.message ?? failure.reason}`);
    console.error('浏览器验收服务未能全部正常关闭。');
    exitCode = 1;
  }
  process.exitCode = exitCode;
}
