import type { ClockCall } from '../../clock.ts';

interface Controller {
  now(): number;
  countTimers(): number;
  install(ms: number): void;
  fastForward(ms: number): Promise<void>;
  runFor(ms: number): Promise<void>;
  pauseAt(ms: number): Promise<void>;
  resume(): void;
  setFixedTime(ms: number): void;
  setSystemTime(ms: number): void;
}

interface Timer {
  readonly id: number;
  due: number;
  readonly interval: number | undefined;
  readonly fire: () => void;
}

/** Runs in the page. Its first call installs the clock, so the same source also works in an existing frame. */
export function clockControl(call?: ClockCall): void | Promise<void> {
  const existing = Reflect.get(globalThis, '__pwClock') as { controller: Controller } | undefined;
  if (existing !== undefined) {
    if (call === undefined) return;
    return call.method === 'resume' ? existing.controller.resume() : existing.controller[call.method](call.ms);
  }

  const NativeDate = Date;
  const nativePerfNow = performance.now.bind(performance);
  // Match Playwright's integer millisecond tick resolution so paused clock boundaries stay aligned with timers and rAF.
  const realNow = (): number => Math.ceil(nativePerfNow());
  const builtins = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const timers = new Map<number, Timer>();
  let nextId = 1_000_000_000;
  let ticks = 0;
  let anchor = realNow();
  let origin = 0;
  let timeOrigin: number | undefined;
  let fixed: number | undefined;
  let paused = false;
  let advancing = false;
  let wake: number | undefined;

  /** Timers measure elapsed time. Moving or fixing the wall clock never changes their deadlines. */
  const elapsed = (): number => ticks + (paused || advancing ? 0 : realNow() - anchor);
  const now = (): number => fixed ?? origin + Math.floor(elapsed());
  /** Rebase real-time progress before a manual jump or callback. */
  const pin = (): void => {
    ticks = elapsed();
    anchor = realNow();
  };
  /** Map order breaks ties between callbacks with the same deadline. */
  const next = (): Timer | undefined => {
    let first: Timer | undefined;
    for (const timer of timers.values()) if (first === undefined || timer.due < first.due) first = timer;
    return first;
  };
  /** Reschedule first so an interval can cancel itself. */
  const fire = (timer: Timer): void => {
    if (timer.interval === undefined) timers.delete(timer.id);
    else timer.due = ticks + timer.interval;
    timer.fire();
  };
  /** Only one native alarm runs, for the next timer. A paused clock owns no alarm. */
  const arm = (): void => {
    builtins.clearTimeout(wake);
    wake = undefined;
    if (paused || advancing) return;
    const first = next();
    if (first === undefined) return;
    wake = builtins.setTimeout(() => {
      pin();
      try {
        if (first.due <= ticks && timers.has(first.id)) fire(first);
      } finally {
        arm();
      }
    }, Math.max(0, Math.ceil(first.due - elapsed())));
  };
  /** Registers one page callback on the elapsed-time axis. */
  const schedule = (callback: () => void, delay: number, recurring = false): number => {
    const id = nextId++;
    const ms = Number.isFinite(delay) && delay <= 2_147_483_647 ? Math.max(0, delay) : 0;
    // A zero-delay timer created by a callback must not keep this tick alive forever.
    const due = elapsed() + Math.max(ms, advancing ? 1 : 0);
    timers.set(id, { id, due, interval: recurring ? Math.max(1, ms) : undefined, fire: callback });
    arm();
    return id;
  };
  /** A timer registered before installation still belongs to the native clock. */
  const clear = (id?: number): void => {
    if (id === undefined) return;
    if (timers.delete(Number(id))) arm();
    else if (id < 1_000_000_000) builtins.clearTimeout(id);
  };

  /** A jump visits only timers already due at the destination. A run visits each intermediate deadline. */
  const advance = async (span: number, jump: boolean): Promise<void> => {
    pin();
    advancing = true;
    arm();
    const end = Math.ceil(ticks + span);
    const failures: unknown[] = [];
    // Nested native timeouts are clamped to 4 ms. MessageChannel gives every
    // callback its own task without adding seconds to a busy virtual second.
    let channel: MessageChannel | undefined;
    try {
      if (jump) {
        // Coalesce overdue deadlines at the destination so ties preserve registration order, matching Playwright.
        for (const timer of timers.values()) {
          if (timer.due < end) timer.due = end;
        }
        ticks = end;
      }
      for (;;) {
        const timer = next();
        if (timer === undefined || timer.due > end) break;
        ticks = Math.max(ticks, timer.due);
        try {
          fire(timer);
        } catch (cause) {
          if (failures.length === 0) failures.push(cause);
        }
        // Let promise jobs from the callback drain and CDP interrupt a very long run.
        channel ??= new MessageChannel();
        const { port1, port2 } = channel;
        await new Promise<void>((resolve) => {
          port1.addEventListener('message', () => resolve(), { once: true });
          port1.start();
          port2.postMessage(null);
        });
      }
    } finally {
      channel?.port1.close();
      channel?.port2.close();
      ticks = end;
      anchor = realNow();
      advancing = false;
      arm();
    }
    if (failures.length !== 0) throw failures[0];
  };

  const controller: Controller = {
    now,
    countTimers: () => timers.size,
    install(ms) {
      controller.setSystemTime(ms);
      controller.resume();
    },
    fastForward: (ms) => advance(ms, true),
    runFor: (ms) => advance(ms, false),
    pauseAt(ms) {
      pin();
      const current = now();
      if (ms < current) throw new Error("the time is before the clock's current time");
      paused = true;
      fixed = undefined;
      origin = current - Math.floor(ticks);
      timeOrigin ??= current;
      return advance(ms - current, true);
    },
    resume() {
      if (!paused) return;
      anchor = realNow();
      paused = false;
      arm();
    },
    setFixedTime(ms) {
      fixed = ms;
      timeOrigin ??= ms;
    },
    setSystemTime(ms) {
      fixed = undefined;
      origin = ms - Math.floor(elapsed());
      timeOrigin ??= ms;
    },
  };
  Reflect.set(globalThis, '__pwClock', { builtins, controller });
  window.Date = new Proxy(NativeDate, {
    apply: () => new NativeDate(now()).toString(),
    construct: (target, args, constructor) => Reflect.construct(target, args.length === 0 ? [now()] : args, constructor),
    get: (target, key, receiver) => key === 'now' ? now : Reflect.get(target, key, receiver),
  });
  Object.defineProperties(performance, {
    now: { value: elapsed, configurable: true },
    timeOrigin: { get: () => timeOrigin ?? 0, configurable: true },
  });
  if (typeof Event === 'function') {
    const eventTimeStamp = Symbol('e2eEventTimeStamp');
    Object.defineProperty(Event.prototype, 'timeStamp', {
      get() {
        let stamp = Reflect.get(this, eventTimeStamp) as number | undefined;
        if (stamp === undefined) {
          stamp = elapsed();
          Reflect.set(this, eventTimeStamp, stamp);
        }
        return stamp;
      },
      configurable: true,
    });
  }
  if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    const proto = Intl.DateTimeFormat.prototype;
    const nativeFormat = Object.getOwnPropertyDescriptor(proto, 'format')?.get;
    const nativeFormatToParts = proto.formatToParts;
    if (nativeFormat !== undefined) {
      Object.defineProperty(proto, 'format', {
        get() {
          const fmt = nativeFormat.call(this);
          return (date?: Date | number) => fmt(date === undefined ? now() : date);
        },
        configurable: true,
      });
    }
    if (typeof nativeFormatToParts === 'function') {
      Object.defineProperty(proto, 'formatToParts', {
        value(date?: Date | number) {
          return nativeFormatToParts.call(this, date === undefined ? now() : date);
        },
        writable: true,
        configurable: true,
      });
    }
  }
  if (typeof AbortSignal === 'function' && typeof AbortController === 'function') {
    Object.defineProperty(AbortSignal, 'timeout', {
      value(ms: number) {
        const timeoutController = new AbortController();
        schedule(() => timeoutController.abort(new DOMException('signal timed out', 'TimeoutError')), Number(ms));
        return timeoutController.signal;
      },
      writable: true,
      configurable: true,
    });
  }
  const nativeTemporal = Reflect.get(globalThis, 'Temporal') as
    | {
        readonly Now: {
          timeZoneId(): string;
          instant(): unknown;
          zonedDateTimeISO(timeZone?: string): unknown;
          plainDateTimeISO(timeZone?: string): unknown;
          plainDateISO(timeZone?: string): unknown;
          plainTimeISO(timeZone?: string): unknown;
        };
        readonly Instant: {
          fromEpochMilliseconds(ms: number): {
            toZonedDateTimeISO(timeZone: string): {
              toPlainDateTime(): unknown;
              toPlainDate(): unknown;
              toPlainTime(): unknown;
            };
          };
        };
      }
    | undefined;
  if (nativeTemporal !== undefined) {
    const nativeNow = nativeTemporal.Now;
    const instant = () => nativeTemporal.Instant.fromEpochMilliseconds(Math.trunc(now()));
    const zonedDateTimeISO = (timeZone?: string) => instant().toZonedDateTimeISO(timeZone ?? nativeNow.timeZoneId());
    const overrides = {
      instant,
      zonedDateTimeISO,
      plainDateTimeISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainDateTime(),
      plainDateISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainDate(),
      plainTimeISO: (timeZone?: string) => zonedDateTimeISO(timeZone).toPlainTime(),
    };
    for (const [key, value] of Object.entries(overrides)) {
      Object.defineProperty(nativeNow, key, { value, writable: true, enumerable: false, configurable: true });
    }
  }
  /** Browser timers accept a function and arguments or a string of page code. */
  const callbackOf = (handler: TimerHandler, args: unknown[]): (() => void) =>
    typeof handler === 'function' ? () => Reflect.apply(handler, window, args) : () => window.eval(String(handler));
  const page: Window = window;
  page.setTimeout = (handler, delay = 0, ...args) => schedule(callbackOf(handler, args), Number(delay));
  page.setInterval = (handler, delay = 0, ...args) => schedule(callbackOf(handler, args), Number(delay), true);
  page.clearTimeout = clear;
  page.clearInterval = clear;
  window.requestAnimationFrame = (callback) => schedule(() => callback(elapsed()), 16 - elapsed() % 16);
  window.cancelAnimationFrame = (id) => {
    if (id < 1_000_000_000) builtins.cancelAnimationFrame(id);
    else clear(id);
  };
  window.requestIdleCallback = (callback, options) => {
    const wait = timers.size === 0 ? 0 : 50;
    const timeout = options?.timeout !== undefined && options.timeout > 0 ? options.timeout : Infinity;
    return schedule(() => {
      callback({ didTimeout: false, timeRemaining: () => 0 });
    }, Math.min(wait, timeout));
  };
  window.cancelIdleCallback = clear;
  if (call !== undefined) return call.method === 'resume' ? controller.resume() : controller[call.method](call.ms);
}

/** Inject before replaying clock calls in a new document. */
export const CLOCK_INIT_SCRIPT = `(${clockControl.toString()})();`;
