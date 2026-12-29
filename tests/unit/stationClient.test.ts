import { afterEach, expect, it, vi } from 'vitest';
import { StationClient } from '../../src/stationClient';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('bounds consecutive 429s with exponential delays and jitter', async () => {
  const client = new StationClient();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const sleep = vi.spyOn(client, 'sleep').mockResolvedValue();
  const fetch = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetch);
  expect(await client.read('url', vi.fn())).toBeUndefined();
  expect(sleep.mock.calls.flat()).toEqual([1250, 2250, 4250]);
  await client.read('url', vi.fn());
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each(['12', 'Thu, 01 Jan 1970 00:00:12 GMT'])('respects Retry-After %s and resumes', async header => {
  vi.useFakeTimers().setSystemTime(0);
  const client = new StationClient();
  const sleep = vi.spyOn(client, 'sleep').mockResolvedValue();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, {
    status: 429, headers: { 'Retry-After': header },
  })).mockResolvedValueOnce(Response.json([])));
  expect(await client.read('url', vi.fn())).toEqual([]);
  expect(sleep).toHaveBeenCalledWith(12000);
});

it('defers long cooldowns across polls and rejects error arrays', async () => {
  vi.useFakeTimers().setSystemTime(0);
  const client = new StationClient();
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, {
    status: 429, headers: { 'Retry-After': '180' },
  })).mockResolvedValueOnce(Response.json([], { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  await client.read('url', vi.fn());
  vi.setSystemTime(120000);
  await client.read('url', vi.fn());
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.setSystemTime(180000);
  expect(await client.read('url', vi.fn())).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('skips overlapping requests and cancels backoff at shutdown', async () => {
  const client = new StationClient();
  const fetch = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetch);
  const warn = vi.fn();
  const request = client.read('url', warn);
  await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  await client.read('url', warn);
  client.stop();
  await request;
  await client.read('url', warn);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [new TypeError('secret', { cause: { code: 'ENOTFOUND' } }), 'DNS lookup failed (ENOTFOUND)'],
  [new DOMException('secret', 'TimeoutError'), 'timed out'],
  [new SyntaxError('secret'), 'invalid JSON'],
  [{ name: 'secret', code: 'secret', cause: { code: 'secret' } }, 'request failed'],
])('reports a safe diagnostic for %j', async (failure, label) => {
  const warn = vi.fn();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
  await new StationClient().read('url?apiKey=secret', warn);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(label));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
});
