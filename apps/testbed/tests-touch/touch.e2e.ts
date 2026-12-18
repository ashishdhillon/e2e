import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

declare global {
  interface Window {
    /** What the page heard: each event's type and, for a pointer event, its pointer type. */
    heard: string[];
  }
}

/** Records the pointer, touch, and mouse events the pad hears, in order. */
function listen(): null {
  window.heard = [];
  const pad = document.getElementById('pad');
  for (const type of ['pointerdown', 'touchstart', 'touchend', 'mousedown', 'click']) {
    pad?.addEventListener(type, (event) => window.heard.push(event instanceof PointerEvent ? `${type}:${event.pointerType}` : type));
  }
  return null;
}

test('tap reaches the page as a touch', async ({ screen }) => {
  await screen.navigate('/pointer');
  await screen.evaluate(listen);

  await screen.getByRole('image', 'Pointer pad').tap({ position: { x: 40, y: 30 } });

  await expect(screen.getByLabel('Pad state')).toHaveText('tapped at 40,30');
  expect(await screen.evaluate(() => window.heard)).toEqual(['pointerdown:touch', 'touchstart', 'touchend', 'mousedown', 'click:touch']);
});

test('click stays a mouse click', async ({ screen }) => {
  await screen.navigate('/pointer');
  await screen.evaluate(listen);

  await screen.getByRole('image', 'Pointer pad').click({ position: { x: 40, y: 30 } });

  await expect(screen.getByLabel('Pad state')).toHaveText('tapped at 40,30');
  expect(await screen.evaluate(() => window.heard)).toEqual(['pointerdown:mouse', 'mousedown', 'click:mouse']);
});

test('swipe scrolls a list at least its distance', async ({ screen }) => {
  await screen.navigate('/scroll');

  await screen.getByRole('list', 'Pane').swipe({ direction: 'down' });

  // Half of the 200px pane.
  await expect.poll(async () => Number(await screen.getByRole('status', 'Pane position').textContent())).toBeGreaterThanOrEqual(100);
  await expect(screen.getByRole('status', 'Scroll position')).toHaveText('0');
});

test('longPress holds a finger down for its duration', async ({ screen }) => {
  await screen.navigate('/pointer');
  await screen.evaluate(() => {
    window.heard = [];
    const pad = document.getElementById('pad');
    let down = 0;
    pad?.addEventListener('touchstart', () => (down = performance.now()));
    pad?.addEventListener('touchend', () => window.heard.push(`held ${performance.now() - down >= 590 ? 'long' : 'short'}`));
    return null;
  });

  await screen.getByRole('image', 'Pointer pad').longPress({ duration: 600 });

  expect(await screen.evaluate(() => window.heard)).toEqual(['held long']);
});
