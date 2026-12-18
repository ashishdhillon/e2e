/**
 * `locator.swipe()` on a list while the soft keyboard is up: the swipe runs
 * in the part of the list above the keyboard instead of failing where the
 * gesture lands under it (e2e-inc/e2e#2864).
 */

import { expect, openScenario, test } from './fixtures.ts';

test('swipe a results list while the keyboard is up', { platforms: ['ios'] }, async ({ context, screen }) => {
  await openScenario(context, 'Debounced Search');
  await screen.getByTestId('search-input').fill('e');
  // The last row can load behind the keyboard's suggestion strip.
  await expect(screen.getByTestId('result-Echo Environment')).toBeAttached();
  await expect(screen.getByTestId('result-Alpha Report')).toBeVisible();
  await expect.poll(() => screen.keyboard.isShown()).toBe(true);
  await screen.getByTestId('search-results').swipe({ direction: 'up' });
});
