import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

async function exists(path) {
  try { await access(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function availablePort(preferred) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(preferred, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function startLocalDatabase({ temporary = false, domain = 'core' } = {}) {
  if (process.env.NODE_ENV === 'production') throw new Error('本地合成数据启动器不允许用于生产环境。');
  const protectedDomain = domain === 'protected';
  const owner = protectedDomain ? 'stsf_protected_bootstrap' : 'stsf_migrator';
  const databaseName = protectedDomain ? 'stsf_protected' : 'stsf_synthetic';
  const runtimePrefix = protectedDomain ? 'stsf_protected' : 'stsf';
  const localRoot = resolve('.local');
  await mkdir(localRoot, { recursive: true });
  const directory = temporary ? await mkdtemp(join(localRoot, protectedDomain ? 'protected-test-' : 'test-')) : join(localRoot, protectedDomain ? 'protected-development' : 'development');
  await mkdir(directory, { recursive: true });
  const databaseDir = join(directory, 'postgres');
  const credentialsFile = join(directory, 'credentials.json');
  const initialized = await exists(join(databaseDir, 'PG_VERSION'));
  if (initialized && !(await exists(credentialsFile))) {
    throw new Error('已有数据库缺少本地凭据文件；为避免覆盖数据，启动已停止。');
  }
  let credentials;
  if (await exists(credentialsFile)) {
    credentials = JSON.parse(await readFile(credentialsFile, 'utf8'));
  } else {
    credentials = Object.fromEntries(['admin', 'app', 'worker'].map(key => [key, randomBytes(32).toString('hex')]));
    await writeFile(credentialsFile, JSON.stringify(credentials), { flag: 'wx', mode: 0o600 });
  }
  const port = await availablePort(temporary ? 0 : protectedDomain ? 55433 : 55432);
  const cluster = new EmbeddedPostgres({
    databaseDir,
    user: owner,
    password: credentials.admin,
    authMethod: 'scram-sha-256',
    port,
    persistent: true,
    createPostgresUser: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {},
  });
  if (!initialized) await cluster.initialise();
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const { pg_ctl: pgCtl } = await import(`@embedded-postgres/${platform}-${process.arch}`);
  await execute(pgCtl, ['-D', databaseDir, '-l', join(directory, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'], { timeout: 30000, windowsHide: true });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    await execute(pgCtl, ['-D', databaseDir, '-m', 'fast', '-w', 'stop'], { timeout: 30000, windowsHide: true });
    stopped = true;
  };
  const connectionUrl = (user, password, database = databaseName) => `postgresql://${user}:${password}@127.0.0.1:${port}/${database}`;
  const adminUrl = connectionUrl(owner, credentials.admin, protectedDomain ? 'postgres' : databaseName);
  const client = new pg.Client({ connectionString: connectionUrl(owner, credentials.admin, 'postgres') });
  try {
    await client.connect();
    const result = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
    if (!result.rowCount && !protectedDomain) await client.query(`CREATE DATABASE ${databaseName}`);
  } catch (error) {
    await stop();
    throw error;
  } finally {
    await client.end();
  }
  return {
    directory, adminUrl, inspectionUrl: connectionUrl(owner, credentials.admin), appPassword: credentials.app, workerPassword: credentials.worker, stop,
    appUrl: connectionUrl(`${runtimePrefix}_app`, credentials.app),
    workerUrl: connectionUrl(`${runtimePrefix}_worker`, credentials.worker),
  };
}

export function applyLocalEnvironment(database, { origin = 'http://127.0.0.1:5173' } = {}) {
  process.env.SYNTHETIC_DEMO = '1';
  process.env.NODE_ENV = 'development';
  process.env.WEB_ORIGIN = origin;
  process.env.DATABASE_URL = database.appUrl;
  process.env.WORKER_DATABASE_URL = database.workerUrl;
  process.env.SYNTHETIC_SCHOOL_IDS = '10000000-0000-4000-8000-000000000001,10000000-0000-4000-8000-000000000002';
}
