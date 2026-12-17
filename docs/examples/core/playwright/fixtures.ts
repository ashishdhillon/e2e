import { test as base } from '@playwright/test';
import { launch, prepare, type Context, type PreparedEngine } from '@e2e-dev/core';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

const settings = {
  agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
  cache: { dir: '.e2e/cache' },
};

type Shop = Context<WebEngine>;

export const test = base.extend<{ shop: Shop }, { engine: PreparedEngine<WebEngine> }>({
  engine: [async ({}, use) => {
    await using engine = prepare(web({ app: { url: 'http://127.0.0.1:3000' } }), settings);
    await use(engine);
  }, { scope: 'worker' }],

  shop: async ({ engine }, use, testInfo) => {
    await using shop = await launch(engine, { name: testInfo.testId });
    await shop.app.open();
    await use(shop);
    if (testInfo.status !== testInfo.expectedStatus) {
      const shot = await shop.screen.screenshot('failure');
      await testInfo.attach('e2e screenshot', { path: shot, contentType: 'image/png' });
    }
  },
});
