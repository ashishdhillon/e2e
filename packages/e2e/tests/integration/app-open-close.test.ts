/** `app.open()` and `app.close()` on the web engine: close ends every tab and keeps the browser context, open opens the app again. */
import { statSync } from 'node:fs';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expect as expectScreen } from 'e2e';
import { launch, prepare } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

describe('app.open() and app.close() on web', { timeout: 60_000 }, () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(request.url === '/' ? '<title>Page /</title><h1 class="home">Hello</h1>' : '<title>Page other</title><h1 class="popup">Hello</h1>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('arms automatic video without opening the app, including after storage.clear()', async () => {
    const suite = `import { expect, test } from 'e2e';
test('closed while recording', { video: 'on' }, async ({ app, screen, context }) => {
  const closed = async () => {
    for (const read of [() => screen.title(), () => screen.tree(), () => context.newScreen()]) {
      expect(await read().then(() => 'opened', (error) => error.code)).toBe('APP_NOT_OPEN');
    }
  };
  await closed();
  await app.open();
  expect(await screen.title()).toBe('Page /');
  await context.storage.clear();
  await closed();
  await app.open();
  expect(await screen.title()).toBe('Page /');
});`;
    const { outcome, project } = await runProject({ 'tests/video.e2e.ts': suite }, { appUrl: url, config: { cache: 'off' } });
    try {
      const attempt = resultByTitle(outcome, 'closed while recording').attempts[0]!;
      expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
      const videos = attempt.artifacts.filter((artifact) => artifact.kind === 'video');
      expect(videos).toHaveLength(2);
      for (const video of videos) expect(statSync(path.join(project.dir, '.e2e', 'results', video.path!)).size).toBeGreaterThan(0);
    } finally {
      project.cleanup();
    }
  });

  it('serializes overlapping opens and first-screen navigations', async () => {
    await using context = await launch(web({ app: { url } }));
    const { app, screen } = context;
    await Promise.all([app.open(), app.open()]);
    expect(await context.screens()).toHaveLength(1);
    await app.close();
    await Promise.all([screen.navigate('/slow'), app.open()]);
    expect(await screen.url()).toBe(`${url}/slow`);
    await context.storage.clear();
    await Promise.all([app.open(), screen.navigate('/other')]);
    expect(await screen.url()).toBe(`${url}/other`);
    await screen.navigate('about:blank');
    await app.open();
    expect(await screen.url()).toBe('about:blank');
  });

  it('opens the app at its URL, closes every tab keeping cookies, and opens it again on the same screen', async () => {
    const context = await launch(web({ app: { url } }));
    try {
      await expect(context.screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      await expect(context.screen.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      await context.app.open();
      expect(await context.screen.url()).toBe(`${url}/`);
      await context.setCookies([{ name: 'kept', value: '1', domain: '127.0.0.1', path: '/' }]);
      await context.newScreen('/other');
      expect(await context.screens()).toHaveLength(2);

      // A running app keeps the page and brings the first tab forward.
      await context.screen.navigate('/elsewhere');
      await (await context.screens())[1]!.activate();
      await context.app.open();
      expect(await context.screens()).toHaveLength(2);
      expect(await context.screen.url()).toBe(`${url}/elsewhere`);
      expect(await context.screen.isActive()).toBe(true);

      const { screen } = context;
      await context.app.close();
      expect(await context.screens()).toHaveLength(0);
      expect(await screen.isClosed()).toBe(true);
      await expect(screen.title()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      await expect(context.screen.url()).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual(['kept']);

      await context.app.open();
      expect(await context.screens()).toHaveLength(1);
      expect(context.screen).toBe(screen);
      expect(await screen.isClosed()).toBe(false);
      expect(await context.screen.title()).toBe('Page /');

      // A restart opens the app again, keeping the cookies.
      await context.app.open({ restart: true });
      expect(await context.screen.title()).toBe('Page /');
      expect((await context.cookies()).map((cookie) => cookie.name)).toEqual(['kept']);
    } finally {
      await context.dispose();
    }
  });

  it('requires an open app before adding a tab and revives the first tab beside a popup', async () => {
    await using context = await launch(web({ app: { url } }));
    const { screen, app } = context;
    await expect(context.newScreen('/n')).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(await context.screens()).toHaveLength(0);
    await app.open();
    await screen.close();
    await expect(context.newScreen('/n')).rejects.toMatchObject({ code: 'APP_NOT_OPEN' });
    expect(await context.screens()).toHaveLength(0);
    await app.open();
    const popup = await context.newScreen('/popup');
    await screen.close();
    await app.open();
    expect(await screen.url()).toBe(`${url}/`);
    await screen.close();
    await screen.navigate('/orders');
    expect(await screen.url()).toBe(`${url}/orders`);
    expect(await popup.url()).toBe(`${url}/popup`);
    expect(await context.screens()).toHaveLength(2);
    await app.open({ restart: true });
    expect(await context.screens()).toHaveLength(1);
    expect(await screen.url()).toBe(`${url}/`);
  });

  it('evaluates locator class assertions in the tab or context that created the locator', async () => {
    await using browser = prepare(web({ app: { url } }));
    await using context = await launch(browser);
    await context.app.open();
    const popup = await context.newScreen('/popup');
    await using other = await launch(browser);
    await other.app.open();
    await expectScreen(context.screen.locator('h1')).toHaveClass('home');
    await expectScreen(popup.locator('h1')).toHaveClass('popup');
    await expectScreen(other.screen.locator('h1')).toHaveClass('home');
  });

  it('opens a fresh tab on screen.navigate() after app.close()', async () => {
    const context = await launch(web({ app: { url } }));
    try {
      await context.screen.navigate('/a');
      await context.app.close();
      await context.screen.navigate('/b');
      expect(await context.screen.url()).toBe(`${url}/b`);
      await context.screen.waitForURL('/b');
    } finally {
      await context.dispose();
    }
  });
});
