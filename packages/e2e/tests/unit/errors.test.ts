import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyError,
  combineExitCodes,
  ConfigurationError,
  E2EError,
  exitCodeForCategory,
  InfrastructureError,
  messageWithCauses,
  redactSerializedError,
  sanitizeRecordedText,
  sanitizeText,
  setErrorRedactor,
  serializeError,
  TestError,
  translateEngineError,
  translateProvisioningError,
  truncateUtf8,
} from '@e2e-dev/core/lib/internal/errors';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { EngineError } from '@e2e-dev/core/lib/engine/surface';
import { redactedCopy } from '@e2e-dev/core/lib/run/redact-opening';

describe('translateProvisioningError', () => {
  it('never yields a test error: an engine error of any code is infrastructure', () => {
    const stale = translateProvisioningError(
      new EngineError('NODE_STALE', 'ref gone', { retryable: true }),
      ' while preparing',
    );
    expect(stale.category).toBe('infrastructure');
    expect(stale.code).toBe('ENGINE_FAILURE');
    expect(stale.message).toBe('ref gone while preparing');
    const plain = translateProvisioningError(new Error('download failed'), ' while preparing');
    expect(plain.category).toBe('infrastructure');
    expect(plain.message).toBe('download failed while preparing');
  });

  it('keeps a cancellation a cancellation', () => {
    const cancelled = translateProvisioningError(
      new EngineError('CANCELLED', 'browser install cancelled', { retryable: false }),
    );
    expect(cancelled.category).toBe('infrastructure');
    expect(cancelled.code).toBe('CANCELLED');
    expect(cancelled.message).toBe('browser install cancelled');
  });

  it('keeps the category of a harness-classified error', () => {
    const config = translateProvisioningError(new ConfigurationError('INVALID_CONFIG', 'no such browser'));
    expect(config.category).toBe('configuration');
    const infra = translateProvisioningError(new InfrastructureError('BROWSER_INSTALL_FAILED', 'exit 1'));
    expect(infra.code).toBe('BROWSER_INSTALL_FAILED');
  });
});

describe('translateEngineError', () => {
  it('keeps the code of a runner error from another module copy', () => {
    const foreign = new TestError('INVALID_LOCATOR', 'bad selector');
    Object.setPrototypeOf(foreign, Error.prototype);
    expect(foreign instanceof E2EError).toBe(false);
    const translated = translateEngineError(foreign);
    expect(translated).toBeInstanceOf(E2EError);
    expect(translated).toMatchObject({ category: 'test', code: 'INVALID_LOCATOR', message: 'bad selector' });
  });
});

describe('exit code mapping', () => {
  it('maps categories', () => {
    expect(exitCodeForCategory('test')).toBe(1);
    expect(exitCodeForCategory('configuration')).toBe(2);
    expect(exitCodeForCategory('infrastructure')).toBe(3);
    expect(exitCodeForCategory('internal')).toBe(4);
    expect(exitCodeForCategory('interrupted')).toBe(130);
  });

  it('combines with precedence 130 > 4 > 3 > 2 > 1 > 0', () => {
    expect(combineExitCodes([0, 1, 2])).toBe(2);
    expect(combineExitCodes([1, 3])).toBe(3);
    expect(combineExitCodes([4, 3, 130])).toBe(130);
    expect(combineExitCodes([0])).toBe(0);
    expect(combineExitCodes([])).toBe(0);
  });
});

describe('classifyError', () => {
  it('wraps unknown errors as test failures', () => {
    expect(classifyError(new Error('nope')).category).toBe('test');
    expect(classifyError('string failure').category).toBe('test');
  });

  it('appends the cause chain to a plain error, the way fetch reports a refused connection', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3000'), { code: 'ECONNREFUSED' });
    expect(classifyError(new TypeError('fetch failed', { cause: refused })).message).toBe(
      'fetch failed: connect ECONNREFUSED 127.0.0.1:3000',
    );
    // Node reports a dual-stack failure as an aggregate whose members carry the detail.
    const aggregate = new AggregateError(
      [Object.assign(new Error(''), { code: 'ECONNREFUSED' }), new Error('connect ECONNREFUSED ::1:3000')],
      '',
    );
    expect(classifyError(new TypeError('fetch failed', { cause: aggregate })).message).toBe(
      'fetch failed: ECONNREFUSED; connect ECONNREFUSED ::1:3000',
    );
    expect(messageWithCauses(new Error('same', { cause: new Error('same') }))).toBe('same');
    expect(messageWithCauses(new Error('outer', { cause: 'text' }))).toBe('outer: text');
    const deep = new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: new Error('d', { cause: new Error('e') }) }) }) });
    expect(messageWithCauses(deep)).toBe('a: b: c: d');
  });

  it('applies the canonical driver mapping to EngineErrors from any surface', () => {
    const failure = classifyError(
      new EngineError('ENGINE_FAILURE', 'engine died', { retryable: false }),
    );
    expect(failure.category).toBe('infrastructure');
    expect(failure.code).toBe('ENGINE_FAILURE');

    const unsupported = classifyError(
      new EngineError('UNSUPPORTED_CAPABILITY', 'no video', { retryable: false }),
    );
    expect(unsupported.category).toBe('configuration');
    expect(unsupported.code).toBe('UNSUPPORTED_CAPABILITY');

    const cancelled = classifyError(new EngineError('CANCELLED', 'stop', { retryable: false }));
    expect(cancelled.category).toBe('infrastructure');
    expect(cancelled.code).toBe('CANCELLED');

    const invalidState = classifyError(
      new EngineError('INVALID_STATE', 'nothing open', { retryable: false }),
    );
    expect(invalidState.category).toBe('test');
    expect(invalidState.code).toBe('APP_NOT_OPEN');
  });
});

describe('serializeError', () => {
  it('produces the bounded report shape', () => {
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected x'), {
      phase: 'body',
    });
    expect(serialized).toMatchObject({
      category: 'test',
      code: 'ASSERTION_FAILED',
      message: 'expected x',
      retryable: false,
      phase: 'body',
    });
  });

  it('strips control characters and ANSI colors from messages', () => {
    const serialized = serializeError(new ConfigurationError('X', 'a\u0007b\u0001c'));
    expect(serialized.message).toBe('a\uFFFDb\uFFFDc');
    const colored = serializeError(new ConfigurationError('X', '\u001b[1m\u001b[31mUnauthenticated\u001b[0m request'));
    expect(colored.message).toBe('Unauthenticated request');
  });

  it('redacts a value the control-character strip would otherwise reassemble', () => {
    const secret = 'SECRET-value-9381';
    const redact = (text: string): string => text.split(secret).join('<secret:api-key>');
    // A page can put an ANSI escape through the middle of a value; stripping it joins the halves back together.
    const split = 'SECRET-\u001b[31mvalue-9381';
    const error = new TestError('ASSERTION_FAILED', `the page showed ${split}`, { details: { observed: split } });
    const serialized = serializeError(error, { redact });
    expect(serialized.message).toBe('the page showed <secret:api-key>');
    expect(serialized.details).toEqual({ observed: '<secret:api-key>' });
    expect(JSON.stringify(serialized)).not.toContain(secret);
  });

  it('redacts a stack the control-character strip would otherwise reassemble', () => {
    const secret = 'SECRET-value-9381';
    const redact = (text: string): string => text.split(secret).join('<secret:api-key>');
    const error = new TestError('ASSERTION_FAILED', 'failed');
    error.stack = 'TestError: failed\n    at page (SECRET-\u001b[31mvalue-9381:1:1)';
    const serialized = serializeError(error, { redact });
    expect(serialized.stack).toContain('<secret:api-key>');
    expect(serialized.stack).not.toContain(secret);
  });

  it('keeps carriage returns in the message, the stack, and the details', () => {
    const error = new TestError('ASSERTION_FAILED', 'line one\r\nline two', { details: { observed: 'a\r\nb' } });
    error.stack = 'TestError: line one\r\nline two\r\n    at test (tests/a.e2e.ts:1:1)';
    const serialized = serializeError(error);
    expect(serialized.message).toBe('line one\r\nline two');
    expect(serialized.stack).toBe('TestError: line one\r\nline two\r\n    at test (tests/a.e2e.ts:1:1)');
    expect(serialized.details).toEqual({ observed: 'a\r\nb' });
  });
});

describe('sanitizeText', () => {
  it('replaces C0, DEL, and C1 controls, keeps tabs and newlines, and leaves non-BMP text intact', () => {
    expect(sanitizeText('a\u0000b\u007fc\u0085d')).toBe('a\uFFFDb\uFFFDc\uFFFDd');
    expect(sanitizeText('\u0001\u0001')).toBe('\uFFFD\uFFFD');
    expect(sanitizeText('a\tb\nc')).toBe('a\tb\nc');
    expect(sanitizeText('ok 😀 fine')).toBe('ok 😀 fine');
  });

  it('replaces carriage returns; sanitizeRecordedText keeps the one in a \\r\\n', () => {
    expect(sanitizeText('a\r\nb')).toBe('a\uFFFD\nb');
    expect(sanitizeRecordedText('a\r\nb\u0007\u000c\u000e\u001b[31mc')).toBe('a\r\nb\uFFFD\uFFFD\uFFFDc');
    expect(sanitizeRecordedText('failed\rpassed\r\r\nend\r')).toBe('failed\uFFFDpassed\uFFFD\r\nend\uFFFD');
  });
});

describe('truncateUtf8', () => {
  it('never splits a four-byte code point and honors a zero budget', () => {
    expect(truncateUtf8('a😀b', 4)).toBe('a'); // 😀 is 4 bytes; 1 + 4 > 4
    expect(truncateUtf8('a😀b', 5)).toBe('a😀');
    expect(truncateUtf8('a😀b', 0)).toBe('');
  });
});

/** Frames as a stack keeps them when a timer rejected the work: none in the project. */
const RUNNER_FRAMES = ['    at runNextTicks (node:internal/process/task_queues:65:5)', '    at listOnTimeout (node:internal/timers:644:9)'].join('\n');

describe('error details', () => {
  it('carries structured details onto the serialized error, bounded and sanitized, and drops empty ones', () => {
    const error = new TestError('ASSERTION_FAILED', 'nope', {
      details: { expected: 'a', observed: 'b\u0007 red', name: '', locator: 'x'.repeat(5000), matches: 3 },
    });
    const serialized = serializeError(error);
    expect(serialized.details).toEqual({ expected: 'a', observed: 'b\uFFFD red', locator: 'x'.repeat(2048), matches: 3 });
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope', { details: { name: '' } })).details).toBeUndefined();
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope')).details).toBeUndefined();
  });

  it('keeps the details of an error classified from another module copy, and drops a shape it does not know', () => {
    const foreign = new TestError('LOCATOR_NOT_FOUND', 'gone', { details: { role: 'button', waitedMs: 300 } });
    Object.setPrototypeOf(foreign, Error.prototype);
    expect(foreign instanceof E2EError).toBe(false);
    expect(classifyError(foreign).details).toEqual({ role: 'button', waitedMs: 300 });
    const odd = new TestError('LOCATOR_NOT_FOUND', 'gone', { details: { waitedMs: 'soon' } as never });
    Object.setPrototypeOf(odd, Error.prototype);
    expect(classifyError(odd).details).toBeUndefined();
  });

  it('redacts secret values from the message, the details, and the stack when given a redactor', () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '<secret:password>');
    const error = new TestError('ASSERTION_FAILED', 'expected hunter2', { details: { observed: 'value "hunter2"', matches: 1 } });
    const serialized = serializeError(error, { redact });
    expect(serialized.message).toBe('expected <secret:password>');
    expect(serialized.details).toEqual({ observed: 'value "<secret:password>"', matches: 1 });
    expect(serialized.stack).toContain('expected <secret:password>');
    expect(serialized.stack).not.toContain('hunter2');
  });

  it('names the test line a failure unwound through when given the project root', () => {
    const projectRoot = process.cwd();
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'nope'), { projectRoot });
    expect(serialized.source?.file).toBe('tests/unit/errors.test.ts');
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope')).source).toBeUndefined();
  });

  it('names the line from the error itself when the stack of its cause names none', () => {
    const cause = new Error('read timed out');
    cause.stack = `Error: read timed out\n${RUNNER_FRAMES}`;
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'nope', { cause }), { projectRoot: process.cwd() });
    expect(serialized.source?.file).toBe('tests/unit/errors.test.ts');
    expect(serialized.stack).toContain('read timed out');
  });

  it('falls back to the call line of the failed step when no stack names a project line', () => {
    const projectRoot = process.cwd();
    const callSite = { file: 'tests/greet.e2e.ts', line: 14, column: 76 };
    const error = new TestError('ASSERTION_FAILED', 'nope');
    error.stack = `TestError: nope\n${RUNNER_FRAMES}`;
    expect(serializeError(error, { projectRoot }).source).toBeUndefined();
    expect(serializeError(error, { projectRoot, callSite }).source).toEqual(callSite);
    expect(serializeError(new TestError('ASSERTION_FAILED', 'nope'), { projectRoot, callSite }).source?.file).toBe('tests/unit/errors.test.ts');
  });
});

describe('serializeError default redactor', () => {
  afterEach(() => {
    setErrorRedactor(undefined);
  });

  it('uses the installed process redactor when no per-call redactor is given', () => {
    setErrorRedactor((text) => text.replaceAll('hunter2', '<secret:password>'));
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2'), { phase: 'body' });
    expect(serialized.message).toBe('expected <secret:password>');
  });

  it('lets a per-call redactor win over the installed one', () => {
    setErrorRedactor(() => 'installed');
    const serialized = serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2'), {
      redact: (text) => text.replaceAll('hunter2', '<secret:per-call>'),
    });
    expect(serialized.message).toBe('expected <secret:per-call>');
  });

  it('is identity when no redactor is installed', () => {
    expect(serializeError(new TestError('ASSERTION_FAILED', 'expected hunter2')).message).toBe('expected hunter2');
  });
});

describe('redacting an error a program catches itself', () => {
  const redact = (text: string): string => text.replaceAll('hunter2-secret', '<secret:pw>');

  it('rewrites the text fields of its details and keeps the counts', () => {
    const error = new TestError('LOCATOR_NOT_FOUND', 'nothing matched', { details: { locator: 'getByText("hunter2-secret")', name: 'hunter2-secret', matches: 0 } });
    expect(redactedCopy(error, redact).details).toEqual({ locator: 'getByText("<secret:pw>")', name: '<secret:pw>', matches: 0 });
  });

  it('drops details of a shape it cannot read, which it cannot redact either', () => {
    const foreign = Object.assign(new Error('from another copy'), { details: { screenText: 'hunter2-secret' } });
    expect(redactedCopy(foreign, redact).details).toBeUndefined();
    expect(redactedCopy(new Error('no details'), redact).details).toBeUndefined();
  });

  it.each([
    ['an agent error', (): Error => new AgentError('ACTION_FAILED', 'the step failed')],
    ['a configuration error', (): Error => new ConfigurationError('INVALID_CONFIG', 'no such target')],
    ['an infrastructure error', (): Error => new InfrastructureError('ENGINE_FAILURE', 'the driver went away')],
    ['a test error', (): Error => new TestError('ERROR', 'nothing matched')],
    ['an engine error', (): Error => new EngineError('ENGINE_FAILURE', 'the driver went away', { retryable: false })],
  ])('never hands back a stack the redactor has not seen when %s has none', (_, make) => {
    const stackless = make();
    delete stackless.stack;
    // Any stack captured during the copy has a frame in this file.
    const copy = redactedCopy(stackless, (text) => text.replaceAll(import.meta.filename, '<secret:workspace>'));
    expect(inspect(copy, { showHidden: true })).not.toContain(import.meta.filename);
  });

  it('rewrites the message, details, and stack of a serialized error taken from another session\'s record', () => {
    const serialized = redactSerializedError(
      { category: 'test', code: 'ASSERTION_FAILED', message: 'saw hunter2-secret', retryable: false, details: { observed: 'hunter2-secret', matches: 1 }, stack: 'Error: saw hunter2-secret\n    at test' },
      redact,
    );
    expect(serialized).toEqual({ category: 'test', code: 'ASSERTION_FAILED', message: 'saw <secret:pw>', retryable: false, details: { observed: '<secret:pw>', matches: 1 }, stack: 'Error: saw <secret:pw>\n    at test' });
  });
});
