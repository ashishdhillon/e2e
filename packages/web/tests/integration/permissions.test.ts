/**
 * A web target's `app.permissions` in a real browser: headless Chromium
 * refuses the clipboard to a page unless the target grants it, by name or
 * with `'all'`, and a grant holds on every context a handle opens. Driven through the engine,
 * as core drives it.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppPermissionState } from '@e2e-dev/core/engine';
import { type WebEngine } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { Connection } from '../../src/chromium/cdp/connection.ts';
import { testPage, appAt, call, openHandle, startWorker, type OpenedHandle, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

/** One worker for a target granting some permissions, and the handle it opened. */
interface Booted {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  opened: OpenedHandle;
}

describe('app permissions', () => {
  let app: FixtureApp;

  beforeAll(async () => {
    app = await startFixtureApp();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Starts one worker for a target granting `permissions` and opens a handle. */
  async function boot(permissions?: Readonly<Record<string, AppPermissionState>> | 'all'): Promise<Booted> {
    const declared = permissions === undefined ? {} : { permissions };
    const { engine, worker } = await startWorker({}, { app: appAt(app.url, { declared }) });
    return { engine, worker, opened: await openHandle(worker) };
  }

  async function shutdown(booted: Booted): Promise<void> {
    await booted.opened.close();
    await booted.worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }

  /** Opens the app and copies `text` through the async clipboard, reading it back: the text, or the error the page got. */
  async function copy(booted: Booted, text: string): Promise<string> {
    const { handle } = booted.opened;
    await handle.navigate({ url: app.url }, operation());
    return (await testPage(handle)).evaluate(async (value) => {
      try {
        await navigator.clipboard.writeText(value);
        return await navigator.clipboard.readText();
      } catch (error) {
        return String(error);
      }
    }, text);
  }

  it('gives every page the clipboard the target grants, after a restart and a context reset too', async () => {
    const booted = await boot({ 'clipboard-read': 'grant', 'clipboard-write': 'grant' });
    try {
      expect(await copy(booted, 'first')).toBe('first');
      await booted.opened.handle.openApp({ restart: true }, operation());
      expect(await copy(booted, 'second')).toBe('second');
      await booted.opened.handle.reset(operation());
      expect(await copy(booted, 'third')).toBe('third');
    } finally {
      await shutdown(booted);
    }
  });

  it('grants every permission the browser grants for \'all\', the clipboard among them', async () => {
    const booted = await boot('all');
    try {
      expect(await copy(booted, 'everything')).toBe('everything');
    } finally {
      await shutdown(booted);
    }
  });

  it("opens a handle under 'all' on a browser that refuses one name as unknown, granting the rest", async () => {
    const booted = await boot('all');
    // Every context from here on answers like an older Chrome over CDP that does not know localNetworkAccess.
    const send = Connection.prototype.send;
    const attempts: string[][] = [];
    const spy = vi.spyOn(Connection.prototype, 'send').mockImplementation(async function (this: Connection, method, params, session) {
      if (method === 'Browser.grantPermissions') {
        const { permissions } = params as { permissions: string[] };
        attempts.push(permissions);
        if (permissions.includes('localNetworkAccess')) throw new Error('Unknown permission type: localNetworkAccess');
      }
      return send.call(this, method, params, session);
    });
    try {
      await booted.opened.close();
      booted.opened = await openHandle(booted.worker);
      // Refused with the whole list, then granted without the unknown name.
      expect(attempts.map((names) => names.includes('localNetworkAccess'))).toEqual([true, false]);
      expect(await copy(booted, 'the rest')).toBe('the rest');
    } finally {
      spy.mockRestore();
      await shutdown(booted);
    }
  });

  it('leaves the clipboard refused when the target grants nothing', async () => {
    const booted = await boot();
    try {
      expect(await copy(booted, 'denied')).toMatch(/NotAllowedError/);
    } finally {
      await shutdown(booted);
    }
  });
});
