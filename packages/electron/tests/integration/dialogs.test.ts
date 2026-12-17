/**
 * The app's `alert` and `confirm` dialogs, answered by `context.onDialog`
 * handlers that fail to answer them.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, oneWindow } from './app.ts';

/** A page whose button asks to confirm, and lists each answer in its status. */
const ASKING = '<title>Asking</title><button onclick="const answers = document.querySelector(\'output\'); answers.value = (answers.value + \' \' + confirm(\'Sure?\')).trim()">Ask</button><output></output>';

describe('dialogs', () => {
  it('dismisses a dialog when its handler fails or returns without answering it, and reports the reason in the next step\'s failure and in an error event', async () => {
    const errors: unknown[] = [];
    await using context = await launchApp(oneWindow(ASKING), {
      onEvent: (event) => {
        if (event.type === 'error') {
          errors.push(event.error);
        }
      },
    });
    await context.app.open();
    const status = context.screen.getByRole('status');

    const removeSilent = await context.onDialog(() => undefined);
    await context.screen.getByRole('button', 'Ask').tap();

    await expect(expect(status).toHaveText('false')).rejects.toThrow('dialog handler returned without calling accept or dismiss for confirm dialog: Sure?');
    await expect(status).toHaveText('false');

    await removeSilent();
    await context.onDialog(() => {
      throw new Error('boom');
    });
    await context.screen.getByRole('button', 'Ask').tap();

    await expect(expect(status).toHaveText('false false')).rejects.toThrow('dialog handler failed: boom');
    await expect(status).toHaveText('false false');
    expect(errors).toEqual([
      expect.objectContaining({ message: 'dialog handler returned without calling accept or dismiss for confirm dialog: Sure?' }),
      expect.objectContaining({ message: 'dialog handler failed: boom' }),
    ]);
  });
});
