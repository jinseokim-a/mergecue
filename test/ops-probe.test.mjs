import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { probe, validateProbe, watch } from '../src/ops/probe.mjs';

async function listen(t, handler, create = createServer) {
  const server = create(handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    return closed;
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function checkSample({ at, latencyMs, ...fields }, expected, since) {
  assert.ok(Number.isInteger(at) && at >= since && at <= Date.now());
  assert.ok(Number.isInteger(latencyMs) && latencyMs >= 0);
  assert.deepEqual(fields, expected);
}

test('validation rejects ambiguous targets without disclosing the input', async () => {
  for (const url of [undefined, 7, '/private', '//127.0.0.1', 'http:127.0.0.1', 'http:///127.0.0.1',
    'file:///private', 'ftp://127.0.0.1', 'http://[private', 'http://127.0.0.1:65536', 'http://@127.0.0.1',
    'http://private@127.0.0.1', 'http://user:private@127.0.0.1', 'http://127.0.0.1/?private',
    'http://127.0.0.1/#private', 'http://127.0.0.1?', 'http://127.0.0.1#', 'http://127.0.0.1/\nprivate']) {
    assert.throws(() => validateProbe({ url }), error => {
      assert.doesNotMatch(String(error), /private|127\.0\.0\.1/);
      assert.equal(error.cause, undefined);
      return error instanceof TypeError;
    });
  }
  await assert.rejects(probe({ url: 'http://127.0.0.1/?private' }), TypeError);
});

test('probe and watch validate bounds, signal and callback before any request', async () => {
  const url = 'https://[::1]/health';
  validateProbe({ url, timeoutMs: 25, intervalMs: 100, checks: 1 });
  validateProbe({ url, timeoutMs: 60_000, intervalMs: 3_600_000, checks: 1_000_000 });
  validateProbe({ url, checks: Infinity });
  for (const [key, values] of Object.entries({
    timeoutMs: [24, 60_001, 25.5, '25', null], intervalMs: [99, 3_600_001, 100.5, NaN],
    checks: [0, 1_000_001, 1.5, '1', -Infinity], signal: [{}, null], onSample: [1, null],
  })) {
    for (const value of values) assert.throws(() => validateProbe({ url, [key]: value }), new RegExp(key, 'i'));
  }
  await assert.rejects(probe({ url, timeoutMs: 0 }), /timeoutMs/);
  await assert.rejects(watch({ url }), /onSample/);
});

test('GET reports only the completed observation, never supplied options or response content', async t => {
  let received, servedAt;
  const origin = await listen(t, (req, res) => {
    received = [req.method, req.url, Object.keys(req.headers).sort()];
    servedAt = Date.now();
    res.writeHead(299, { 'X-MergeCue-Version': '1.3.1', 'Set-Cookie': 'private' }).end('secret body');
  });
  const { signal } = new AbortController();
  const sample = await probe({ url: `${origin}/health`, method: 'POST', signal,
    headers: { Cookie: 'secret', Authorization: 'private' } });
  assert.deepEqual(received, ['GET', '/health', ['connection', 'host']]);
  checkSample(sample, { ok: true, status: 299, version: '1.3.1', error: null }, servedAt);
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
});

test('HTTP failures retain only a single safe version token within 128 characters', async t => {
  const valid = ['v2', 'a'.repeat(40), '1.2.3-rc.1+build_7', 'x'.repeat(128)];
  const invalid = ['', 'a'.repeat(129), 'v 2', 'v1,v2', 'v1/v2', 'café', '<script>', ['v1', 'v1'], ['v1', 'v2']];
  const cases = [...valid, ...invalid];
  const origin = await listen(t, (req, res) => {
    const version = cases[Number(req.url.slice(1))];
    res.writeHead(503, { 'x-mergecue-version': version }).end('private');
  });
  for (const [i, value] of cases.entries()) {
    const since = Date.now();
    const sample = await probe({ url: `${origin}/${i}` });
    const version = i < valid.length ? value : null;
    checkSample(sample, { ok: false, status: 503, version, error: 'http' }, since);
  }
});

test('a duplicate beyond the default header count still invalidates the version', async t => {
  const url = await listen(t, (req, res) => {
    const padding = Array(2000).fill(['X', '1']).flat();
    res.writeHead(200, ['X-MergeCue-Version', 'v1', ...padding, 'x-mergecue-version', 'v2']).end();
  });
  const since = Date.now();
  checkSample(await probe({ url }), { ok: true, status: 200, version: null, error: null }, since);
});

test('a redirect is an HTTP failure, not a second request', async t => {
  const paths = [];
  const url = await listen(t, (req, res) => {
    paths.push(req.url);
    if (req.url === '/') res.writeHead(302, { Location: '/private', 'X-MergeCue-Version': 'v2' });
    res.end();
  });
  const since = Date.now();
  checkSample(await probe({ url }), { ok: false, status: 302, version: 'v2', error: 'http' }, since);
  assert.deepEqual(paths, ['/']);
});

test('disconnects and malformed status lines yield redacted network failures', async t => {
  const origin = await listen(t, req => {
    if (req.url === '/drop') return req.socket.destroy();
    req.socket.end(`HTTP/1.1 ${req.url.slice(1)} private\r\nX-MergeCue-Version: v1\r\n\r\n`);
  });
  for (const path of ['drop', '000', '999']) {
    const since = Date.now();
    const sample = await probe({ url: `${origin}/${path}` });
    checkSample(sample, { ok: false, status: null, version: null, error: 'network' }, since);
  }
});

for (const status of [200, 101]) {
  test(`headers alone complete HTTP ${status} and close the unfinished socket`, { timeout: 4000 }, async t => {
    const closed = Promise.withResolvers();
    const url = await listen(t, (req, res) => {
      req.socket.once('close', closed.resolve);
      if (status === 101) res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'custom' }).flushHeaders();
      else res.write('never ends');
    });
    const since = Date.now();
    const sample = await probe({ url, timeoutMs: 1000 });
    const ok = status === 200;
    checkSample(sample, { ok, status, version: null, error: ok ? null : 'http' }, since);
    await closed.promise;
  });
}

test('the deadline includes a stalled TLS handshake and closes the socket', { timeout: 4000 }, async t => {
  const closed = Promise.withResolvers();
  const origin = await listen(t, socket => {
    socket.once('close', closed.resolve);
    socket.resume();
  }, createTcpServer);
  const { signal } = new AbortController();
  const since = Date.now();
  const sample = await probe({ url: origin.replace('http:', 'https:'), timeoutMs: 200, signal });
  checkSample(sample, { ok: false, status: null, version: null, error: 'timeout' }, since);
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
  await closed.promise;
});

test('watch serializes slow requests and awaits every callback, including the last', { timeout: 4000 }, async t => {
  const events = [];
  const url = await listen(t, (req, res) => {
    events.push('request');
    if (events.length > 1) res.writeHead(204).end();
  });
  const { signal } = new AbortController();
  const count = await watch({ url, signal, checks: 2, timeoutMs: 200, intervalMs: 100,
    async onSample(sample) {
      events.push(sample.error ?? sample.status);
      await nextTurn();
      events.push('processed');
    } });
  assert.equal(count, 2);
  assert.deepEqual(events, ['request', 'timeout', 'processed', 'request', 204, 'processed']);
  assert.deepEqual(getEventListeners(signal, 'abort'), []);
});

test('a pre-aborted signal prevents either entry point from issuing a request', async t => {
  const url = await listen(t, assert.fail);
  const signal = AbortSignal.abort(new Error(url));
  await assert.rejects(probe({ url, signal }), { name: 'AbortError' });
  assert.equal(await watch({ url, signal, onSample: assert.fail }), 0);
});

for (const run of [probe, watch]) {
  test(`${run.name} abort closes the active socket without reporting a failure`, { timeout: 4000 }, async t => {
    const controller = new AbortController();
    const closed = Promise.withResolvers();
    const url = await listen(t, req => {
      req.socket.once('close', closed.resolve);
      controller.abort(new Error(url));
    });
    const pending = run({ url, signal: controller.signal, onSample: assert.fail });
    if (run === watch) assert.equal(await pending, 0);
    else await assert.rejects(pending, error => {
      assert.equal(error.cause, undefined);
      assert.ok(!String(error).includes(url));
      return error.name === 'AbortError';
    });
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
    await closed.promise;
  });
}

test('watch starts immediately and aborts a long interval without another sample', { timeout: 4000 }, async t => {
  const controller = new AbortController();
  const url = await listen(t, (req, res) => res.end());
  const count = await watch({ url, signal: controller.signal, intervalMs: 3_600_000, onSample() {
    setImmediate(() => controller.abort());
  } });
  assert.equal(count, 1);
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});

test('watch propagates callback errors even if the callback also cancels', async t => {
  const controller = new AbortController();
  const url = await listen(t, (req, res) => res.end());
  const failure = new DOMException('callback failed', 'AbortError');
  await assert.rejects(watch({ url, signal: controller.signal, async onSample() {
    controller.abort();
    throw failure;
  } }), error => error === failure);
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), []);
});
