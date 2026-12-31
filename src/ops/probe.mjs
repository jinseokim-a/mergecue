import { addAbortListener } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

const versionToken = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export function validateProbe(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Expected probe options.');
  }
  const { url, timeoutMs = 3000, intervalMs = 5000, checks = Infinity, signal, onSample } = options;
  // Check the raw authority and delimiters too: URL normalizes empty userinfo, queries and fragments.
  const target = typeof url === 'string' && /^https?:\/\/[^/@]+(?:\/|$)/i.test(url) &&
    !/[\\?#\s\p{Cc}]/u.test(url) && URL.parse(url);
  if (!target || target.port === '0') {
    throw new TypeError('Expected an absolute HTTP(S) URL without credentials, query or fragment.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 25 || timeoutMs > 60_000) {
    throw new RangeError('timeoutMs must be an integer from 25 to 60000.');
  }
  if (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 3_600_000) {
    throw new RangeError('intervalMs must be an integer from 100 to 3600000.');
  }
  if (checks !== Infinity && (!Number.isInteger(checks) || checks < 1 || checks > 1_000_000)) {
    throw new RangeError('checks must be an integer from 1 to 1000000 or Infinity.');
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal.');
  if (onSample !== undefined && typeof onSample !== 'function') throw new TypeError('Expected an onSample function.');
  return { url: target, timeoutMs, intervalMs, checks, signal, onSample };
}

async function observe({ url, timeoutMs, signal }) {
  if (signal?.aborted) return null;
  const start = performance.now();
  const client = url.protocol === 'https:' ? https : http;
  const { promise, resolve, reject } = Promise.withResolvers();
  // A socket idle timeout would miss DNS and allow a slow trickle of headers forever.
  const timer = setTimeout(resolve, timeoutMs, { error: 'timeout' });
  const abort = signal && addAbortListener(signal, () => resolve(null));
  let request, result;

  function headers(response) {
    response.destroy(); // The body may be unbounded. Never read it or reuse the socket.
    const status = response.statusCode;
    // Node also parses invalid three-digit codes such as 000 and 999.
    if (status < 100 || status > 599) return resolve({ error: 'network' });
    const values = response.headersDistinct['x-mergecue-version'];
    const version = values?.length === 1 && versionToken.test(values[0]) ? values[0] : null;
    resolve({ status, version, error: status >= 200 && status < 300 ? null : 'http' });
  }

  try {
    // A one-shot agent avoids the global pool and its environment proxy settings.
    request = client.get(url, {
      agent: false, rejectUnauthorized: true, insecureHTTPParser: false, maxHeaderSize: 16_384,
    });
    request.maxHeadersCount = 0; // Bound bytes, not pairs: don't silently lose a duplicate version.
    request.once('response', headers);
    request.once('upgrade', headers);
    request.on('error', reject);
    result = await promise;
  } catch (error) {
    // Both synchronous setup and asynchronous transport errors can include the target.
    if (!(error instanceof Error)) throw error;
    result = { error: 'network' };
  } finally {
    clearTimeout(timer);
    abort?.[Symbol.dispose]();
    request?.destroy();
  }
  if (!result || signal?.aborted) return null;
  const { status = null, version = null, error } = result;
  const latencyMs = Math.round(performance.now() - start);
  return { at: Date.now(), ok: error === null, status, latencyMs, version, error };
}

export async function probe(options) {
  const sample = await observe(validateProbe(options));
  if (!sample) throw new DOMException('Probe aborted.', 'AbortError');
  return sample;
}

export async function watch(options) {
  const settings = validateProbe(options);
  const { intervalMs, checks, signal, onSample } = settings;
  if (!onSample) throw new TypeError('Expected an onSample function.');
  let completed = 0;
  while (completed < checks && !signal?.aborted) {
    if (completed) {
      try {
        await delay(intervalMs, undefined, { signal });
      } catch (error) {
        if (signal?.aborted && error.name === 'AbortError') break;
        throw error;
      }
    }
    const sample = await observe(settings);
    if (!sample || signal?.aborted) break;
    await onSample(sample);
    completed++;
  }
  return completed;
}
