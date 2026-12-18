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
