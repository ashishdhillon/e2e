/**
 * What a screenshot leaves of the page it captures: animations and caret
 * colours as the app set them, in a real app with one window.
 */

import { describe, it } from 'vitest';
import { expect } from 'e2e';
import { launchApp, oneWindow, SHOWN } from './app.ts';

describe('a screenshot', () => {
  it('keeps an animation paused when the app paused it, and resumes an endless animation', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title><div id="paused"></div><div id="running"></div><script>
      for (const id of ['paused', 'running']) document.getElementById(id).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, iterations: Infinity });
      document.getElementById('paused').getAnimations()[0].pause();
    </script>`, { shown: SHOWN }));
    await context.app.open();
    const { screen } = context;

    await screen.screenshot();

    expect(await screen.evaluate(() => ['paused', 'running'].map((id) => document.getElementById(id)?.getAnimations()[0]?.playState))).toEqual(['paused', 'running']);
  });

  it('restores the caret colours that the app set, including in a shadow root that resets styles and on plain text', async () => {
    await using context = await launchApp(oneWindow(`<title>Page</title>
      <style>textarea { caret-color: red !important; }</style>
      <textarea id="styled"></textarea>
      <p id="plain">text</p>
      <div id="host"></div>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<style>:host { all: initial; } input { caret-color: blue; }</style><input>';
      </script>`, { shown: SHOWN }));
    await context.app.open();
    const { screen } = context;
    const carets = () => screen.evaluate(() => [document.getElementById('styled'), document.getElementById('plain'), document.getElementById('host')?.shadowRoot?.querySelector('input')].map((element) => (element ? getComputedStyle(element).caretColor : null)));

    expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(0, 0, 0)', 'rgb(0, 0, 255)']);

    await screen.screenshot();

    expect(await carets()).toEqual(['rgb(255, 0, 0)', 'rgb(0, 0, 0)', 'rgb(0, 0, 255)']);
  });
});
