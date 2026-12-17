import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web/engine';
import { gateway } from 'ai';
import { z } from 'zod';

await using context = await launch(web({ app: { url: 'https://shop.example.com' } }), {
  name: 'best-coupon',
  agents: { default: { model: gateway('anthropic/claude-sonnet-5-5') } },
  // An explicit mode records in CI too, where a defaulted one only replays.
  cache: { dir: '.shop-bot/cache', mode: 'read-write' },
});
await context.screen.navigate('/products/A-1001');

await context.agent.act('Add the item to the cart and apply the coupon with the largest discount');
// A check after the step lets the cache keep its recording.
await context.screen.getByRole('button', /pay now/i).waitFor();

const order = await context.agent.extract('the order total', { schema: z.object({ total: z.number() }) });
if (order.total <= 39_000) {
  try {
    await context.screen.getByRole('button', /pay now/i).tap();
  } catch (error) {
    // A failed tap may still have reached the server:
    // check the order list, never retry the payment.
    console.error('check /my/orders');
    throw error;
  }
} else {
  console.log(`the total, ${order.total}, is over the limit: the order stays unpaid`);
}
