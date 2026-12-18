import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serializeError, TestError } from '@e2e-dev/core/lib/internal/errors';
import type { FinishedRun } from '../../src/run-types.ts';
import type { Report1Document, ReportSerialGroup } from '../../src/report/build.ts';
import { junit, renderJunitReport, type JunitReportOptions } from '../../src/report/junit.ts';
import { REPORT_AT as AT, reportAttempt, reportDocument, reportError, reportResult, reportStep } from '../helpers/report.ts';

/** XML 1.0 `Char`, over code points: a lone surrogate is a code point of its own and falls outside every range. */
// oxlint-disable-next-line no-control-regex -- the allowed range is the point
const XML_CHARS = /^[\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]*$/u;
const ENTITY_ONLY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;
const START_TAG = /^<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w.-]*="[^"<]*")*)\s*(\/?)>$/;

/**
 * Strict well-formedness check standing in for a parser (none is a dependency):
 * every code unit is an XML 1.0 character, tags nest and close by name,
 * attributes are double-quoted without raw `<`, and every `&` is an entity.
 */
function assertWellFormed(xml: string): void {
  if (!XML_CHARS.test(xml)) throw new Error(`XML contains a forbidden character:\n${xml}`);
  const body = xml.replace(/^<\?xml version="1.0" encoding="UTF-8"\?>\n/, '');
  if (body === xml) throw new Error('missing XML declaration');
  const stack: string[] = [];
  let roots = 0;
  for (const token of body.match(/<[^>]*>|[^<]+/g) ?? []) {
    if (token.startsWith('</')) {
      const name = token.slice(2, -1).trim();
      if (stack.pop() !== name) throw new Error(`unbalanced close tag ${token}`);
      continue;
    }
    if (token.startsWith('<')) {
      const match = START_TAG.exec(token);
      if (match === null) throw new Error(`malformed tag ${token}`);
      if (ENTITY_ONLY.test(match[2]!)) throw new Error(`raw ampersand in ${token}`);
      if (stack.length === 0) roots += 1;
      if (match[3] !== '/') stack.push(match[1]!);
      continue;
    }
    if (ENTITY_ONLY.test(token)) throw new Error(`raw ampersand in text ${JSON.stringify(token)}`);
    if (stack.length === 0 && token.trim() !== '') throw new Error(`text outside the root: ${JSON.stringify(token)}`);
  }
  if (stack.length !== 0) throw new Error(`unclosed elements: ${stack.join(', ')}`);
  if (roots !== 1) throw new Error(`expected one root element, found ${roots}`);
}

/** Renders and asserts well-formedness, so every case below also parses. */
function render(document: Report1Document, options?: JunitReportOptions): string {
  const xml = renderJunitReport(document, options);
  assertWellFormed(xml);
  return xml;
}

function rootAttributes(xml: string): Record<string, string> {
  const match = /<testsuites ([^>]*)>/.exec(xml);
  if (match === null) throw new Error(`no <testsuites> root in:\n${xml}`);
  return Object.fromEntries([...match[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
}

describe('renderJunitReport', () => {
  it('renders an empty run as a declaration and a root with zero counts and no suites, ending in a newline', () => {
    const xml = render(reportDocument());
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites ')).toBe(true);
    expect(xml.endsWith('</testsuites>\n')).toBe(true);
    expect(rootAttributes(xml)).toEqual({
      name: 'e2e',
      tests: '0',
      failures: '0',
      errors: '0',
      skipped: '0',
      time: '0.000',
    });
    expect(xml).not.toContain('<testsuite ');
  });

  it('leaves a result the selection did not choose out, and renders one a filter left out as a skipped case naming the filter and its reason', () => {
    const unselected = reportResult({
      id: 'result-2',
      testId: 'test-2',
      file: 'tests/agent/tests.e2e.ts',
      selected: false,
      status: 'skipped',
      skip: { cause: 'filtered', reason: 'file not selected by a positional argument' },
      attempts: [],
    });
    const leftOut = reportResult({
      id: 'result-3',
      testId: 'test-3',
      titlePath: ['pays'],
      file: 'tests/billing.e2e.ts',
      selected: false,
      status: 'skipped',
      skip: { cause: 'filtered', reason: 'Jev: 4% likely affected', filter: 'jev' },
      attempts: [],
    });
    const xml = render(reportDocument({ results: [unselected, leftOut] }));
    expect(xml).not.toContain('tests/agent/tests.e2e.ts');
    expect(xml).toContain(
      [
        '  <testsuite name="tests/billing.e2e.ts" tests="1" failures="0" errors="0" skipped="1" time="0.000">',
        '    <testcase name="pays [web]" classname="tests/billing.e2e.ts" time="0.000">',
        '      <skipped message="left out by filter jev: Jev: 4% likely affected"/>',
        '    </testcase>',
        '  </testsuite>',
      ].join('\n'),
    );
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', skipped: '1' });
  });

  it('renders a passed result as a bare testcase named by title path and target', () => {
    const xml = render(reportDocument({ results: [reportResult()] }));
    expect(xml).toContain(
      '<testcase name="auth &gt; signs in [web]" classname="tests/auth.e2e.ts" time="1.234"/>',
    );
    expect(xml).toContain(
      '<testsuite name="tests/auth.e2e.ts" tests="1" failures="0" errors="0" skipped="0" time="1.234">',
    );
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', failures: '0', errors: '0', skipped: '0' });
  });

  it('appends the agent to the case name when it is not default, so a persona sweep keeps one case per persona', () => {
    const xml = render(reportDocument({ results: [reportResult({ agent: 'buyer' }), reportResult({ id: 'result-2', agent: 'admin' })] }));
    expect(xml).toContain('<testcase name="auth &gt; signs in [web] [buyer]"');
    expect(xml).toContain('<testcase name="auth &gt; signs in [web] [admin]"');
    expect(rootAttributes(xml)).toMatchObject({ tests: '2' });
  });

  it('uses the final attempt for time and notes flaky passes in system-out', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            status: 'flaky',
            attempts: [
              reportAttempt({ index: 0, status: 'failed', durationMs: 5000, error: reportError() }),
              reportAttempt({ id: 'attempt-2', index: 1, durationMs: 800 }),
            ],
          }),
        ],
      }),
    );
    expect(xml).toContain('time="0.800">');
    expect(xml).toContain('<system-out>flaky: 1 failed attempt before passing</system-out>');
    expect(xml).not.toContain('<failure');
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', failures: '0', errors: '0' });
  });

  it('renders a test-category error as <failure> with code, message, and body', () => {
    const xml = render(
      reportDocument({
        results: [reportResult({ status: 'failed', attempts: [reportAttempt({ status: 'failed', error: reportError() })] })],
      }),
    );
    expect(xml).toContain(
      '<failure message="expected &quot;Sign in&quot; to be visible" type="ASSERTION_FAILED">' +
        'ASSERTION_FAILED: expected &quot;Sign in&quot; to be visible</failure>',
    );
    expect(rootAttributes(xml)).toMatchObject({ failures: '1', errors: '0' });
  });

  it('names the session the failed step ran on when it is not the test\'s own', () => {
    const error = reportError({ code: 'LOCATOR_NOT_FOUND', message: 'locator matched no nodes' });
    const attempt = (actor?: string) =>
      reportAttempt({ status: 'failed', error, steps: [reportStep({ status: 'failed', error, ...(actor === undefined ? {} : { actor }) })] });
    const failure = (actor?: string) => render(reportDocument({ results: [reportResult({ status: 'failed', attempts: [attempt(actor)] })] }));
    expect(failure('launch-1')).toContain('>LOCATOR_NOT_FOUND on launch-1: locator matched no nodes</failure>');
    expect(failure()).toContain('>LOCATOR_NOT_FOUND: locator matched no nodes</failure>');
  });

  it('renders infrastructure and configuration errors as <error>', () => {
    const infrastructure = reportError({
      category: 'infrastructure',
      code: 'DRIVER_CRASHED',
      message: 'gone',
      phase: 'launch',
    });
    const configuration = reportError({ category: 'configuration', code: 'MODEL_UNAVAILABLE', message: 'no model' });
    const xml = render(
      reportDocument({
        results: [
          reportResult({ status: 'failed', attempts: [reportAttempt({ status: 'failed', error: infrastructure })] }),
          reportResult({
            id: 'result-2',
            testId: 'test-2',
            declarationIndex: 1,
            titlePath: ['agent', 'plans'],
            status: 'failed',
            attempts: [reportAttempt({ status: 'failed', error: configuration })],
          }),
        ],
      }),
    );
    expect(xml).toContain('<error message="gone" type="DRIVER_CRASHED">DRIVER_CRASHED (launch): gone</error>');
    expect(xml).toContain(
      '<error message="no model" type="MODEL_UNAVAILABLE">MODEL_UNAVAILABLE: no model</error>',
    );
    expect(xml).not.toContain('<failure');
    expect(rootAttributes(xml)).toMatchObject({ tests: '2', failures: '0', errors: '2' });
  });

  it('falls back to the result status when a failed result carries no error', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({ status: 'timed-out', attempts: [reportAttempt({ status: 'timed-out' })] }),
          reportResult({
            id: 'result-2',
            testId: 'test-2',
            declarationIndex: 1,
            status: 'interrupted',
            attempts: [reportAttempt({ status: 'interrupted' })],
          }),
        ],
      }),
    );
    expect(xml).toContain('<failure message="timed-out" type="timed-out">timed-out</failure>');
    expect(xml).toContain('<skipped message="interrupted: the run was stopped"/>');
  });

  it('tells the failure an interrupted retry was cut short after', () => {
    const interrupt = reportError({ category: 'interrupted', code: 'INTERRUPTED', message: 'run interrupted in phase body' });
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            status: 'failed',
            attempts: [
              reportAttempt({ index: 0, status: 'failed', error: reportError() }),
              reportAttempt({ id: 'attempt-2', index: 1, status: 'interrupted', error: interrupt }),
            ],
          }),
        ],
      }),
    );
    expect(xml).toContain('<failure message="expected &quot;Sign in&quot; to be visible" type="ASSERTION_FAILED">');
    expect(rootAttributes(xml)).toMatchObject({ failures: '1', errors: '0', skipped: '0' });
  });

  it('renders an interrupted result as skipped with why, never as a failure or an error', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            status: 'interrupted',
            attempts: [
              reportAttempt({
                status: 'interrupted',
                error: { category: 'interrupted', code: 'INTERRUPTED', message: 'run interrupted in phase body', retryable: false },
              }),
            ],
          }),
        ],
      }),
    );
    expect(xml).toContain('<skipped message="interrupted: run interrupted in phase body"/>');
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', failures: '0', errors: '0', skipped: '1' });
  });

  it('renders skipped results with their reason and no attempt time', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            status: 'skipped',
            attempts: [],
            skip: { cause: 'filtered', reason: 'tag filter excluded it' },
          }),
        ],
      }),
    );
    expect(xml).toContain('time="0.000">');
    expect(xml).toContain('<skipped message="tag filter excluded it"/>');
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', skipped: '1' });
  });

  it('groups results into one suite per file, in report order', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({ file: 'tests/a.e2e.ts' }),
          reportResult({ id: 'result-2', testId: 'test-2', file: 'tests/b.e2e.ts' }),
          reportResult({ id: 'result-3', testId: 'test-3', file: 'tests/a.e2e.ts', targetId: 'webkit' }),
        ],
      }),
    );
    const suites = [...xml.matchAll(/<testsuite name="([^"]*)" tests="(\d+)"/g)].map((m) => [m[1], m[2]]);
    expect(suites).toEqual([
      ['tests/a.e2e.ts', '2'],
      ['tests/b.e2e.ts', '1'],
    ]);
    expect(xml).toContain('[webkit]');
  });

  it('escapes markup in attributes and text and strips control characters', () => {
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            titlePath: ['<b>bold</b> & "quoted"'],
            status: 'failed',
            attempts: [
              reportAttempt({
                status: 'failed',
                error: reportError({ message: 'line one\nline <two> & done' }),
              }),
            ],
          }),
        ],
      }),
    );
    expect(xml).toContain('name="&lt;b&gt;bold&lt;/b&gt; &amp; &quot;quoted&quot; [web]"');
    expect(xml).toContain('message="line one&#10;line &lt;two&gt;� &amp; done"');
    expect(xml).toContain('>ASSERTION_FAILED: line one\nline &lt;two&gt;� &amp; done</failure>');
    expect(xml).not.toContain('');
  });

  it('keeps a carriage return in the failure message and body as a character reference', () => {
    const error = serializeError(new TestError('ERROR', 'line one\r\nline two'));
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            status: 'failed',
            attempts: [reportAttempt({ status: 'failed', error })],
          }),
        ],
      }),
    );
    expect(xml).toContain('message="line one&#13;&#10;line two"');
    expect(xml).toContain('>ERROR: line one&#13;\nline two</failure>');
    expect(xml).not.toContain('\uFFFD');
    expect(xml).not.toContain('\r');
  });

  it('replaces XML-forbidden noncharacters and lone surrogates in text and attributes', () => {
    const lonePair = '\ud83d\ude00';
    const xml = render(
      reportDocument({
        results: [
          reportResult({
            titlePath: [`fffe\ufffe high\ud83d low\ude00 pair${lonePair}`],
            status: 'failed',
            attempts: [
              reportAttempt({
                status: 'failed',
                error: reportError({ message: `ffff\uffff end\udc00 start\udbff` }),
              }),
            ],
          }),
          reportResult({
            id: 'result-2',
            testId: 'test-2',
            declarationIndex: 1,
            status: 'skipped',
            attempts: [],
            skip: { cause: 'filtered', reason: `reason\ufffe\ud800` },
          }),
        ],
        errors: [reportError({ category: 'infrastructure', code: 'APP_UNREACHABLE', message: `run\uffff\udfff` })],
      }),
    );
    expect(xml).not.toMatch(/[\ufffe\uffff]/);
    expect(xml).toContain(`name="fffe\ufffd high\ufffd low\ufffd pair${lonePair} [web]"`);
    expect(xml).toContain('message="ffff\ufffd end\ufffd start\ufffd"');
    expect(xml).toContain('>ASSERTION_FAILED: ffff\ufffd end\ufffd start\ufffd</failure>');
    expect(xml).toContain('<skipped message="reason\ufffd\ufffd"/>');
    expect(xml).toContain('message="run\ufffd\ufffd" type="APP_UNREACHABLE"');
  });

  it('rejects the well-formedness check itself on a forbidden character', () => {
    expect(() => assertWellFormed('<?xml version="1.0" encoding="UTF-8"?>\n<a>\ufffe</a>\n')).toThrow(/forbidden/);
    expect(() => assertWellFormed('<?xml version="1.0" encoding="UTF-8"?>\n<a>\ud800</a>\n')).toThrow(/forbidden/);
    expect(() => assertWellFormed('<?xml version="1.0" encoding="UTF-8"?>\n<a><b></a>\n')).toThrow(/unbalanced/);
    expect(() => assertWellFormed('<?xml version="1.0" encoding="UTF-8"?>\n<a x="1 & 2"/>\n')).toThrow(/ampersand/);
  });

  it('adds a run suite with one <error> case per run-level error', () => {
    const xml = render(
      reportDocument({
        errors: [
          reportError({
            category: 'infrastructure',
            code: 'APP_UNREACHABLE',
            message: 'http://127.0.0.1:3000 did not answer',
            phase: 'launch',
          }),
        ],
      }),
    );
    expect(xml).toContain(
      '<testsuite name="run" tests="1" failures="0" errors="1" skipped="0" time="0.000">',
    );
    expect(xml).toContain('<testcase name="APP_UNREACHABLE (launch)" classname="run" time="0.000">');
    expect(xml).toContain(
      '<error message="http://127.0.0.1:3000 did not answer" type="APP_UNREACHABLE">' +
        'infrastructure error APP_UNREACHABLE (launch): http://127.0.0.1:3000 did not answer</error>',
    );
    expect(rootAttributes(xml)).toMatchObject({ tests: '1', errors: '1' });
  });

  it('reads a serial member from its group attempt', () => {
    const group: ReportSerialGroup = {
      id: 'group-1',
      serialId: 'checkout',
      declarationIndex: 0,
      file: 'tests/checkout.e2e.ts',
      source: { file: 'tests/checkout.e2e.ts', line: 1, column: 1 },
      titlePath: ['checkout'],
      targetId: 'web',
      platform: 'web',
      agent: 'default',
      repeat: 0,
      memberTestIds: ['test-1', 'test-2'],
      status: 'failed',
      attempts: [
        {
          ...reportAttempt({ status: 'failed', durationMs: 3000 }),
          status: 'failed',
          members: [
            {
              id: 'member-1',
              index: 0,
              testId: 'test-1',
              status: 'passed',
              startedAt: AT,
              durationMs: 1000,
              steps: [],
              secondaryErrors: [],
            },
            {
              id: 'member-2',
              index: 1,
              testId: 'test-2',
              status: 'failed',
              startedAt: AT,
              durationMs: 2000,
              steps: [],
              error: reportError({ message: 'cart is empty' }),
              secondaryErrors: [],
            },
          ],
        },
      ],
    };
    const xml = render(
      reportDocument({
        serialGroups: [group],
        results: [
          reportResult({
            file: 'tests/checkout.e2e.ts',
            titlePath: ['checkout', 'adds'],
            serialGroupId: 'group-1',
            attempts: [],
          }),
          reportResult({
            id: 'result-2',
            testId: 'test-2',
            declarationIndex: 1,
            file: 'tests/checkout.e2e.ts',
            titlePath: ['checkout', 'pays'],
            serialGroupId: 'group-1',
            status: 'failed',
            attempts: [],
          }),
        ],
      }),
    );
    expect(xml).toContain(
      '<testcase name="checkout &gt; adds [web]" classname="tests/checkout.e2e.ts" time="1.000"/>',
    );
    expect(xml).toContain(
      '<testcase name="checkout &gt; pays [web]" classname="tests/checkout.e2e.ts" time="2.000">',
    );
    expect(xml).toContain('<failure message="cart is empty" type="ASSERTION_FAILED">');
  });

  it('links the failure screenshot in system-out below artifactsDir', () => {
    expect(render(failedWithShot(), { artifactsDir: '.e2e/results' })).toContain('<system-out>[[ATTACHMENT|.e2e/results/checkout/001-failure.png]]</system-out>');
  });

  it.each([
    { name: 'no artifactsDir is given', document: failedWithShot(), options: {} },
    { name: 'the failure has no screenshot', document: failedWithShot({ failure: {} }), options: { artifactsDir: '.' } },
    {
      name: 'the screenshot has no path',
      document: failedWithShot({ artifacts: [shotArtifact('shot-1', undefined, 'https://example.com/shot.png')] }),
      options: { artifactsDir: '.' },
    },
  ])('writes no system-out when $name', ({ document, options }) => {
    expect(render(document, options)).not.toContain('<system-out>');
  });

  it('escapes XML characters in the attachment path', () => {
    const xml = render(failedWithShot({ artifacts: [shotArtifact('shot-1', 'shots/foo&<bar>.png')] }), { artifactsDir: '.e2e' });
    expect(xml).toContain('<system-out>[[ATTACHMENT|.e2e/shots/foo&amp;&lt;bar&gt;.png]]</system-out>');
  });

  it('picks the failure screenshot by id, not the first artifact', () => {
    const artifacts = [shotArtifact('other', 'shots/first.png'), shotArtifact('shot-1', 'shots/target.png')];
    const xml = render(failedWithShot({ artifacts }), { artifactsDir: '.' });
    expect(xml).toContain('<system-out>[[ATTACHMENT|shots/target.png]]</system-out>');
  });

  it('keeps the expected note between the flaky note and the screenshot', () => {
    const error = reportError({ code: 'ASSERTION_FAILED', message: 'cart is empty' });
    const covered = reportAttempt({ id: 'attempt-2', index: 1, status: 'passed', expectedFailure: { reason: 'bug 12', error } });
    const xml = render(failedWithShot({}, { status: 'flaky', extraAttempts: [covered] }), { artifactsDir: '.e2e' });
    expect(xml).toContain(
      '<system-out>flaky: 1 failed attempt before passing\nfailed as expected: bug 12\nASSERTION_FAILED: cart is empty\n[[ATTACHMENT|.e2e/checkout/001-failure.png]]</system-out>',
    );
  });

  it('links the failure screenshot of a test.fail pass after the expected note', () => {
    const error = reportError({ code: 'ASSERTION_FAILED', message: 'cart is empty' });
    const document = reportDocument({
      results: [
        reportResult({
          titlePath: ['checkout'],
          status: 'passed',
          attempts: [
            reportAttempt({
              status: 'passed',
              expectedFailure: { reason: 'bug 12', error },
              failure: { screenshot: 'shot-1' },
              artifacts: [shotArtifact('shot-1', 'checkout/001-failure.png')],
            }),
          ],
        }),
      ],
    });
    expect(render(document, { artifactsDir: '.e2e' })).toContain(
      '<system-out>failed as expected: bug 12\nASSERTION_FAILED: cart is empty\n[[ATTACHMENT|.e2e/checkout/001-failure.png]]</system-out>',
    );
    expect(render(document)).toContain('<system-out>failed as expected: bug 12\nASSERTION_FAILED: cart is empty</system-out>');
  });

  it('links the failure screenshot of a failed serial member', () => {
    const group: ReportSerialGroup = {
      id: 'group-1',
      serialId: 'checkout',
      declarationIndex: 0,
      file: 'tests/checkout.e2e.ts',
      source: { file: 'tests/checkout.e2e.ts', line: 1, column: 1 },
      titlePath: ['checkout'],
      targetId: 'web',
      platform: 'web',
      agent: 'default',
      repeat: 0,
      memberTestIds: ['test-1'],
      status: 'failed',
      attempts: [
        {
          ...reportAttempt({ status: 'failed', durationMs: 1000 }),
          status: 'failed',
          artifacts: [shotArtifact('member-shot', 'checkout/member-failure.png')],
          members: [
            {
              id: 'member-1',
              index: 0,
              testId: 'test-1',
              status: 'failed',
              startedAt: AT,
              durationMs: 1000,
              steps: [],
              failure: { screenshot: 'member-shot' },
              error: reportError({ message: 'member failed' }),
              secondaryErrors: [],
            },
          ],
        },
      ],
    };
    const document = reportDocument({
      serialGroups: [group],
      results: [reportResult({ titlePath: ['checkout', 'member'], serialGroupId: 'group-1', status: 'failed', attempts: [] })],
    });
    expect(render(document, { artifactsDir: '.e2e' })).toContain('<system-out>[[ATTACHMENT|.e2e/checkout/member-failure.png]]</system-out>');
  });
});

/** A screenshot artifact; `filePath` and `url` are set only when given. */
function shotArtifact(id: string, filePath?: string, url?: string) {
  return {
    id,
    kind: 'screenshot' as const,
    mediaType: 'image/png',
    redaction: 'complete' as const,
    producer: { kind: 'step' as const, stepId: 'step-0' },
    ...(filePath === undefined ? {} : { path: filePath }),
    ...(url === undefined ? {} : { url }),
  };
}

/**
 * A report with one failed test whose attempt recorded `checkout/001-failure.png`
 * as its failure screenshot. `attempt` overrides that attempt; `extraAttempts`
 * follow it, and `status` sets the result's.
 */
function failedWithShot(
  attempt: Parameters<typeof reportAttempt>[0] = {},
  result: { status?: 'flaky'; extraAttempts?: ReturnType<typeof reportAttempt>[] } = {},
): Report1Document {
  return reportDocument({
    results: [
      reportResult({
        titlePath: ['checkout'],
        status: result.status ?? 'failed',
        attempts: [
          reportAttempt({
            index: 0,
            status: 'failed',
            error: reportError({ message: 'heading not visible' }),
            failure: { screenshot: 'shot-1' },
            artifacts: [shotArtifact('shot-1', 'checkout/001-failure.png')],
            ...attempt,
          }),
          ...(result.extraAttempts ?? []),
        ],
      }),
    ],
  });
}

describe('junit', () => {
  const tmpDirs: string[] = [];

  /** A fresh directory removed after each test. */
  function makeTmpDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'junit-')));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the reporter on a failed run and returns the attachment line it wrote, if any. */
  async function attachmentFor(projectRoot: string, artifactsRoot: string): Promise<string | undefined> {
    const run: FinishedRun = {
      status: 'failed',
      exitCode: 1,
      projectRoot,
      artifactsRoot,
      reportPath: path.join(artifactsRoot, 'report.json'),
      outputDir: artifactsRoot,
      aiTracePath: undefined,
      report: failedWithShot(),
      traces: new Map(),
      redact: (text) => text,
    };
    const files = await junit().reportFiles!(run, new AbortController().signal);
    expect(files).toMatchObject([{ path: path.join(artifactsRoot, 'junit.xml'), label: 'JUnit' }]);
    const xml = files[0]!.content;
    assertWellFormed(xml);
    return /\[\[ATTACHMENT\|([^\]]*)\]\]/.exec(xml)?.[1];
  }

  it.each([
    { name: 'unset', ci: undefined, expected: '.e2e/results/checkout/001-failure.png' },
    { name: 'a parent of the project', ci: (root: string) => path.dirname(path.dirname(root)), expected: 'apps/testbed/.e2e/results/checkout/001-failure.png' },
    { name: 'the artifacts root itself', ci: (root: string) => path.join(root, '.e2e', 'results'), expected: 'checkout/001-failure.png' },
  ])('resolves the attachment when CI_PROJECT_DIR is $name', async ({ ci, expected }) => {
    const project = path.join(makeTmpDir(), 'apps', 'testbed');
    if (ci !== undefined) vi.stubEnv('CI_PROJECT_DIR', ci(project));
    else vi.stubEnv('CI_PROJECT_DIR', undefined);
    expect(await attachmentFor(project, path.join(project, '.e2e', 'results'))).toBe(expected);
  });

  it.each([
    { name: 'the repository root', link: (root: string) => root, expected: 'apps/testbed/.e2e/results/checkout/001-failure.png' },
    { name: 'the artifacts root', link: (root: string) => path.join(root, 'apps', 'testbed', '.e2e', 'results'), expected: 'checkout/001-failure.png' },
  ])('resolves through a CI_PROJECT_DIR symlinked to $name', async ({ link, expected }) => {
    const root = makeTmpDir();
    const project = path.join(root, 'apps', 'testbed');
    const artifacts = path.join(project, '.e2e', 'results');
    fs.mkdirSync(artifacts, { recursive: true });
    const symlink = path.join(makeTmpDir(), 'ci');
    fs.symlinkSync(link(root), symlink, 'dir');
    vi.stubEnv('CI_PROJECT_DIR', symlink);
    expect(await attachmentFor(project, artifacts)).toBe(expected);
  });

  it('resolves an artifacts root that is a symlink to CI_PROJECT_DIR', async () => {
    const ci = makeTmpDir();
    const artifacts = path.join(makeTmpDir(), 'results');
    fs.symlinkSync(ci, artifacts, 'dir');
    vi.stubEnv('CI_PROJECT_DIR', ci);
    expect(await attachmentFor(makeTmpDir(), artifacts)).toBe('checkout/001-failure.png');
  });

  it('writes the artifacts root equal to the project root as a bare path', async () => {
    vi.stubEnv('CI_PROJECT_DIR', undefined);
    const project = makeTmpDir();
    expect(await attachmentFor(project, project)).toBe('checkout/001-failure.png');
  });

  it.each([
    { name: 'CI_PROJECT_DIR', ci: true },
    { name: 'the project root', ci: false },
  ])('writes no attachment when the artifacts are outside $name', async ({ ci }) => {
    const project = makeTmpDir();
    if (ci) vi.stubEnv('CI_PROJECT_DIR', makeTmpDir());
    else vi.stubEnv('CI_PROJECT_DIR', undefined);
    expect(await attachmentFor(project, path.join(makeTmpDir(), 'results'))).toBeUndefined();
  });
});
