/**
 * The CDP-attach seam without a real browser: the factory rejects a non-chromium
 * browser, and a worker's start fails cleanly when the endpoint resolver yields nothing.
 * The end-to-end attach against a live Chrome is in tests/integration.
 */

import { describe, expect, it, vi } from 'vitest';
import { web, type WebConnectOptions } from '../../src/index.ts';
import { isPersistent, persistentContextLimit } from '../../src/options.ts';
import { webSettings } from '../../src/worker.ts';
import { startWorker } from '../helpers/harness.ts';

describe('web({ connect })', () => {
  it('rides a persistent context with persistent recovery, and names why a reset is refused', () => {
    const settings = webSettings({ connect: { cdpEndpoint: () => 'ws://localhost:0', reconnectEndpoint: () => 'ws://localhost:0' } }, undefined);
    expect(isPersistent(settings)).toBe(true);
    expect(persistentContextLimit(settings)).toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'context.storage.clear() is unavailable with connect.reconnectEndpoint: it replaces the browser context, and the context rides one persistent context',
    });
  });

  it('refuses launch overrides requiring a new context before requesting a persistent endpoint', async () => {
    const endpoint = vi.fn(() => 'ws://localhost:0');
    const { worker } = await startWorker({ connect: { cdpEndpoint: endpoint, reconnectEndpoint: endpoint } });
    const signal = AbortSignal.timeout(5_000);
    try {
      for (const options of [{ locale: 'de-DE' }, { timezoneId: 'Europe/Berlin' }]) {
        await expect(worker.launch({ signal, overrides: options })).rejects.toThrow(/persistent context/);
      }
      await expect(worker.launch({ signal, overrides: { dedicatedProcess: true } })).rejects.toThrow(/requires a local browser/);
      expect(endpoint).not.toHaveBeenCalled();
    } finally {
      await worker.dispose({ signal });
    }
  });

  it('creates contexts it can replace on an attach without persistent recovery', () => {
    expect(isPersistent(webSettings({ connect: { cdpEndpoint: () => 'ws://localhost:0' } }, undefined))).toBe(false);
  });

  it('rejects creation-time credentials, headers, user agent, locale, and time zone with persistent recovery', () => {
    const connect = { cdpEndpoint: () => 'ws://localhost:0', reconnectEndpoint: () => 'ws://localhost:0' };
    expect(() => web({ app: { url: 'https://app.example' }, connect, headers: { 'x-preview': 'synthetic' } })).toThrow(/persistent context/);
    expect(() => web({ app: { url: 'https://app.test', basicAuth: { username: 'user', password: 'synthetic' } }, connect }))
      .toThrow(/persistent context; app.basicAuth requires/);
    expect(() => web({ app: { url: 'https://app.example' }, connect, userAgent: 'synthetic playwright' })).toThrow(/persistent context/);
    expect(() => web({ app: { url: 'https://app.example' }, connect, locale: 'de-DE' })).toThrow(/persistent context; locale requires/);
    expect(() => web({ app: { url: 'https://app.example' }, connect, timezoneId: 'Europe/Berlin' })).toThrow(/persistent context; timezoneId requires/);
    expect(() => web({ app: { url: 'https://app.example' }, connect, deviceScaleFactor: 2 })).toThrow(/persistent context; deviceScaleFactor requires/);
  });

  it('rejects connect with a non-chromium browser as INVALID_CONFIG', () => {
    for (const browser of ['firefox', 'webkit'] as const) {
      expect(() => web({ app: { url: 'https://app.example' }, browser, connect: { cdpEndpoint: () => 'ws://x' } })).toThrowError(
        /chromium-only/,
      );
    }
  });

  it('rejects connect without a cdpEndpoint resolver as INVALID_CONFIG at config load, never echoing an endpoint', () => {
    const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) });
    const resolver = () => 'ws://localhost:0';
    const url = 'ws://host/devtools/browser/session-token';
    const connect = (value: unknown) => () => web({ app: { url: 'https://app.example' }, connect: value as WebConnectOptions });
    // reconnectEndpoint alone used to pass load and fail every attempt with "resolve is not a function".
    expect(connect({ reconnectEndpoint: resolver })).toThrow(refused(/requires cdpEndpoint.*reconnectEndpoint only reconnects/));
    expect(connect({})).toThrow(refused(/requires cdpEndpoint, the resolver that provisions the browser/));
    expect(connect({ cdpEndpoint: url })).toThrow(refused(/cdpEndpoint.*must be a resolver function.*got a string$/));
    expect(connect({ cdpEndpoint: resolver, reconnectEndpoint: url })).toThrow(refused(/reconnectEndpoint.*must be a resolver function.*got a string$/));
    expect(connect(url)).toThrow(refused(/connect.*must be a plain object.*got a string$/));
    expect(connect(null)).toThrow(refused(/must be a plain object.*got null$/));
    expect(connect([resolver])).toThrow(refused(/must be a plain object.*got an array$/));
    for (const value of [{ cdpEndpoint: url }, { cdpEndpoint: resolver, reconnectEndpoint: url }, url]) {
      expect(connect(value)).toThrow(expect.objectContaining({ message: expect.not.stringContaining('session-token') }));
    }
  });
});

describe('a worker attaching over CDP', () => {
  it('fails start with ENGINE_FAILURE when the endpoint resolves empty or the resolver throws, without touching a browser', async () => {
    await expect(startWorker({ connect: { cdpEndpoint: () => '   ' } })).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringContaining('connect.cdpEndpoint resolved to an empty CDP endpoint'),
    });
    const throwing = {
      connect: {
        cdpEndpoint: (): string => {
          throw new Error('vault down');
        },
      },
    };
    await expect(startWorker(throwing)).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('vault down'),
    });
  });

  it('hands the start signal to the resolver and cancels promptly while it is still pending', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const pending = startWorker({
      connect: {
        cdpEndpoint: (signal) => {
          seen = signal;
          return new Promise<string>(() => undefined);
        },
      },
    }, { signal: controller.signal });
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen!.aborted).toBe(false);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(seen!.aborted).toBe(true);
  });

  it('honours an already-aborted signal before resolving the endpoint', async () => {
    const controller = new AbortController();
    controller.abort();
    let resolved = 0;
    const options = {
      connect: {
        cdpEndpoint: (): string => {
          resolved += 1;
          return 'ws://localhost:0';
        },
      },
    };
    await expect(startWorker(options, { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(resolved).toBe(0);
  });
});
