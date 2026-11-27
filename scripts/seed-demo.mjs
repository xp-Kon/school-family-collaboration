import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// 只向已在运行的本地开发库写演示数据，不自己起停数据库，也不跑在生产
if (process.env.NODE_ENV === 'production') {
  console.error('演示数据脚本不允许在生产环境运行。');
  process.exit(1);
}
process.env.NODE_ENV = 'development';

const read = async path => {
  try { return JSON.parse(await readFile(resolve(path), 'utf8')); }
  catch (error) {
    throw new Error(`无法读取 ${path}，请先启动本地开发环境生成凭据。`, { cause: error });
  }
};
const url = (user, password, port, database) =>
  `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`;

const core = await read('.local/development/credentials.json');
const protectedCredentials = await read('.local/protected-development/credentials.json');
const { migrateAndSeed } = await import('../dist/packages/database/src/setup.js');
const { migrateAndSeedProtected } = await import('../dist/packages/protected-database/src/setup.js');

await migrateAndSeed(url('stsf_migrator', core.admin, 55432, 'stsf_synthetic'), core.app, core.worker, { demoData: true });
console.log('Core 演示数据已就绪（学校 A/B 全板块）。');
await migrateAndSeedProtected(url('stsf_protected_bootstrap', protectedCredentials.admin, 55433, 'postgres'), protectedCredentials.app, { demoData: true });
console.log('受限域演示案件已就绪（4 个阶段）。');
console.log('演示数据只在首次运行时写入；重复执行不会重复插入。');