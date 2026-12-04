import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { commandRollback, receiver, verifySignature } from '../rollback-webhook.mjs';

const SECRET = 'whsec-test';
const NOW = 1_764_756_000;

function sign(body, timestamp = String(NOW), secret = SECRET) {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

describe('verifySignature', () => {
  const body = '{"event":"remediation.execute"}';
  const check = (overrides) =>
    verifySignature({
      secret: SECRET,
      timestamp: String(NOW),
      body,
      signature: sign(body),
      nowSeconds: NOW,
      maxSkewSeconds: 300,
      ...overrides,
    });

  it('accepts ForgeFlow’s HMAC of "<timestamp>.<body>"', () => {
    assert.equal(check({}), true);
  });

  it('refuses another secret, another body, a stale or odd timestamp', () => {
    assert.equal(check({ signature: sign(body, String(NOW), 'other') }), false);
    assert.equal(check({ body: '{}' }), false);
    assert.equal(check({ nowSeconds: NOW + 301 }), false);
    assert.equal(check({ timestamp: 'soon' }), false);
    assert.equal(check({ signature: undefined }), false);
  });
});

describe('the receiver', () => {
  let server;
  let url;
  const calls = [];
  let fail = false;
  let release = null;

  before(async () => {
    server = createServer(
      receiver({
        secret: SECRET,
        now: () => NOW * 1000,
        log: () => {},
        rollback: async (target) => {
          calls.push(target);
          if (release) await release;
          if (fail) throw new Error('deploy script exited 1');
          return `now on ${target.version}`;
        },
      }),
    );
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  function post(key, { version = 'v1.4.2', signature } = {}) {
    const body = JSON.stringify({
      event: 'remediation.execute',
      idempotencyKey: key,
      environment: { name: 'production' },
      target: { version, sha: 'abc1234', ref: 'main' },
    });
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': key,
        'x-forgeflow-timestamp': String(NOW),
        'x-forgeflow-signature': signature ?? sign(body),
      },
      body,
    });
  }

  it('refuses a request ForgeFlow did not sign', async () => {
    const res = await post('k0', { signature: 'sha256=00' });
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0);
  });

  it('rolls back once per key, giving the same answer to a retry', async () => {
    const first = await post('k1');
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      status: 'done',
      version: 'v1.4.2',
      summary: 'now on v1.4.2',
    });
    const again = await post('k1');
    assert.equal(again.status, 200);
    assert.equal((await again.json()).replayed, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      version: 'v1.4.2',
      sha: 'abc1234',
      ref: 'main',
      environment: 'production',
      idempotencyKey: 'k1',
    });
  });

  it('asks a retry to wait while the same rollback runs', async () => {
    let done;
    release = new Promise((resolve) => (done = resolve));
    const first = post('k2');
    // Let the first request reach the rollback before the second arrives.
    while (calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await post('k2');
    assert.equal(second.status, 503);
    assert.equal(second.headers.get('retry-after'), '5');
    done();
    release = null;
    assert.equal((await first).status, 200);
  });

  it('answers 500 on a failure and tries again on the next attempt', async () => {
    fail = true;
    assert.equal((await post('k3')).status, 500);
    fail = false;
    assert.equal((await post('k3')).status, 200);
    assert.equal(calls.filter((c) => c.idempotencyKey === 'k3').length, 2);
  });
});

describe('commandRollback', () => {
  it('gives the command the target in its environment', async () => {
    const run = commandRollback('node -e "console.log(process.env.ROLLBACK_VERSION)"', 10_000);
    assert.equal(await run({ version: 'v9', idempotencyKey: 'k' }), 'v9');
  });

  it('fails with the command’s exit code and output', async () => {
    const run = commandRollback('node -e "console.error(\'nope\'); process.exit(3)"', 10_000);
    await assert.rejects(run({ version: 'v9', idempotencyKey: 'k' }), /exited 3: nope/);
  });
});
