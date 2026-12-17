/**
 * Where the agent's type tool sends text when it names no field: into
 * whatever holds keyboard focus, when that takes text. A scripted model
 * calls the tool, and the page shows which keys arrived.
 */

import { describe, it } from 'vitest';
import type { Agent } from '@e2e-dev/core';
import type { ElectronScreen } from '@e2e-dev/electron/engine';
import { expect } from 'e2e';
import { launchApp, oneWindow, scriptedModel, toolCall } from './app.ts';

const TYPED = 'Typed into the focused field.';

const REFUSED = 'nothing that takes text has keyboard focus; tap the field first';

/**
 * An AI SDK model whose every agent step calls the type tool with no target,
 * then passes, and `typeInto`, which runs one such step on what the page
 * focuses and returns what the type tool answered.
 */
function typingAgent() {
  const values: string[] = [];
  const answers: string[] = [];
  let calls = 0;
  let pending: string | undefined;

  const model = scriptedModel(({ prompt }) => {
    calls += 1;
    const id = String(calls);
    const result = prompt.flatMap((message) => (message.role === 'tool' && typeof message.content !== 'string' ? message.content : [])).find((part) => part.toolCallId === pending);

    if (result === undefined) {
      pending = id;

      return toolCall(id, 'type', { value: values.shift() });
    }

    answers.push(JSON.stringify(result.output));
    pending = undefined;

    return toolCall(id, 'complete_step', { status: 'passed', summary: 'Typed.' });
  });

  /** Runs `focus` in the page, has the agent type `value`, and returns what the type tool answered. */
  async function typeInto(screen: ElectronScreen, agent: Agent, focus: () => void, value: string): Promise<string | undefined> {
    await screen.evaluate(focus);
    values.push(value);
    await agent.act(`Type ${value}`);

    return answers.at(-1);
  }

  return { model, typeInto };
}

/** The main process of an app with one window that shows `html`, with an output that lists every key the page receives. */
function showing(html: string): string {
  const page = `<title>Page</title>${html}<output></output><script>
    document.addEventListener('keydown', (event) => (document.querySelector('output').value += event.key), true);
  </script>`;

  return oneWindow(page);
}

describe('the agent typing into the focused element', () => {
  it('types into a field focused inside an open or a closed shadow root', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`<div id="open"></div><div id="closed"></div><script>
      document.getElementById('open').attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="Open">';
      const closed = document.getElementById('closed').attachShadow({ mode: 'closed' });
      closed.innerHTML = '<input aria-label="Closed">';
      document.getElementById('closed').addEventListener('focus-field', () => closed.querySelector('input').focus());
    </script>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('open')?.shadowRoot?.querySelector('input')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('closed')?.dispatchEvent(new Event('focus-field')), 'b')).toContain(TYPED);

    await expect(screen.getByRole('textbox', { name: 'Open' })).toHaveValue('a');
    await expect(screen.getByRole('textbox', { name: 'Closed' })).toHaveValue('b');
    await expect(screen.getByRole('status')).toHaveText('ab');
  });

  it('types into a text field, an editing host, or a listbox, and refuses a checkbox, a read-only field, or a button', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`
      <input id="text" aria-label="Text">
      <input id="box" type="checkbox" aria-label="Box">
      <textarea id="read-only" readonly aria-label="Read-only"></textarea>
      <div id="editor" contenteditable="true"></div>
      <ul id="list" role="listbox" tabindex="0" aria-label="List"></ul>
      <button id="button">Button</button>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('text')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('box')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('read-only')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('editor')?.focus(), 'b')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('list')?.focus(), 'c')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('button')?.focus(), 'x')).toContain(REFUSED);

    await expect(screen.getByRole('textbox', { name: 'Text' })).toHaveValue('a');
    await expect(screen.locator('#editor')).toHaveText('b');
    await expect(screen.getByRole('status')).toHaveText('abc');
  });

  it('types into a canvas or a widget that handles its own key input, and refuses a link, a select, or the page', async () => {
    const typing = typingAgent();
    await using context = await launchApp(showing(`
      <canvas id="canvas" tabindex="0"></canvas>
      <div id="widget" tabindex="0">Widget</div>
      <a id="link" href="#x">Link</a>
      <svg><a id="svg-link" href="#y"><text y="10">SVG link</text></a></svg>
      <select id="pick"><option>A</option></select>`), { agents: { default: { model: typing.model } } });
    await context.app.open();
    const { screen } = context;

    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('canvas')?.focus(), 'a')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('widget')?.focus(), 'b')).toContain(TYPED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('link')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('svg-link')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.getElementById('pick')?.focus(), 'x')).toContain(REFUSED);
    expect(await typing.typeInto(screen, context.agent, () => document.querySelector<HTMLElement>(':focus')?.blur(), 'x')).toContain(REFUSED);

    await expect(screen.getByRole('status')).toHaveText('ab');
  });
});
