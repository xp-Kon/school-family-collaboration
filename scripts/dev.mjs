import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { startLocalDatabase, applyLocalEnvironment } from './local-database.mjs';
import { runtimeEnvironment, startApi, stopProcess } from './service-process.mjs';

if (process.argv.includes('--help')) {
  console.log('npm run dev：编译后端，启动本机 PostgreSQL、Core API、模拟 Worker 和 Web。');
  console.log('Web http://127.0.0.1:5173；Core API 3000 / PostgreSQL 55432；受限 API 3002 / PostgreSQL 55433，均仅回环地址。');
  console.log('仅用于合成数据研发。两域凭据与数据库分别保存于被 Git 忽略的 .local/development 和 .local/protected-development。');
  console.log('Ctrl+C 正常关闭；再次启动保留数据。后端修改需重启，Web 支持热更新。');
}

let database;
let protectedDatabase;
let app;
let protectedApp;
let vite;
let worker;
let closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    if (vite) await vite.close();
    const services = await Promise.allSettled([stopProcess(worker), app?.stop(), protectedApp?.stop()]);
    const databases = await Promise.allSettled([database?.stop(), protectedDatabase?.stop()]);
    const failures = [...services, ...databases].filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), '本地服务未能全部正常关闭');
  })();
  return closing;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; }); });
}

if (!process.argv.includes('--help')) try {
  await promisify(execFile)(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.server.json'], { maxBuffer: 4 * 1024 * 1024 });
  database = await startLocalDatabase();
  applyLocalEnvironment(database);
  const { migrateAndSeed } = await import('../dist/packages/database/src/setup.js');
  await migrateAndSeed(database.adminUrl, database.appPassword, database.workerPassword, { demoData: true });
  protectedDatabase = await startLocalDatabase({ domain: 'protected' });
  const { migrateAndSeedProtected } = await import('../dist/packages/protected-database/src/setup.js');
  await migrateAndSeedProtected(protectedDatabase.adminUrl, protectedDatabase.appPassword, { demoData: true });
  const origin = 'http://127.0.0.1:5173';
  app = await startApi('core', runtimeEnvironment('core', database, origin), 3000);
  protectedApp = await startApi('protected', runtimeEnvironment('protected', protectedDatabase, origin), 3002);
  worker = fork(resolve('scripts/worker-host.mjs'), [], { env: runtimeEnvironment('worker', database, origin), execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  worker.once('exit', code => { if (!closing && code !== 0) console.error('Worker 已退出，业务仍可保存；模拟派发保持排队。'); });
  vite = await createServer({ configFile: resolve('apps/web/vite.config.ts') });
  await vite.listen();
  console.log('本地研发环境就绪：http://127.0.0.1:5173（仅合成数据，无真实消息发送）');
} catch (error) {
  console.error(error.stdout || error.message || '本地启动失败，请检查 .local 中的运行日志。');
  await close();
  process.exitCode = 1;
}
