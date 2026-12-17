/**
 * A string placeholder query compares after whitespace normalization, as core
 * resolves it for every other engine: runs of whitespace are one space and the
 * ends are trimmed, on the attribute and on the query. Exact stays whole and
 * case-sensitive, substring stays case-insensitive, and a RegExp is passed
 * through as before. The fixture is `/placeholders`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineCall, LocatorExpression, TextPattern } from '@e2e-dev/core/engine';
import type { WebEngine } from '../../src/index.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { appAt, call, openHandle, startWorker, type OpenedHandle, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

function operation(): EngineCall {
  return call({ timeoutMs: 30_000 });
}

/** A placeholder query for `value`. */
function byPlaceholder(value: TextPattern): LocatorExpression {
  return { kind: 'query', query: { kind: 'placeholder', value } };
}

const exact = (value: string): TextPattern => ({ kind: 'string', value, exact: true });
const substring = (value: string): TextPattern => ({ kind: 'string', value, exact: false });

interface Booted {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly opened: OpenedHandle;
}

async function boot(app: FixtureApp): Promise<Booted> {
  const { engine, worker } = await startWorker({}, { app: appAt(undefined, { site: new URL(app.url).hostname }) });
  return { engine, worker, opened: await openHandle(worker) };
}

async function shutdown(booted: Booted | undefined): Promise<void> {
  await booted?.opened.close();
  await booted?.worker.dispose({ signal: AbortSignal.timeout(30_000) });
}

describe('a string placeholder query', () => {
  let app: FixtureApp;
  let booted: Booted | undefined;
  let handle: AnySurface;
  const op = operation();
  const testIds = (value: TextPattern) => handle.locate(byPlaceholder(value), op).then((nodes) => nodes.map((node) => node.testId));

  beforeAll(async () => {
    app = await startFixtureApp();
    booted = await boot(app);
    ({ opened: { handle } } = booted);
    await handle.navigate({ url: `${app.url}/placeholders` }, op);
  });

  afterAll(async () => {
    await shutdown(booted);
    await app.close();
  });

  it('matches exactly after normalizing whitespace on both sides', async () => {
    expect(await testIds(exact('Search products'))).toEqual(['doubled']);
    expect(await testIds(exact('Search  products'))).toEqual(['doubled']);
    expect(await testIds(exact('search \t products'))).toEqual(['lower']);
    expect(await testIds(exact('Email'))).toEqual(['trailing']);
    expect(await testIds(exact('  Email\t'))).toEqual(['trailing']);
    expect(await testIds(exact('Line one Line two'))).toEqual(['broken']);
  });

  it('keeps an exact match whole, case-sensitive, and literal', async () => {
    expect(await testIds(exact('Search'))).toEqual(['search']);
    expect(await testIds(exact('search products'))).toEqual(['lower']);
    expect(await testIds(exact('Search product'))).toEqual([]);
    expect(await testIds(exact('Say "hi" >> now'))).toEqual(['quoted']);
    expect(await testIds(exact('a/b (c) [d]*'))).toEqual(['special']);
    expect(await testIds(exact('a/b (c) [d]'))).toEqual([]);
    expect(await testIds(exact('a\\\\"b \'c\\\\\' d\\\\`'))).toEqual(['backslashes']);
    expect(await testIds(exact('a\\"b \'c\\\' d\\`'))).toEqual(['one-backslash']);
    expect(await testIds(exact('Example: {"name":""}'))).toEqual(['adjacent-double']);
    expect(await testIds(exact("e.g. 5' 10''"))).toEqual(['adjacent-single']);
    expect(await testIds(exact(''))).toEqual(['empty', 'spaces']);
    expect(await testIds(exact('   '))).toEqual(['empty', 'spaces']);
    expect(await testIds(exact('Search\u00a0products'))).toEqual(['doubled']);
  });

  it('matches a case-insensitive substring after normalizing whitespace', async () => {
    expect(await testIds(substring('search products'))).toEqual(['doubled', 'lower']);
    expect(await testIds(substring(' SEARCH '))).toEqual(['doubled', 'lower', 'search']);
    expect(await testIds(substring('one line'))).toEqual(['broken']);
    expect(await testIds(substring('"hi" >>'))).toEqual(['quoted']);
    expect(await testIds(substring('""'))).toEqual(['adjacent-double']);
    expect(await testIds(substring("10''"))).toEqual(['adjacent-single']);
    expect(await testIds(substring('straße'))).toEqual(['sharp-s']);
    expect(await testIds(substring('scale k'))).toEqual(['kelvin']);
    expect(await testIds(substring('𐐨'))).toEqual(['deseret']);
    expect(await testIds(substring('\\\\"'))).toEqual(['backslashes']);
  });

  it('still matches a RegExp', async () => {
    expect(await testIds({ kind: 'regexp', source: 'products$', flags: 'i' })).toEqual(['doubled', 'lower']);
    expect(await testIds({ kind: 'regexp', source: '"hi" >>', flags: 'u' })).toEqual(['quoted']);
  });
});
