import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { runtimeEnvironment, startApi, stopProcess } from '../../scripts/service-process.mjs';

const database = { appUrl: 'postgresql://test-app:synthetic@127.0.0.1:59999/test', workerUrl: 'postgresql://test-worker:synthetic@127.0.0.1:59999/test' };
const origin = 'http://127.0.0.1:5174';

test('runtime environments carry only their own role credential and exclude inherited secret/config overrides', () => {
  const names = ['DATABASE_URL', 'WORKER_DATABASE_URL', 'PROTECTED_DATABASE_URL', 'TEST_ADMIN_DATABASE_URL', 'TEST_PROTECTED_ADMIN_DATABASE_URL', 'PGPASSWORD', 'NODE_OPTIONS'];
  const previous = new Map(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = `synthetic-parent-${name}`;
    for (const [domain, expected] of [['core', 'DATABASE_URL'], ['worker', 'WORKER_DATABASE_URL'], ['protected', 'PROTECTED_DATABASE_URL']]) {
      const environment = runtimeEnvironment(domain, database, origin);
      assert.deepEqual(Object.keys(environment).filter(name => /(?:^|_)DATABASE_URL$/.test(name)), [expected]);
      assert.equal(environment[expected], domain === 'worker' ? database.workerUrl : database.appUrl);
      assert.equal(environment.WEB_ORIGIN, origin);
      assert.equal(environment.SYNTHETIC_DEMO, '1');
      assert.equal(environment.PGPASSWORD, undefined);
      assert.equal(environment.NODE_OPTIONS, undefined);
      assert.equal(environment.TEST_ADMIN_DATABASE_URL, undefined);
      assert.equal(environment.TEST_PROTECTED_ADMIN_DATABASE_URL, undefined);
    }
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('service hosts refuse cross-domain credentials before opening a listener without logging their values', async () => {
  for (const [domain, forbidden] of [['core', 'PROTECTED_DATABASE_URL'], ['protected', 'DATABASE_URL']]) {
    const env = { ...runtimeEnvironment(domain, database, origin), [forbidden]: 'postgresql://synthetic:never-log-this-marker@127.0.0.1:59998/other' };
    const child = fork(resolve('scripts/service-host.mjs'), [domain, '0'], { env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const output = [];
    const messages = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => output.push(chunk));
    child.on('message', message => messages.push(message));
    try {
      const [code] = await once(child, 'close', { signal: AbortSignal.timeout(10_000) });
      assert.notEqual(code, 0);
      assert.ok(!messages.some(message => message?.type === 'ready'));
      assert.ok(!Buffer.concat(output).toString().includes('never-log-this-marker'));
    } finally { await stopProcess(child); }
  }
});

test('Core and Protected APIs start as distinct child processes and close normally with independent credentials', async () => {
  const services = [];
  try {
    for (const [domain, name, route] of [['core', 'DATABASE_URL', '/v1/health'], ['protected', 'PROTECTED_DATABASE_URL', '/protected/v1/demo/actors']]) {
      assert.ok(process.env[name]);
      const url = new URL(process.env[name]);
      assert.equal(url.hostname, '127.0.0.1');
      assert.ok(!['55432', '55433'].includes(url.port));
      const service = await startApi(domain, runtimeEnvironment(domain, { appUrl: url.href }, process.env.WEB_ORIGIN));
      services.push(service);
      assert.notEqual(service.child.pid, process.pid);
      assert.equal((await fetch(`${service.url}${route}`, { signal: AbortSignal.timeout(10_000) })).status, 200);
    }
    assert.notEqual(services[0].child.pid, services[1].child.pid);
    assert.notEqual(services[0].url, services[1].url);
  } finally {
    const stopped = await Promise.allSettled(services.map(service => service.stop()));
    assert.ok(stopped.every(result => result.status === 'fulfilled'));
    for (const service of services) assert.equal(service.child.exitCode, 0);
  }
});
