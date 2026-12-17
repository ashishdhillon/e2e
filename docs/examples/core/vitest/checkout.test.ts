import { expect, test as base } from 'vitest';
import { launch, prepare, type PreparedEngine } from '@e2e-dev/core';
import { web, type WebEngine } from '@e2e-dev/web/engine';
import { gateway } from 'ai';

const settings = {
  agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
  cache: { dir: '.e2e/cache' },
};

const test = base.extend<{ engine: PreparedEngine<WebEngine> }>({
  engine: [async ({}, use) => {
    await using engine = prepare(web({ app: { url: 'http://127.0.0.1:3000' } }), settings);
    await use(engine);
  }, { scope: 'file' }],
});

test('applies-a-coupon', async ({ engine, signal, task }) => {
  await using context = await launch(engine, { name: task.name, signal });
  await context.screen.navigate('/products/A-1001');
  await context.agent.act('add the item to the cart and apply SAVE10');
  await context.screen.getByRole('button', /pay now/i).waitFor();
  const total = await context.screen.getByTestId('order-total').textContent();
  expect(total).toContain('$90');
});
