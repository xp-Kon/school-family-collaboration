import { createApp } from './app.js';
import { closePools } from '../../../packages/database/src/pool.js';

try {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local port');
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(port, '127.0.0.1');
  console.info(`Synthetic Core API listening on http://127.0.0.1:${port}/v1`);
} catch {
  // 关池子，否则连不上库时要重启本地 PG
  console.error('Core API startup refused; check synthetic mode and local database configuration');
  await closePools();
  process.exitCode = 1;
}
