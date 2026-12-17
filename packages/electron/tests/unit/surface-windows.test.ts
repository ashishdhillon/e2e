/**
 * The surface's windows when something happens to them partway through a
 * call: a wait cancelled while a window comes to the front, and a window that
 * closes while it is read.
 */

import { waitDeadline } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { PageTarget } from '../../src/page.ts';
import { screenId, type Windows } from '../../src/windows.ts';
import { answeringSession } from './helpers/session.ts';
import { call, testSurface } from './helpers/surface.ts';

/** Registers a window whose page answers with `answer`, as the app opening it does. */
function openWindow(windows: Windows, id: string, answer?: (method: string) => object) {
  const window = windows.add(new PageTarget(id, answeringSession(answer), `file:///${id}.html`));

  if (window === undefined) {
    throw new Error(`window ${id} was not registered`);
  }

  return window;
}

describe('screen.activate', () => {
  it('keeps the active screen and shows no window when the wait is cancelled while the window comes to the front', async () => {
    const surface = testSurface();
    // The surface has no app to open windows in: the test registers them as the app's would be.
    const windows = surface['windowList'];
    const cancel = new AbortController();
    const first = openWindow(windows, '1');
    const second = openWindow(windows, '2', (method) => {
      if (method === 'Page.bringToFront') {
        cancel.abort();
      }

      return {};
    });
    const shown: unknown[] = [];
    windows.onShown = (window) => shown.push(window);

    await expect(surface.activateWindow(second, call(5_000, cancel.signal))).rejects.toMatchObject({ code: 'CANCELLED' });

    expect((await surface.screens(call())).activeId).toBe(screenId(first));
    expect(shown).toEqual([]);
  });
});

describe('reading a window that closes', () => {
  // A read can fail on a closed window before the window's close event arrives, as these reads do.
  it('fails when a named window closes during a read, and reads no other window in its place', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    openWindow(windows, '1');
    const second = openWindow(windows, '2');
    const read: number[] = [];

    const reading = surface['inTarget'](screenId(second), waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      throw new Error('Target closed');
    });

    await expect(reading).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' });
    expect(read).toEqual([second.serial]);
  });

  it('reads the window shown in its place when the shown window closes during a read that names no window', async () => {
    const surface = testSurface();
    const windows = surface['windowList'];
    const first = openWindow(windows, '1');
    openWindow(windows, '2');
    const third = openWindow(windows, '3');
    windows.activate(third);
    const read: number[] = [];

    const serial = await surface['inTarget'](undefined, waitDeadline(1_000), async (window) => {
      read.push(window.serial);

      if (window === third) {
        throw new Error('Target closed');
      }

      return window.serial;
    });

    expect(read).toEqual([third.serial, first.serial]);
    expect(serial).toBe(first.serial);
    expect((await surface.screens(call())).activeId).toBe(screenId(first));
  });
});
