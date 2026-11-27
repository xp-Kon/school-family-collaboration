import { spawn } from 'node:child_process';
import { readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { startLocalDatabase, applyLocalEnvironment } from './local-database.mjs';
import { runtimeEnvironment, startApi } from './service-process.mjs';

let database;
let protectedDatabase;
let app;
let protectedApp;
let exitCode = 1;
const startedAt = new Date().toISOString();
try {
  database = await startLocalDatabase({ temporary: true });
  applyLocalEnvironment(database);
  const { migrateAndSeed } = await import('../dist/packages/database/src/setup.js');
  await migrateAndSeed(database.adminUrl, database.appPassword, database.workerPassword);
  protectedDatabase = await startLocalDatabase({ temporary: true, domain: 'protected' });
  const { migrateAndSeedProtected } = await import('../dist/packages/protected-database/src/setup.js');
  await migrateAndSeedProtected(protectedDatabase.adminUrl, protectedDatabase.appPassword);
  app = await startApi('core', runtimeEnvironment('core', database, process.env.WEB_ORIGIN));
  protectedApp = await startApi('protected', runtimeEnvironment('protected', protectedDatabase, process.env.WEB_ORIGIN));
  const files = (await readdir(resolve('tests/integration'))).filter(file => file.endsWith('.test.mjs')).sort().map(file => resolve('tests/integration', file));
  if (!files.length) throw new Error('未找到集成测试，不能视为通过。');
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=120000', ...files], {
    env: { ...runtimeEnvironment('core', database, process.env.WEB_ORIGIN), BASE_URL: app.url, WORKER_DATABASE_URL: database.workerUrl, TEST_ADMIN_DATABASE_URL: database.adminUrl,
      PROTECTED_BASE_URL: protectedApp.url, PROTECTED_DATABASE_URL: protectedDatabase.appUrl, TEST_PROTECTED_ADMIN_DATABASE_URL: protectedDatabase.inspectionUrl,
      TEST_PROTECTED_DATABASE_LOG_FILE: join(protectedDatabase.directory, 'postgres.log') },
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
  await writeFile(join(database.directory, 'test-output.txt'), Buffer.concat(output));
  await writeFile(join(database.directory, 'result.json'), JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), exitCode, tests: files.map(file => file.split(/[\\/]/).pop()), node: process.version, database: 'PostgreSQL 17.11', protectedDatabase: protectedDatabase.directory, scope: 'D1-D3, D4 protection and appointment collaboration slices; not complete D4 or P0 acceptance' }, null, 2));
  console.log(`本轮测试证据保存在 ${database.directory}；测试数据库独立于开发数据。`);
} catch (error) {
  // 失败必须体现在退出码上：写证据文件出错时子进程可能已经返回 0
  exitCode = 1;
  console.error(error.message || '测试启动失败。');
} finally {
  // 同 scripts/e2e.mjs：先停进程再停数据库
  const stopNamed = async (entries) => {
    const results = await Promise.allSettled(entries.map(([, promise]) => promise));
    return results
      .map((result, index) => (result.status === 'rejected' ? { name: entries[index][0], reason: result.reason } : null))
      .filter(Boolean);
  };
  const serviceFailures = await stopNamed([['core', app?.stop()], ['protected', protectedApp?.stop()]]);
  const databaseFailures = await stopNamed([['database', database?.stop()], ['protectedDatabase', protectedDatabase?.stop()]]);
  const failures = [...serviceFailures, ...databaseFailures];
  if (failures.length) {
    for (const failure of failures) console.error(`关闭失败：${failure.name} — ${failure.reason?.message ?? failure.reason}`);
    console.error('测试服务未能全部正常关闭。');
    exitCode = 1;
  }
  process.exitCode = exitCode;
}
