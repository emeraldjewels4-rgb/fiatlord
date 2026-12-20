import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { supabaseDatabaseClient, supabaseDatabaseRoute } from './site-fiatlord.worker.js';

test('Supabase session route verifies tokens and keeps responses private', async () => {
  const env = { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable-key' };
  const request = (token, method = 'GET') => new Request('https://app.example/api/supabase/session', {
    method, headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('unexpected network call'); };
    assert.equal((await worker.fetch(request(), env)).status, 401);
    assert.equal((await worker.fetch(request('fixture'), {})).status, 503);
    assert.equal((await worker.fetch(request('fixture', 'POST'), env)).status, 405);
    let calls = 0;
    globalThis.fetch = async (url, options) => {
      calls++;
      assert.equal(String(url), 'https://fixture.supabase.co/auth/v1/user');
      const headers = new Headers(options.headers);
      assert.equal(headers.get('apikey'), env.SUPABASE_PUBLISHABLE_KEY);
      assert.equal(headers.get('authorization'), 'Bearer fixture');
      return Response.json({ id: 'verified-user', email: 'private@example.com' });
    };
    const result = await worker.fetch(request('fixture'), env);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await result.json(), { ok: true, user: { id: 'verified-user' } });
    assert.equal(calls, 1);
    globalThis.fetch = async () => Response.json({ msg: 'invalid token' }, { status: 401 });
    assert.equal((await worker.fetch(request('bad'), env)).status, 401);
    globalThis.fetch = async () => Response.json({ msg: 'upstream down' }, { status: 503 });
    assert.equal((await worker.fetch(request('fixture'), env)).status, 502);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Supabase database route checks the Data API with the server secret key', async () => {
  const env = { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fixture-key' };
  const request = (method = 'GET', pathname = '/api/supabase/database') =>
    new Request(`https://app.example${pathname}`, { method });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('unexpected network call'); };
    assert.equal((await worker.fetch(request('POST'), env)).status, 405);
    assert.equal((await worker.fetch(request(), {})).status, 503);
    assert.equal((await worker.fetch(request(), {
      SUPABASE_URL: env.SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable-key',
    })).status, 503);
    assert.equal((await worker.fetch(request(), {
      SUPABASE_URL: 'not-a-url',
      SUPABASE_SECRET_KEY: env.SUPABASE_SECRET_KEY,
    })).status, 503);

    let calls = 0;
    globalThis.fetch = async (url, options) => {
      calls++;
      assert.equal(String(url), 'https://fixture.supabase.co/rest/v1/');
      assert.equal(options.method, 'GET');
      const headers = new Headers(options.headers);
      assert.equal(headers.get('apikey'), env.SUPABASE_SECRET_KEY);
      assert.equal(headers.get('authorization'), `Bearer ${env.SUPABASE_SECRET_KEY}`);
      assert.equal(headers.get('accept'), 'application/openapi+json');
      return Response.json({ swagger: '2.0', paths: { private_table: {} } });
    };
    const result = await worker.fetch(request(), env);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    const text = await result.text();
    const body = JSON.parse(text);
    assert.equal(body.ok, true);
    assert.equal(body.database.connected, true);
    assert.equal(body.checkedAt, new Date(body.checkedAt).toISOString());
    assert.ok(!text.includes(env.SUPABASE_SECRET_KEY));
    assert.ok(!text.includes('private_table'));
    assert.equal(calls, 1);

    const slash = await worker.fetch(request('GET', '/api/supabase/database/'), env);
    assert.equal(slash.status, 200);
    assert.deepEqual(await slash.json(), body);
    assert.equal(calls, 1);

    let queryCalls = 0;
    globalThis.fetch = async (url, options) => {
      queryCalls++;
      assert.equal(String(url), 'https://fixture.supabase.co/rest/v1/notes?select=*');
      const headers = new Headers(options.headers);
      assert.equal(headers.get('apikey'), env.SUPABASE_SECRET_KEY);
      assert.equal(headers.get('authorization'), `Bearer ${env.SUPABASE_SECRET_KEY}`);
      return Response.json([{ id: 7, body: 'row' }]);
    };
    const client = supabaseDatabaseClient(env);
    const { data, error } = await client.from('notes').select('*');
    assert.equal(error, null);
    assert.deepEqual(data, [{ id: 7, body: 'row' }]);
    assert.equal(queryCalls, 1);
    assert.equal(supabaseDatabaseClient({
      SUPABASE_URL: env.SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: 'fixture-publishable-key',
    }), null);

    const env2 = { SUPABASE_URL: 'https://fixture2.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_cache-key' };
    const check = (now) => supabaseDatabaseRoute(request(), env2, now);
    let cacheCalls = 0;
    globalThis.fetch = async () => {
      cacheCalls++;
      return Response.json({ swagger: '2.0', paths: {} });
    };
    const first = await check(1000);
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.checkedAt, new Date(1000).toISOString());
    assert.equal(cacheCalls, 1);

    globalThis.fetch = async () => { throw new Error('cached answer must not call'); };
    const cached = await check(5000);
    assert.equal(cached.status, 200);
    assert.deepEqual(await cached.json(), firstBody);
    assert.equal(cacheCalls, 1);

    globalThis.fetch = async () => {
      cacheCalls++;
      return Response.json({ message: 'Forbidden' }, { status: 403 });
    };
    const rejected = await check(17000);
    assert.equal(rejected.status, 502);
    const rejectedBody = await rejected.json();
    assert.equal(rejectedBody.error, 'Supabase database rejected the configured key');
    assert.equal(rejectedBody.checkedAt, new Date(17000).toISOString());
    assert.equal(cacheCalls, 2);

    let downCalls = 0;
    globalThis.fetch = async () => {
      downCalls++;
      return new Response('upstream down', { status: 503 });
    };
    const down = await check(34000);
    assert.equal(down.status, 502);
    assert.equal((await down.json()).error, 'Supabase database unavailable');
    assert.equal(downCalls, 1);

    let offlineCalls = 0;
    globalThis.fetch = async () => { offlineCalls++; throw new TypeError('network down'); };
    const offline = await check(51000);
    assert.equal(offline.status, 502);
    assert.equal((await offline.json()).error, 'Supabase database unavailable');
    assert.equal(offlineCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
