import type { Protocol } from 'devtools-protocol';
import { sleep, TestError, type KeyModifier } from '@e2e-dev/core/engine';
import type { Session } from './connection.ts';
import { KEY_LAYOUT, MAC_EDITING_COMMANDS, type KeyDescription } from './keys.ts';

type Modifier = Exclude<KeyModifier, 'ControlOrMeta'>;
export type MouseButton = 'left' | 'right' | 'middle';
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const BUTTONS = { left: 1, right: 2, middle: 4 };
const IS_MAC = process.platform === 'darwin';

interface Gesture {
  readonly delay?: number;
  readonly signal?: AbortSignal;
  /** Throws once the call that sends the gesture ended, with its signal not aborted: run before each new press, move, or insertion, never before a release. */
  readonly check?: () => void;
  /** Runs as each modifier `withModifiers` presses for itself goes out. */
  readonly pressing?: () => void;
}

/** Refuses a gesture's next input once its caller stopped waiting for it. */
function proceed({ signal, check }: Gesture): void {
  signal?.throwIfAborted();
  check?.();
}

interface ButtonOptions {
  readonly button?: MouseButton;
  readonly clickCount?: number;
}

interface ClickOptions extends Gesture, ButtonOptions {
  readonly modifiers?: readonly KeyModifier[];
}

/** Resolves the shortcut alias on the machine driving the browser. */
function platformKey(key: string): string {
  return key === 'ControlOrMeta' ? (IS_MAC ? 'Meta' : 'Control') : key;
}

/** Returns the logical modifier for either physical side of the key. */
function modifierOf(key: string): Modifier | undefined {
  const name = KEY_LAYOUT.get(platformKey(key))?.key;
  return name !== undefined && Object.hasOwn(MODIFIERS, name) ? name as Modifier : undefined;
}

/**
 * Attempt-wide tracker of every tab's held keyboard keys and pointer buttons.
 * Each tab's keyboard tracks its own held keys independently so a modifier
 * held in one tab never leaks into another; `release()` unwinds every tab at cleanup.
 */
export class HeldInput {
  readonly keyboards = new Set<Keyboard>();
  readonly mice = new Set<Mouse>();

  /** Best effort after cancellation, even if one of the tabs has detached. */
  async release(): Promise<void> {
    for (const mouse of [...this.mice].toReversed()) {
      for (const button of mouse.pressed().toReversed()) await mouse.up({ button }).catch(() => undefined);
    }
    for (const keyboard of [...this.keyboards].toReversed()) {
      await keyboard.releaseAll();
    }
  }
}

/** Trusted keyboard events for one Chromium target. */
export class Keyboard {
  /** Keys currently held on this tab, in press order (`id -> name`). */
  private readonly heldKeys = new Map<string, string>();
  /** Held keys the test pressed itself: an action that asks for one leaves it down, for the test to release. */
  private readonly testKeys = new Set<string>();
  /** How many actions hold each key they pressed for themselves (`id -> count`): it goes up once the last of them ends. */
  private readonly actionHolds = new Map<string, number>();

  constructor(
    private readonly session: Session,
    readonly held = new HeldInput(),
    private readonly browserIsMac = IS_MAC,
  ) {}

  /** The modifiers held on either side of this tab's keyboard. */
  modifiers(): ReadonlySet<Modifier> {
    const result = new Set<Modifier>();
    for (const name of this.heldKeys.values()) {
      const modifier = modifierOf(name);
      if (modifier !== undefined) result.add(modifier);
    }
    return result;
  }

  /** CDP's modifier bit field, shared with pointer events. */
  mask(): number {
    let bits = 0;
    for (const modifier of this.modifiers()) bits |= MODIFIERS[modifier];
    return bits;
  }

  /** Drops the keys a closed or crashed tab held. */
  reset(): void {
    this.heldKeys.clear();
    this.testKeys.clear();
    this.actionHolds.clear();
    this.held.keyboards.delete(this);
  }

  /** Best-effort release of every key held on this tab, in reverse press order. */
  async releaseAll(): Promise<void> {
    for (const name of [...this.heldKeys.values()].toReversed()) await this.up(name).catch(() => undefined);
    this.held.keyboards.delete(this);
  }

  /** Presses a physical key, or a Unicode character with no physical key on a US keyboard. */
  async down(name: string): Promise<void> {
    await this.keyDown(name, true);
  }

  /** Presses a key, the test's own when `byTest`. */
  private async keyDown(name: string, byTest: boolean): Promise<void> {
    const key = this.describe(name);
    const id = key.code || key.key;
    const previous = this.heldKeys.get(id);
    const wasTests = this.testKeys.has(id);
    this.heldKeys.set(id, name);
    if (byTest) this.testKeys.add(id);
    this.held.keyboards.add(this);
    const modifiers = this.modifiers();
    const chord = [...(['Shift', 'Control', 'Alt', 'Meta'] as const).filter((mod) => modifiers.has(mod)), key.code].join('+');
    const commands = this.browserIsMac ? (MAC_EDITING_COMMANDS[chord] ?? []).filter((command) => !command.startsWith('insert')) : [];
    try {
      await this.session.send('Input.dispatchKeyEvent', {
        type: key.text === '' && key.code !== '' ? 'rawKeyDown' : 'keyDown',
        modifiers: this.mask(), windowsVirtualKeyCode: key.keyCodeWithoutLocation,
        code: key.code, key: key.key, text: key.text, unmodifiedText: key.text, commands,
        autoRepeat: previous !== undefined, location: key.location, isKeypad: key.location === 3,
      });
    } catch (cause) {
      if (this.heldKeys.get(id) === name) {
        if (previous === undefined) this.heldKeys.delete(id);
        else this.heldKeys.set(id, previous);
        if (!wasTests) this.testKeys.delete(id);
      }
      if (this.heldKeys.size === 0) this.held.keyboards.delete(this);
      throw cause;
    }
  }

  /** Releases a key before sending its event so a closed tab cannot leave it held. */
  async up(name: string): Promise<void> {
    await this.keyUp(name, platformKey(name) === modifierOf(name));
  }

  /**
   * Releases a key, and with `everySide` every key of the modifier it names
   * that is held, or owned while a click with other modifiers has it up, so
   * that click does not press it again. With `pausing`, the test and the
   * actions that hold it still own it, to press it again once the pause ends.
   */
  private async keyUp(name: string, everySide: boolean, pausing = false): Promise<void> {
    const key = this.describe(name);
    const released = [key.code || key.key];
    if (everySide) {
      for (const [id, heldName] of this.heldKeys) if (modifierOf(heldName) === key.key) released.push(id);
      for (const id of [...this.testKeys, ...this.actionHolds.keys()]) if (modifierOf(id) === key.key) released.push(id);
    }
    for (const id of released) {
      this.heldKeys.delete(id);
      if (pausing) continue;
      this.testKeys.delete(id);
      this.actionHolds.delete(id);
    }
    if (this.heldKeys.size === 0) this.held.keyboards.delete(this);
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: this.mask(), key: key.key, windowsVirtualKeyCode: key.keyCodeWithoutLocation,
      code: key.code, location: key.location, isKeypad: key.location === 3,
    });
  }

  /**
   * Applies `modifiers` for `action` and unwinds changes afterward. With
   * `replace`, any currently-held modifiers not in `modifiers` are temporarily
   * released for `action` and re-pressed on exit if the test or another
   * action still holds them then, matching Playwright `click({ modifiers })`.
   * A modifier the test holds stays down, and one another action pressed for
   * itself is held too until the last action that holds it ends, an action
   * that starts while the press is on its way included. A key it pressed that
   * the test pressed again while `action` ran stays down: it is the test's to
   * release.
   */
  async withModifiers(modifiers: readonly string[], gesture: Gesture, action: () => Promise<void>, replace = false): Promise<void> {
    // Validate the full modifier list before dispatching any input so an unknown modifier fails as INVALID_ARGUMENT.
    const wanted = new Set<Modifier>();
    for (const name of modifiers) {
      const modifier = modifierOf(name);
      if (modifier === undefined) throw new TestError('INVALID_ARGUMENT', `Unknown modifier ${JSON.stringify(name)}`);
      wanted.add(modifier);
    }
    const paused: { readonly name: string; readonly id: string }[] = [];
    const holding: string[] = [];
    const failures: unknown[] = [];
    try {
      if (replace) {
        for (const [id, heldName] of [...this.heldKeys].toReversed()) {
          const mod = modifierOf(heldName);
          if (mod !== undefined && !wanted.has(mod)) {
            proceed(gesture);
            gesture.pressing?.();
            await this.keyUp(heldName, false, true);
            paused.push({ name: heldName, id });
          }
        }
      }
      for (const name of modifiers) {
        proceed(gesture);
        const modifier = modifierOf(name)!;
        const held = [...this.heldKeys].find(([, heldName]) => modifierOf(heldName) === modifier)?.[0];
        if (held !== undefined) {
          if (this.actionHolds.has(held) && !this.testKeys.has(held)) {
            this.actionHolds.set(held, (this.actionHolds.get(held) ?? 0) + 1);
            holding.push(held);
          }
          continue;
        }
        const key = this.describe(name);
        const id = key.code || key.key;
        gesture.pressing?.();
        // The hold is taken before the press goes out, so an action that starts while it is on its way holds it too.
        this.actionHolds.set(id, (this.actionHolds.get(id) ?? 0) + 1);
        holding.push(id);
        await this.keyDown(name, false);
      }
      proceed(gesture);
      await action();
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const id of holding.toReversed()) {
        const holds = (this.actionHolds.get(id) ?? 0) - 1;
        if (holds > 0) {
          this.actionHolds.set(id, holds);
          continue;
        }
        this.actionHolds.delete(id);
        const name = this.heldKeys.get(id);
        if (name !== undefined && !this.testKeys.has(id)) await this.keyUp(name, false).catch((error: unknown) => failures.push(error));
      }
      for (const { name, id } of paused.toReversed()) {
        if (this.heldKeys.has(id) || (!this.testKeys.has(id) && !this.actionHolds.has(id))) continue;
        await this.keyDown(name, false).catch((error: unknown) => failures.push(error));
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  /** A final plus is itself a key, including in a chord such as Control++. */
  async press(key: string, options: Gesture = {}): Promise<void> {
    const parts = key === '+' ? ['+'] : key.endsWith('++') ? [...key.slice(0, -2).split('+'), '+'] : key.split('+');
    const name = parts.pop()!;
    await this.withModifiers(parts, options, async () => {
      await this.down(name);
      try {
        if (options.delay) await sleep(options.delay, options.signal);
        options.signal?.throwIfAborted();
      } finally {
        await this.up(name);
      }
    });
  }

  /** Types code points in order, one `delay` each, as Playwright does: held between a key's down and up, or before a character outside the layout, which uses the IME path. */
  async type(text: string, options: Gesture = {}): Promise<void> {
    for (const character of text) {
      proceed(options);
      if (KEY_LAYOUT.has(character)) {
        await this.press(character, options);
        continue;
      }
      if (options.delay) {
        await sleep(options.delay, options.signal);
        proceed(options);
      }
      await this.insertText(character);
    }
  }

  /** Commits text without synthesizing key events. */
  async insertText(text: string): Promise<void> {
    await this.session.send('Input.insertText', { text });
  }

  /** Shift changes physical key codes. A literal character already specifies the text to type. */
  private describe(name: string): KeyDescription {
    const key = platformKey(name);
    let description = KEY_LAYOUT.get(key);
    if (description === undefined) {
      const chars = [...key];
      const codePoint = chars.length === 1 ? chars[0]!.codePointAt(0) : undefined;
      if (codePoint === undefined || codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
        throw new Error(`Unknown key ${JSON.stringify(key)}`);
      }
      description = { key, code: '', keyCode: 0, keyCodeWithoutLocation: 0, text: key, location: 0 };
    }
    const modifiers = this.modifiers();
    if (modifiers.has('Shift') && description.shifted !== undefined) description = description.shifted;
    return (this.mask() & 7) === 0 ? description : { ...description, text: '' };
  }
}

/**
 * Observes whether a left-button mouse move started an un-prevented HTML5 drag
 * in any live frame so `Mouse` waits for Chromium's asynchronous
 * `Input.dragIntercepted` event instead of racing a single event-loop turn.
 */
export interface DragProbe {
  /** Installs capture listeners in live frames before the move is dispatched. */
  arm(): Promise<void>;
  /** Removes the listeners and reports whether an un-prevented `dragstart` fired. */
  finish(): Promise<boolean>;
  /** Best-effort listener cleanup when a move aborts or fails before `finish`. */
  cancel(): Promise<void>;
}

/** Upper bound for Chromium's `Input.dragIntercepted` event once a frame reported an un-prevented `dragstart`. */
const DRAG_INTERCEPT_WAIT_MS = 1_000;

/** Awaits Chromium's asynchronous `Input.dragIntercepted` event once the page confirmed `dragstart`. */
function waitForDragIntercepted(
  intercepted: Promise<Protocol.Input.DragData>,
  signal: AbortSignal | undefined,
): Promise<Protocol.Input.DragData | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise<Protocol.Input.DragData | undefined>((resolve) => {
    const finish = (value: Protocol.Input.DragData | undefined): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    const timer = setTimeout(() => finish(undefined), DRAG_INTERCEPT_WAIT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    void intercepted.then(finish);
  });
}

/**
 * Trusted pointer input in viewport CSS pixels. A move with the left button
 * held that starts an HTML drag is intercepted, as Playwright does: headless
 * Chromium runs no drag loop of its own, so the drag's enter, over, and drop
 * are sent as drag events with the data the page put on it.
 */
export class Mouse {
  private x = 0;
  private y = 0;
  /** Whether a move told the browser where the pointer is. */
  private placed = false;
  /** Monotonic move counter so a rejected move never rolls back a newer position. */
  private moveSeq = 0;
  /** The HTML drag in progress: the data its `dragstart` set. */
  private dragData: Protocol.Input.DragData | undefined;
  /** The buttons this tab's pointer holds, in the order they went down. */
  private readonly buttons: MouseButton[] = [];

  constructor(
    private readonly session: Session,
    private readonly keyboard: Keyboard,
    private readonly held = keyboard.held,
    private readonly dragProbe?: DragProbe,
  ) {}

  /** The buttons this tab's pointer holds, in the order they went down. */
  pressed(): readonly MouseButton[] {
    return [...this.buttons];
  }

  /** Whether this tab's pointer holds `button`. */
  holds(button: MouseButton): boolean {
    return this.buttons.includes(button);
  }

  /** Whether the pointer was last moved to this point: a press there needs no move ahead of it, and enters nothing new. */
  isAt(x: number, y: number): boolean {
    return this.placed && this.x === x && this.y === y;
  }

  /** Drops the buttons a closed or crashed tab held. */
  reset(): void {
    this.placed = false;
    this.buttons.length = 0;
    this.held.mice.delete(this);
    this.dragData = undefined;
  }

  /** Current coordinates and CDP bit fields, without `releasing`; `force` is the pointer's pressure, half while a button is held, as a mouse reports it. */
  private state(releasing?: MouseButton) {
    let buttons = 0;
    for (const button of this.buttons) if (button !== releasing) buttons |= BUTTONS[button];
    return { x: this.x, y: this.y, buttons, modifiers: this.keyboard.mask(), force: buttons === 0 ? 0 : 0.5 };
  }

  /** Sends evenly spaced moves, retaining the button during a drag. */
  async move(x: number, y: number, options: Pick<Gesture, 'signal' | 'check'> & { steps?: number } = {}): Promise<void> {
    const steps = options.steps ?? 1;
    if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('mouse.move steps must be a positive integer');
    const start = this.state();
    const dispatchMove = async (nextX: number, nextY: number, send: (state: ReturnType<Mouse['state']>) => Promise<void>): Promise<void> => {
      const seq = ++this.moveSeq;
      const rest = { x: this.x, y: this.y, placed: this.placed };
      this.x = nextX;
      this.y = nextY;
      this.placed = false;
      const state = this.state();
      try {
        await send(state);
        if (this.moveSeq === seq) this.placed = true;
      } catch (cause) {
        if (this.moveSeq === seq) ({ x: this.x, y: this.y, placed: this.placed } = rest);
        throw cause;
      }
    };
    for (let i = 1; i <= steps; i += 1) {
      proceed(options);
      const nextX = start.x + (x - start.x) * i / steps;
      const nextY = start.y + (y - start.y) * i / steps;
      const button = this.buttons.at(-1) ?? 'none';
      if (this.dragData !== undefined) {
        const data = this.dragData;
        await dispatchMove(nextX, nextY, (state) => this.session.send('Input.dispatchDragEvent', { type: 'dragOver', x: state.x, y: state.y, data, modifiers: state.modifiers }).then(() => undefined));
        continue;
      }
      if (!this.holds('left')) {
        await dispatchMove(nextX, nextY, (state) => this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state }).then(() => undefined));
        continue;
      }
      await this.moveMaybeDragging(button, nextX, nextY, dispatchMove, options);
    }
  }

  /**
   * A move with the left button held while no HTML drag is active: a drag it
   * starts is held back from the browser and taken over. `options` are checked
   * once interception is set, a round trip the gesture's call can end under, so
   * no move goes out after the call ends.
   */
  private async moveMaybeDragging(
    button: MouseButton | 'none',
    nextX: number,
    nextY: number,
    dispatchMove: (nextX: number, nextY: number, send: (state: ReturnType<Mouse['state']>) => Promise<void>) => Promise<void>,
    options: Pick<Gesture, 'signal' | 'check'>,
  ): Promise<void> {
    let intercepted: Protocol.Input.DragData | undefined;
    let resolveIntercepted: ((data: Protocol.Input.DragData) => void) | undefined;
    const interceptedPromise = new Promise<Protocol.Input.DragData>((resolve) => {
      resolveIntercepted = resolve;
    });
    let intercepting = false;
    let armed = false;
    const off = this.session.on('Input.dragIntercepted', ({ data }) => {
      intercepted = data;
      resolveIntercepted?.(data);
    });
    let sentState: ReturnType<Mouse['state']> | undefined;
    try {
      intercepting = await this.session.send('Input.setInterceptDrags', { enabled: true }).then(() => true, () => false);
      proceed(options);
      if (intercepting && this.dragProbe !== undefined) {
        await this.dragProbe.arm();
        armed = true;
        proceed(options);
      }
      await dispatchMove(nextX, nextY, (state) => {
        sentState = state;
        return this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', button, ...state }).then(() => undefined);
      });
      if (!intercepting) return;
      if (armed && this.dragProbe !== undefined) {
        const expectingDrag = await this.dragProbe.finish();
        armed = false;
        if (expectingDrag && intercepted === undefined) {
          intercepted = await waitForDragIntercepted(interceptedPromise, options.signal);
        }
      } else {
        // Standalone Mouse without a page probe: yield one turn for an already-queued event.
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      if (armed && this.dragProbe !== undefined) await this.dragProbe.cancel().catch(() => undefined);
      // Left on, interception would hold back every later drag of the page, including a person's.
      if (intercepting) await this.session.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
      off();
    }
    if (intercepted === undefined || sentState === undefined || !this.holds('left')) return;
    this.dragData = intercepted;
    await this.session.send('Input.dispatchDragEvent', { type: 'dragEnter', x: sentState.x, y: sentState.y, data: intercepted, modifiers: sentState.modifiers });
  }

  /** Holds a button at the current position. */
  async down({ button = 'left', clickCount = 1 }: ButtonOptions = {}): Promise<void> {
    const previous = this.holds(button);
    if (!previous) this.buttons.push(button);
    this.held.mice.add(this);
    try {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mousePressed', button, clickCount, ...this.state() });
    } catch (cause) {
      if (!previous && this.holds(button)) {
        this.drop(button);
      }
      throw cause;
    }
  }

  /** Forgets a held button, and the pointer with it once it holds none. */
  private drop(button: MouseButton): void {
    const index = this.buttons.indexOf(button);
    if (index !== -1) this.buttons.splice(index, 1);
    if (this.buttons.length === 0) this.held.mice.delete(this);
  }

  /** A press flushes the preceding move, which Chromium otherwise holds until vsync. */
  async downAt(x: number, y: number, options: ButtonOptions = {}): Promise<void> {
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.down(options);
    }
    try {
      await Promise.all([this.move(x, y), this.down(options)]);
    } catch (cause) {
      if (this.holds(options.button ?? 'left')) await this.up(options).catch(() => undefined);
      throw cause;
    }
  }

  /**
   * Releases a button at the current position: the drop of an HTML drag in
   * progress. The button stays held until the browser took the release, so
   * `HeldInput.release` sends it again after a failure.
   */
  async up({ button = 'left', clickCount = 1, cancel = false }: ButtonOptions & { readonly cancel?: boolean } = {}): Promise<void> {
    const data = button === 'left' ? this.dragData : undefined;
    const state = this.state(button);
    if (data !== undefined) {
      this.dragData = undefined;
      await this.session.send('Input.dispatchDragEvent', { type: cancel ? 'dragCancel' : 'drop', x: state.x, y: state.y, data, modifiers: state.modifiers });
    } else {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button, clickCount, ...state });
    }
    this.drop(button);
  }

  /** Clicks with the requested modifiers and consecutive click counts. */
  async click(x: number, y: number, options: ClickOptions = {}): Promise<void> {
    const { signal, delay, button = 'left' } = options;
    const modifiers = options.modifiers ?? [];
    await this.keyboard.withModifiers(modifiers, options, async () => {
      const count = options.clickCount ?? 1;
      // A pointer that rests on the point is pressed where it is: a move would only cost its reply.
      const resting = this.isAt(x, y);
      if (!delay && count === 1 && this.buttons.length === 0) {
        // Every send settles before a failure is reported: none rejects unheard, and a release that failed leaves its button held for `HeldInput.release`.
        const settled = await Promise.allSettled([...(resting ? [] : [this.move(x, y)]), this.down({ button }), this.up({ button })]);
        const failed = settled.find((result) => result.status === 'rejected');
        if (failed !== undefined) throw failed.reason;
        signal?.throwIfAborted();
        return;
      }
      for (let clickCount = 1; clickCount <= count; clickCount += 1) {
        proceed(options);
        if (clickCount === 1 && !resting) await this.downAt(x, y, { button });
        else await this.down({ button, clickCount });
        try {
          if (delay) await sleep(delay, signal);
          signal?.throwIfAborted();
        } finally {
          await this.up({ button, clickCount });
        }
      }
    }, modifiers.length > 0);
  }

  /** Clicks twice at one point. */
  dblclick(x: number, y: number, options: ClickOptions = {}): Promise<void> {
    return this.click(x, y, { ...options, clickCount: 2 });
  }

  /** Repeated swipes at one point need no extra mousemove events. */
  async wheelAt(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    if (x === this.x && y === this.y) return this.wheel(deltaX, deltaY);
    if (this.buttons.length > 0) {
      await this.move(x, y);
      return this.wheel(deltaX, deltaY);
    }
    await Promise.all([this.move(x, y), this.wheel(deltaX, deltaY)]);
  }

  /** Scrolls at the pointer's current position. */
  async wheel(deltaX: number, deltaY: number): Promise<void> {
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', deltaX, deltaY, ...this.state() });
  }
}

/**
 * The tab's touchscreen, one finger, in viewport CSS pixels. Each event
 * carries the modifiers the keyboard holds when it goes out, as the mouse's
 * do. A finger that is down is lifted with `end`, or `cancel` when the
 * gesture fails, so the app never reads the failed gesture as a tap.
 */
export class Touchscreen {
  constructor(
    private readonly session: Session,
    private readonly keyboard: Keyboard,
  ) {}

  /** Puts the finger down at a point. */
  async start(x: number, y: number): Promise<void> {
    await this.send('touchStart', [{ x, y }]);
  }

  /** Moves the finger that is down to a point. */
  async move(x: number, y: number): Promise<void> {
    await this.send('touchMove', [{ x, y }]);
  }

  /** Lifts the finger. */
  async end(): Promise<void> {
    await this.send('touchEnd', []);
  }

  /** Cancels the touch, as the system does when it takes a gesture over. */
  async cancel(): Promise<void> {
    await this.send('touchCancel', []);
  }

  private async send(type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', touchPoints: Protocol.Input.TouchPoint[]): Promise<void> {
    await this.session.send('Input.dispatchTouchEvent', { type, touchPoints, modifiers: this.keyboard.mask() });
  }
}
