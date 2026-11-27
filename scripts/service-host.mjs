const [domain, rawPort] = process.argv.slice(2);
const port = Number(rawPort);
if (!['core', 'protected'].includes(domain) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid local service selection');
const allowedDatabase = domain === 'core' ? 'DATABASE_URL' : 'PROTECTED_DATABASE_URL';
if (Object.keys(process.env).some(key => /(?:^|_)DATABASE_URL$/.test(key) && key !== allowedDatabase)) throw new Error('Unexpected cross-domain database credential');

let app;
let closePools = async () => {};
let stopping;
async function stop() {
  if (stopping) return stopping;
  stopping = (async () => {
    try {
      if (app) {
        // app.close() 只等连接自然结束，SSE 和 keep-alive 会让它一直等到超时，
        // 所以先断开所有连接再关服务
        const server = app.getHttpServer();
        server.closeAllConnections?.();
        await app.close();
        console.log(`[service-host:${domain}] HTTP 服务已关闭`);
      }
    }
    finally {
      await closePools();
      console.log(`[service-host:${domain}] 连接池已关闭`);
      if (process.connected) process.disconnect();
      // 兜底：关闭流程走完但事件循环还被句柄占着时，不让子进程挂成孤儿
      const exitGuard = setTimeout(() => { console.log(`[service-host:${domain}] 仍有残留句柄，退出进程`); process.exit(0); }, 3000);
      exitGuard.unref?.();
    }
  })();
  return stopping;
}
process.on('message', message => { if (message === 'shutdown') { console.log(`[service-host:${domain}] 收到 shutdown，开始关闭`); void stop(); } });
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
process.on('disconnect', () => { void stop(); });

try {
  if (domain === 'core') {
    const application = await import('../dist/apps/core-api/src/app.js');
    closePools = (await import('../dist/packages/database/src/pool.js')).closePools;
    app = await application.createApp();
  } else {
    const application = await import('../dist/apps/protected-api/src/app.js');
    closePools = (await import('../dist/packages/protected-database/src/pool.js')).closeProtectedPools;
    app = await application.createProtectedApp();
  }
  if (stopping) {
    await app.close();
    await closePools();
  } else {
    await app.listen(port, '127.0.0.1');
    const address = app.getHttpServer().address();
    if (process.connected) process.send({ type: 'ready', domain, port: address.port });
  }
} catch {
  console.error(`${domain} API 启动失败；未开放服务。`);
  process.exitCode = 1;
  await stop();
}
