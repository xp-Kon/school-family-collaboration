import { fork } from 'node:child_process';
import { resolve } from 'node:path';

export function runtimeEnvironment(domain, database, origin) {
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, { NODE_ENV: 'development', SYNTHETIC_DEMO: '1', WEB_ORIGIN: origin });
  if (domain === 'protected') env.PROTECTED_DATABASE_URL = database.appUrl;
  else {
    env.SYNTHETIC_SCHOOL_IDS = '10000000-0000-4000-8000-000000000001,10000000-0000-4000-8000-000000000002';
    if (domain === 'core') env.DATABASE_URL = database.appUrl;
    else if (domain === 'worker') env.WORKER_DATABASE_URL = database.workerUrl;
    else throw new Error('Unknown runtime domain');
  }
  return env;
}

export async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // 宽限期到了还没退就 SIGKILL，同时照旧报失败
      child.kill('SIGKILL');
      reject(new Error('Local service did not stop within 15 seconds'));
    }, 15000);
    child.once('close', () => { clearTimeout(timer); resolve(); });
    if (child.connected) child.send('shutdown', error => { if (error && child.exitCode === null) child.kill(); });
    else child.kill();
  });
}

export async function startApi(domain, env, port = 0) {
  const child = fork(resolve('scripts/service-host.mjs'), [domain, String(port)], { env, execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const actualPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); cleanup(); reject(new Error(`${domain} API startup timed out`)); }, 30000);
    const cleanup = () => { clearTimeout(timer); child.off('message', ready); child.off('error', failed); child.off('exit', exited); };
    const ready = message => {
      if (message?.type !== 'ready' || message.domain !== domain) return;
      cleanup(); resolve(message.port);
    };
    const failed = () => { cleanup(); reject(new Error(`${domain} API process failed`)); };
    const exited = () => { cleanup(); reject(new Error(`${domain} API exited before readiness`)); };
    child.on('message', ready);
    child.once('error', failed);
    child.once('exit', exited);
  });
  return { child, url: `http://127.0.0.1:${actualPort}`, stop: () => stopProcess(child) };
}
