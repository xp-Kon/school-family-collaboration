import { runWorkerOnce } from '../dist/apps/worker/src/index.js';
import { closePools } from '../dist/packages/database/src/pool.js';

let stopping = false;
let pending = Promise.resolve();
const timer = setInterval(() => {
  pending = pending.then(() => stopping ? undefined : runWorkerOnce()).catch(() => {
    console.error('模拟派发暂未完成，将按有界重试规则处理。');
  });
}, 1000);

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await pending;
  await closePools();
  if (process.connected) process.disconnect();
}

process.on('message', message => { if (message === 'shutdown') void stop(); });
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
process.on('disconnect', () => void stop());
