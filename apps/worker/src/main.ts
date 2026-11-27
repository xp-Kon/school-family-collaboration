import { setTimeout } from 'node:timers/promises';
import { closePools } from '../../../packages/database/src/pool.js';
import { runWorkerOnce } from './index.js';

let stopping = false;
process.once('SIGINT', () => { stopping = true; });
process.once('SIGTERM', () => { stopping = true; });
try {
  while (!stopping) {
    await runWorkerOnce();
    if (!stopping) await setTimeout(500);
  }
} catch {
  console.error('Synthetic Worker stopped; check local database configuration');
  process.exitCode = 1;
} finally {
  await closePools();
}
