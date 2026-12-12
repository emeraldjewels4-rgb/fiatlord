import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './site-loveriver-entangle.worker.js';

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
