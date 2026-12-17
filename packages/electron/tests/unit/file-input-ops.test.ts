/**
 * The page side of `setFiles` and `clearFiles`, run as source text the way
 * `devtools.ts` sends it, against a scripted file input: an input the test
 * named must still be in the document.
 */

import { describe, expect, it } from 'vitest';
import { nodeOp } from '../../src/in-page/node-ops.ts';

/** `Element` as `setFiles` reads it: whether it is in the document. */
class FakeElement extends EventTarget {
  constructor(readonly isConnected: boolean) {
    super();
  }
}

/** A file input, in the document or not, that keeps the files it is given. */
class FakeInput extends FakeElement {
  readonly type = 'file';
  files: readonly File[] | null = null;
  value = '';
}

/** `DataTransfer` as `setFiles` uses it: a list that items are added to. */
class FakeDataTransfer {
  readonly files: File[] = [];
  readonly items = { add: (file: File) => this.files.push(file) };
}

const NOTE = [{ name: 'note.txt', mimeType: 'text/plain', base64: btoa('note') }];

/** `nodeOp` as the page runs it, from its source text, with the fakes as the page's classes. */
const run: (node: FakeInput, name: 'setFiles' | 'clearFiles', args: readonly unknown[]) => void = new Function('Element', 'HTMLInputElement', 'DataTransfer', `return (${nodeOp.toString()})`)(FakeElement, FakeInput, FakeDataTransfer);

describe('setFiles', () => {
  it('refuses a named input when it is no longer in the document, gives it no files, and fires no change event', () => {
    const input = new FakeInput(false);
    const fired: string[] = [];
    input.addEventListener('change', (event) => fired.push(event.type));

    expect(() => run(input, 'setFiles', [NOTE, true])).toThrow('Node is detached: it is no longer in the document');
    expect(input.files).toBeNull();
    expect(fired).toEqual([]);
  });
});

describe('clearFiles', () => {
  it('refuses a named input when it is no longer in the document, keeps its files, and fires no change event', () => {
    const input = new FakeInput(false);
    const files = [new File(['note'], 'note.txt')];
    input.files = files;
    const fired: string[] = [];
    input.addEventListener('change', (event) => fired.push(event.type));

    expect(() => run(input, 'clearFiles', [true])).toThrow('Node is detached: it is no longer in the document');
    expect(input.files).toBe(files);
    expect(fired).toEqual([]);
  });
});
