import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoActorKeys } from '../../dist/packages/contracts/src/index.js';
import { createRateLimiter } from '../../dist/apps/core-api/src/rate-limit.js';
import { secureSessionCookie } from '../../dist/apps/core-api/src/security.js';
import { secureCookies } from '../../dist/apps/protected-api/src/security.js';
import { http, expectStatus, webOrigin } from './helpers.mjs';

test('local login cookie omits Secure by default', async () => {
  const result = await http('/v1/demo/login', { method: 'POST', body: { actorKey: demoActorKeys[0] } });
  expectStatus(result, 200);
  const session = result.headers.getSetCookie().find(cookie => cookie.startsWith('stsf_session='));
  assert.ok(session, 'login must set the core session cookie');
  assert.match(session, /;\s*HttpOnly\b/i);
  assert.doesNotMatch(session, /;\s*Secure\b/i, 'local loopback HTTP must not force Secure');
});

test('SESSION_COOKIE_SECURE overrides the NODE_ENV default in both APIs', () => {
  const saved = { secure: process.env.SESSION_COOKIE_SECURE, nodeEnv: process.env.NODE_ENV };
  try {
    process.env.NODE_ENV = 'development';
    delete process.env.SESSION_COOKIE_SECURE;
    assert.equal(secureSessionCookie(), false);
    assert.equal(secureCookies(), false);
    process.env.SESSION_COOKIE_SECURE = '1';
    assert.equal(secureSessionCookie(), true);
    assert.equal(secureCookies(), true);
    process.env.SESSION_COOKIE_SECURE = '0';
    assert.equal(secureSessionCookie(), false);
    assert.equal(secureCookies(), false);
    delete process.env.SESSION_COOKIE_SECURE;
    process.env.NODE_ENV = 'production';
    assert.equal(secureSessionCookie(), true);
    assert.equal(secureCookies(), true);
  } finally {
    if (saved.secure === undefined) delete process.env.SESSION_COOKIE_SECURE;
    else process.env.SESSION_COOKIE_SECURE = saved.secure;
    process.env.NODE_ENV = saved.nodeEnv;
  }
});

test('low per-IP thresholds return the unified 429 with Retry-After', async () => {
  const { runtimeEnvironment, startApi } = await import('../../scripts/service-process.mjs');
  const env = {
    ...runtimeEnvironment('core', { appUrl: process.env.DATABASE_URL }, process.env.WEB_ORIGIN ?? webOrigin),
    SESSION_COOKIE_SECURE: '1',
    RATE_LIMIT_REQUESTS_PER_MINUTE: '5',
    RATE_LIMIT_LOGINS_PER_MINUTE: '3',
  };
  const app = await startApi('core', env);
  try {
    const login = await fetch(`${app.url}/v1/demo/login`, {
      method: 'POST',
      headers: { Origin: process.env.WEB_ORIGIN ?? webOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorKey: demoActorKeys[0] }),
    });
    assert.equal(login.status, 200);
    const session = login.headers.getSetCookie().find(cookie => cookie.startsWith('stsf_session='));
    assert.ok(session, 'login must set the core session cookie');
    assert.match(session, /;\s*Secure\b/i, 'SESSION_COOKIE_SECURE=1 must mark the cookie Secure');

    let last;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      last = await fetch(`${app.url}/v1/health`, { headers: { Origin: process.env.WEB_ORIGIN ?? webOrigin } });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429, 'the sixth request from one IP must exceed the limit of five');
    assert.match(last.headers.get('retry-after') ?? '', /^\d+$/, '429 must carry Retry-After seconds');
    assert.ok(Number(last.headers.get('retry-after')) >= 1);
    const body = await last.json();
    assert.deepEqual(Object.keys(body).sort(), ['code', 'message', 'requestId']);
    assert.equal(body.code, 'RATE_LIMITED');
    assert.equal(typeof body.message, 'string');
    assert.equal(typeof body.requestId, 'string');
  } finally {
    await app.stop();
  }
});

test('rate limiter keeps keys independent, expires windows and stays bounded', () => {
  let clock = 0;
  const limiter = createRateLimiter({ limit: 2, maxKeys: 3, windowMs: 60_000, now: () => clock });
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, true);
  const denied = limiter.hit('a');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterSeconds, 60);
  assert.equal(limiter.hit('b').allowed, true, 'another key keeps its own window');
  assert.equal(limiter.size, 2);
  limiter.hit('c');
  limiter.hit('d');
  assert.ok(limiter.size <= 3, 'the map must never exceed maxKeys');
  clock = 60_001;
  assert.equal(limiter.hit('e').allowed, true);
  assert.ok(limiter.size <= 3, 'expired windows are swept before new keys are added');
});