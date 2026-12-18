import { describe, expect as vexpect, it } from 'vitest';
import { z } from 'zod';
import { expect as e2eExpect } from '../../src/expect/index.ts';
import { TestError } from '@e2e-dev/core/lib/internal/errors';
import type { WebResponse } from '@e2e-dev/core/lib/types';

/** A response as the web engine returns it; only `url` and `status` matter to toBeOK. */
function response(status: number, url = 'https://api.test/orders'): WebResponse {
  return {
    url,
    status,
    ok: status >= 200 && status <= 299,
    statusText: '',
    headers: {},
    body: async () => Buffer.from(''),
    json: async <T>() => ({}) as T,
    text: async () => '',
  };
}

function failsWith(fn: () => void, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    vexpect(error).toBeInstanceOf(TestError);
    vexpect((error as TestError).code).toBe('ASSERTION_FAILED');
    vexpect((error as TestError).message).toMatch(pattern);
    return;
  }
  vexpect.fail('expected assertion to fail');
}

function refuses(fn: () => void, message: string): void {
  vexpect(fn).toThrow(vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message }));
}

describe('value matchers', () => {
  it('toBe uses Object.is, and a message opens the failure text, negated too', () => {
    e2eExpect(Number.NaN).toBe(Number.NaN);
    failsWith(() => e2eExpect<unknown>({}).toBe({}), /to be/);
    failsWith(() => e2eExpect(0).toBe(-0 as never), /to be/);
    failsWith(() => e2eExpect(false, 'the user exists through the API').toBe(true), /^the user exists through the API: expected false to be true$/);
    failsWith(() => e2eExpect(1, 'count').not.toBe(1), /^count: expected 1 not to be 1$/);
  });

  it('toEqual compares Map and Set entries, not only own keys', () => {
    e2eExpect({ a: [1, { b: 2 }] }).toEqual({ a: [1, { b: 2 }] });
    failsWith(() => e2eExpect({ a: 1 }).toEqual({ a: 2 }), /to equal/);
    failsWith(() => e2eExpect(new Map([['k', 1]])).toEqual(new Map([['k', 2]])), /to equal/);
    failsWith(() => e2eExpect(new Set([1])).toEqual(new Set([2])), /to equal/);
  });

  it('truthy, falsy, null, undefined, and defined', () => {
    e2eExpect(1).toBeTruthy();
    e2eExpect(0).not.toBeTruthy();
    e2eExpect('').toBeFalsy();
    e2eExpect(null).toBeNull();
    e2eExpect(undefined).not.toBeNull();
    e2eExpect(undefined).toBeUndefined();
    e2eExpect(null).toBeDefined();
    failsWith(() => e2eExpect(0).toBeTruthy(), /^expected 0 to be truthy/);
    failsWith(() => e2eExpect(1).toBeFalsy(), /^expected 1 to be falsy/);
    failsWith(() => e2eExpect(undefined).toBeNull(), /^expected undefined to be null/);
    failsWith(() => e2eExpect(null).not.toBeNull(), /^expected value not to be null/);
    failsWith(() => e2eExpect(null).toBeUndefined(), /^expected null to be undefined/);
    failsWith(() => e2eExpect(undefined).not.toBeUndefined(), /^expected value not to be undefined/);
    failsWith(() => e2eExpect(undefined).toBeDefined(), /to be defined/);
  });

  it('toContain checks a substring or an equal item, and refuses a string matcher on a string', () => {
    e2eExpect('hello world').toContain('world');
    e2eExpect([{ a: 1 }]).toContain({ a: 1 });
    e2eExpect(new Set(['x'])).toContain('x');
    failsWith(() => e2eExpect([1]).toContain(9), /to contain/);
    failsWith(() => e2eExpect(42 as unknown as string).toContain(1), /string or collection/);
    failsWith(() => e2eExpect('abc').toContain(e2eExpect.stringContaining('a')), /requires a string/);
  });

  it('toMatch takes a substring or a regexp, refuses a predicate, and tests a global or sticky regexp the same way each time', () => {
    e2eExpect('order #42').toMatch('#42');
    e2eExpect('order #42').toMatch(/#\d+/);
    failsWith(() => e2eExpect('abc').toMatch(/xyz/), /to match/);
    const predicate = ((text: string) => text === 'xyz') as unknown as RegExp;
    vexpect(() => e2eExpect('abc').toMatch(predicate)).toThrow(vexpect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    const global = /done/g;
    e2eExpect('done').toMatch(global);
    e2eExpect('done').toMatch(global);
    failsWith(() => e2eExpect('done').not.toMatch(global), /not to match/);
    const sticky = /done/y;
    e2eExpect('done').toMatch(sticky);
    e2eExpect('done').toMatch(sticky);
  });

  it('numeric comparisons include the bound only when inclusive, and keep a bigint bound', () => {
    e2eExpect(5).toBeGreaterThan(4);
    e2eExpect(4).toBeGreaterThanOrEqual(4);
    e2eExpect(4).toBeLessThanOrEqual(4);
    failsWith(() => e2eExpect(4).toBeGreaterThan(4), /greater than 4/);
    failsWith(() => e2eExpect(4).toBeLessThan(4), /less than 4/);
    failsWith(() => e2eExpect(4).not.toBeLessThanOrEqual(4), /not to be less than or equal/);
    failsWith(() => e2eExpect('x' as unknown as number).toBeGreaterThan(2), /requires a number/);
    e2eExpect(5).toBeGreaterThan(3n as unknown as number);
    failsWith(() => e2eExpect(5).not.toBeGreaterThan(3n as unknown as number), /not to be greater than 3/);
  });

  it('toBeCloseTo follows the half-unit rule of the last kept digit', () => {
    e2eExpect(59.996).toBeCloseTo(60);
    e2eExpect(Number.POSITIVE_INFINITY).toBeCloseTo(Number.POSITIVE_INFINITY);
    e2eExpect(59.9).toBeCloseTo(60, 0);
    failsWith(() => e2eExpect(59.99).toBeCloseTo(60), /close to 60 \(2 digits\)/);
    failsWith(() => e2eExpect(60).not.toBeCloseTo(60), /not to be close/);
    failsWith(() => e2eExpect(60).toBeCloseTo(60, -1), /non-negative integer/);
    failsWith(() => e2eExpect('60' as unknown as number).toBeCloseTo(60), /requires a number/);
  });

  it('refuses an expected value that is not a number, so the negated form cannot pass', () => {
    const missing = undefined as unknown as number;
    refuses(() => e2eExpect(500).not.toBeGreaterThan(missing), 'toBeGreaterThan expected must be a number, got undefined');
    refuses(() => e2eExpect(0.3).not.toBeCloseTo(missing), 'toBeCloseTo expected must be a number, got undefined');
    refuses(() => e2eExpect([1, 2, 3]).not.toHaveLength(missing), 'toHaveLength expected must be a non-negative integer, got undefined');
    refuses(() => e2eExpect('ab').not.toHaveLength(1.5), 'toHaveLength expected must be a non-negative integer, got 1.5');
  });

  it('toBeOK passes on a 2xx status and fails on the statuses around it, negated too', () => {
    e2eExpect(response(200)).toBeOK();
    e2eExpect(response(299)).toBeOK();
    e2eExpect(response(199)).not.toBeOK();
    e2eExpect(response(300)).not.toBeOK();
    failsWith(() => e2eExpect(response(199)).toBeOK(), /^expected a 2xx status, got 199 from https:\/\/api\.test\/orders$/);
    failsWith(() => e2eExpect(response(300)).toBeOK(), /^expected a 2xx status, got 300 from/);
    failsWith(() => e2eExpect(response(200)).not.toBeOK(), /^expected a status outside 2xx, got 200 from https:\/\/api\.test\/orders$/);
    failsWith(() => e2eExpect(response(299)).not.toBeOK(), /^expected a status outside 2xx, got 299 from/);
  });

  it('toBeOK names the origin and path of the response URL, never its credentials, query, or fragment', () => {
    failsWith(
      () => e2eExpect(response(500, 'https://user:pass@api.test/orders/7?token=t0ken#frag')).toBeOK(),
      /^expected a 2xx status, got 500 from https:\/\/api\.test\/orders\/7$/,
    );
    failsWith(() => e2eExpect(response(500, 'data:text/plain,t0ken')).toBeOK(), /^expected a 2xx status, got 500$/);
    failsWith(() => e2eExpect(response(404), 'the order exists').toBeOK(), /^the order exists: expected a 2xx status, got 404 from/);
  });

  it('toBeOK refuses a value that is not a response by its kind, negated too', () => {
    const cases: [unknown, string][] = [
      [200, 'a number'],
      [null, 'null'],
      [{ status: 200 }, 'an object without a numeric status and a string url'],
    ];
    for (const [value, kind] of cases) {
      const refused = new RegExp(`^toBeOK requires a response, got ${kind}$`);
      failsWith(() => e2eExpect(value as never as WebResponse).toBeOK(), refused);
      failsWith(() => e2eExpect(value as never as WebResponse).not.toBeOK(), refused);
    }
  });

  it('toBeOK refusing a look-alike prints neither its URL nor its fields, keeps the message, and reads no getter', () => {
    let bodyReads = 0;
    let urlReads = 0;
    const lookalike = {
      status: '500',
      get url() {
        urlReads += 1;
        throw new Error('the url getter ran');
      },
      get body() {
        bodyReads += 1;
        return 'secret body';
      },
    };
    failsWith(
      () => e2eExpect(lookalike as never as WebResponse, 'lookup').not.toBeOK(),
      /^lookup: toBeOK requires a response, got an object without a numeric status and a string url$/,
    );
    vexpect([urlReads, bodyReads]).toEqual([0, 0]);
    const tokenUrl = { status: '500', url: 'https://api.test/orders?token=t0ken' };
    failsWith(() => e2eExpect(tokenUrl as never as WebResponse).toBeOK(), /^toBeOK requires a response, got an object without a numeric status and a string url$/);
  });

  it('toMatchObject matches a subset recursively, arrays element-wise, and refuses a non-object', () => {
    const order = { id: 7, customer: { name: 'Ada', email: 'ada@example.test' }, lines: [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }] };
    e2eExpect(order).toMatchObject({ customer: { name: 'Ada' } });
    e2eExpect(order).toMatchObject({ lines: [{ sku: 'a' }, { sku: 'b' }] });
    failsWith(() => e2eExpect(order).toMatchObject({ lines: [{ sku: 'a' }] }), /to match object/);
    failsWith(() => e2eExpect(order).toMatchObject({ missing: 1 }), /to match object/);
    failsWith(() => e2eExpect(order).not.toMatchObject({ id: 7 }), /not to match object/);
    failsWith(() => e2eExpect(7 as unknown as object).toMatchObject({}), /requires an object/);
    failsWith(() => e2eExpect({}).toMatchObject(null as unknown as object), /takes an object/);
  });

  it('toMatchObject compares a RegExp by source and flags, and a URL by its href', () => {
    const route = { path: /cart/i, method: 'GET' };
    e2eExpect(route).toMatchObject({ path: /cart/i });
    e2eExpect(route).not.toMatchObject({ path: /cart/ });
    e2eExpect({ rules: [{ path: null }] }).not.toMatchObject({ rules: [{ path: /cart/i }] });
    e2eExpect({ status: 'paid' }).not.toMatchObject({ status: /^paid$/ });
    const link = { href: new URL('https://shop.test/cart'), label: 'Cart' };
    e2eExpect(link).toMatchObject({ href: new URL('https://shop.test/cart') });
    e2eExpect(link).not.toMatchObject({ href: new URL('https://shop.test/checkout') });
    e2eExpect({ links: [{ href: null }] }).not.toMatchObject({ links: [{ href: new URL('https://shop.test/cart') }] });
    e2eExpect({ href: 'https://shop.test/cart' }).not.toMatchObject({ href: new URL('https://shop.test/cart') });
  });

  it('toHaveLength reads a numeric length', () => {
    e2eExpect('abc').toHaveLength(3);
    e2eExpect({ length: 4 }).toHaveLength(4);
    failsWith(() => e2eExpect([1, 2]).toHaveLength(3), /^expected \[1,2\] to have length 3, got 2$/);
    failsWith(() => e2eExpect('ab').not.toHaveLength(2), /not to have length 2/);
    failsWith(() => e2eExpect(42).toHaveLength(2), /numeric length/);
    failsWith(() => e2eExpect({}).toHaveLength(0), /numeric length/);
  });

  it('toHaveProperty walks a dotted or array path, optionally checking the value', () => {
    const user = { name: 'Ada', address: { city: 'London', 'zip.code': 'N1' }, tags: ['a', 'b'], none: undefined };
    e2eExpect(user).toHaveProperty('address.city', 'London');
    e2eExpect(user).toHaveProperty(['address', 'zip.code'], 'N1');
    e2eExpect(user).toHaveProperty(['tags', 1], 'b');
    e2eExpect(user).toHaveProperty('none');
    e2eExpect(user).toHaveProperty('none', undefined);
    e2eExpect(user).not.toHaveProperty('name', 'Bob');
    failsWith(() => e2eExpect(user).toHaveProperty('address.street'), /to have property "address.street"$/);
    failsWith(() => e2eExpect(user).toHaveProperty('name', 'Bob'), /expected property "name" of .* to equal "Bob", got "Ada"/);
    failsWith(() => e2eExpect(user).toHaveProperty('age', 3), /to have property "age" equal to 3/);
    failsWith(() => e2eExpect(user).not.toHaveProperty('name'), /not to have property "name"/);
    failsWith(() => e2eExpect(user).not.toHaveProperty('name', 'Ada'), /not to equal "Ada"/);
    failsWith(() => e2eExpect(user).toHaveProperty(''), /dotted path/);
    failsWith(() => e2eExpect(null).toHaveProperty('a'), /to have property "a"/);
  });

  it('toHaveProperty reads a primitive on the path through its wrapper, as Jest does', () => {
    const tag = { label: 'abc', count: 3, none: null };
    e2eExpect(tag).toHaveProperty('label.length', 3);
    e2eExpect(tag).toHaveProperty(['label', 0], 'a');
    e2eExpect(tag).not.toHaveProperty('label.3');
    e2eExpect(tag).toHaveProperty('count.toFixed');
    e2eExpect('abc').toHaveProperty('length', 3);
    e2eExpect(tag).toHaveProperty('none', null);
    failsWith(() => e2eExpect(tag).toHaveProperty('none.length'), /to have property "none.length"$/);
  });
});

describe('asymmetric matchers', () => {
  it('match by their rule and read by their description in a failure', () => {
    e2eExpect(1n).toEqual(e2eExpect.any(BigInt));
    e2eExpect(0).toEqual(e2eExpect.anything());
    e2eExpect(null).not.toEqual(e2eExpect.anything());
    e2eExpect([3, 1, 2]).toEqual(e2eExpect.arrayContaining([1, 2]));
    e2eExpect('order #42').toEqual(e2eExpect.stringMatching('#42'));
    failsWith(() => e2eExpect('1').toEqual(e2eExpect.any(Number)), /to equal Any<Number>$/);
    failsWith(() => e2eExpect(undefined).toEqual(e2eExpect.anything()), /to equal Anything$/);
    failsWith(() => e2eExpect({ a: 1 }).toEqual(e2eExpect.objectContaining({ b: 1 })), /ObjectContaining/);
    failsWith(() => e2eExpect('hello').toEqual(e2eExpect.stringContaining('world')), /StringContaining "world"/);
  });

  it('reuses expect.stringMatching across fields with a global or sticky pattern', () => {
    for (const pattern of [/paid/g, /paid/y]) {
      pattern.lastIndex = 2;
      const paid = e2eExpect.stringMatching(pattern);
      e2eExpect({ before: 'paid', after: 'paid' }).toEqual({ before: paid, after: paid });
      vexpect(pattern.lastIndex).toBe(2);
    }
    e2eExpect('unpaid').not.toEqual(e2eExpect.stringMatching(/paid/y));
  });

  it('are honoured inside every structural matcher', () => {
    const payload = { id: 'usr_1', tags: ['a', 'b'], profile: { name: 'Ada', age: 36 } };
    e2eExpect(payload).toEqual({
      id: e2eExpect.stringMatching(/^usr_/),
      tags: e2eExpect.arrayContaining(['b']),
      profile: e2eExpect.objectContaining({ name: e2eExpect.any(String) }),
    });
    e2eExpect(payload).toMatchObject({ profile: { age: e2eExpect.any(Number) } });
    e2eExpect([{ id: 1 }, { id: 2 }]).toContain(e2eExpect.objectContaining({ id: 2 }));
    failsWith(() => e2eExpect(payload).toMatchObject({ profile: { age: e2eExpect.any(String) } }), /to match object/);
    failsWith(() => e2eExpect([{ id: 1 }]).toContain(e2eExpect.objectContaining({ id: 2 })), /to contain/);
    failsWith(() => e2eExpect(payload).toHaveProperty('profile.age', e2eExpect.any(String)), /to equal Any<String>, got 36/);
  });
});

describe('toMatchSchema', () => {
  const User = z.object({ id: z.number(), email: z.email(), role: z.enum(['admin', 'member']).default('member') });

  it('returns the schema output for a matching value, defaults applied', () => {
    vexpect(e2eExpect<unknown>({ id: 1, email: 'ada@example.com' }).toMatchSchema(User)).toEqual({ id: 1, email: 'ada@example.com', role: 'member' });
  });

  it('fails listing every issue by its path', () => {
    failsWith(
      () => e2eExpect<unknown>([{ id: 1, email: 'ada@example.com' }, { id: '2', email: 'nope' }]).toMatchSchema(z.array(User)),
      /to match the schema:\n- 1\.id: .+\n- 1\.email: /,
    );
    failsWith(() => e2eExpect<unknown>(null, 'GET /users').toMatchSchema(User), /^GET \/users: expected null to match the schema:\n- /);
  });

  it('negates, returning nothing', () => {
    vexpect(e2eExpect<unknown>({ id: 'x' }).not.toMatchSchema(User)).toBeUndefined();
    failsWith(() => e2eExpect<unknown>({ id: 1, email: 'ada@example.com' }).not.toMatchSchema(User), /not to match the schema/);
  });

  it('refuses a value that is no Standard Schema, and a schema that validates asynchronously', () => {
    vexpect(() => e2eExpect<unknown>({}).toMatchSchema({} as never)).toThrow(
      vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'toMatchSchema schema must implement Standard Schema v1' }),
    );
    const Async = z.string().refine(async () => true);
    vexpect(() => e2eExpect<unknown>('x').toMatchSchema(Async)).toThrow(
      vexpect.objectContaining({ code: 'INVALID_ARGUMENT', message: vexpect.stringContaining('validates asynchronously') }),
    );
  });
});
