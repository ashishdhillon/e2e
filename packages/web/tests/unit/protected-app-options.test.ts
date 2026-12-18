/**
 * The `headers`, `credentialOrigins`, `testIdAttribute`, `touchscreen`, `userAgent`, `locale`, `timezoneId`, `colorScheme`, `reducedMotion`, `initScripts`, and `screencast` options are checked at
 * config load, so a header the browser could never send or an attribute no
 * element could carry fails the run before a browser launches. What the
 * browser does with valid ones is in tests/integration. `app.basicAuth` is
 * core's to check and resolve; the engine only scopes the resolved credential.
 */

import { describe, expect, it } from 'vitest';
import { contextSettings } from '../../src/options.ts';
import { webSettings } from '../../src/worker.ts';
import { web, type WebOptions } from '../../src/index.ts';
import { configuredHeadersFor, credentialOrigins, httpCredentials } from '../../src/protected-app.ts';

describe('per-context web options', () => {
  it('checks overrides against the shared browser settings and rejects engine-only keys', () => {
    const settings = webSettings({ headers: { 'Accept-Language': 'en' }, deviceScaleFactor: 2 }, undefined);
    expect(() => contextSettings(settings, { locale: 'de-DE' })).toThrow(/accept-language/);
    expect(() => contextSettings(settings, { viewport: null })).toThrow(/deviceScaleFactor/);
    expect(() => contextSettings(settings, { viewport: { width: 0, height: 800 } })).toThrow(/viewport/);
    expect(() => contextSettings(settings, { timezoneId: 'unknown' })).toThrow(/timezoneId/);
    const invalid = expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('web launch overrides') });
    expect(() => contextSettings(settings, { locale: '!!' })).toThrow(invalid);
    // @ts-expect-error engine settings cannot be changed on a single context
    expect(() => contextSettings(settings, { browser: 'firefox' })).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('"browser"') }),
    );
  });
});

describe('web({ headers })', () => {
  it('rejects a header name outside the token grammar as INVALID_CONFIG', () => {
    for (const name of ['x bypass', 'x:bypass', '', 'x\nbypass']) {
      expect(() => web({ headers: { [name]: 'v' } })).toThrowError(/invalid header name/);
    }
  });

  it('rejects a value that is not a string or carries a control character, tab excepted', () => {
    expect(() => web({ headers: { 'x-a': 1 as unknown as string } })).toThrowError(/must be a string/);
    expect(() => web({ headers: { 'x-a': 'v\r\nx-b: injected' } })).toThrowError(/control character/);
    expect(() => web({ headers: { 'x-a': 'token\u0000suffix' } })).toThrowError(/control character/);
    expect(() => web({ headers: { 'x-a': '\u007f' } })).toThrowError(/control character/);
    expect(() => web({ headers: { 'x-a': 'a\tb' } })).not.toThrow();
  });

  it('rejects headers that are not a plain object, null included', () => {
    for (const headers of [['x-a'], null, 'x-a: v', 3]) {
      expect(() => web({ headers: headers as unknown as Record<string, string> })).toThrowError(
        /must be an object/,
      );
    }
  });
});

describe('web({ credentialOrigins })', () => {
  const headers = { 'x-preview': 'token' };

  it('accepts exact http and https origins beside headers or the app\'s basicAuth, a trailing slash included', () => {
    const url = 'http://127.0.0.1:3000';
    expect(() => web({ headers, credentialOrigins: ['https://api.example.com', 'http://127.0.0.1:4000/'] }).validate!({ url }, {})).not.toThrow();
    expect(() => web({ credentialOrigins: ['https://api.example.com'] }).validate!({ url, basicAuth: { username: 'ada', password: 'x' } }, {})).not.toThrow();
  });

  it('rejects an entry that is not an origin, naming it', () => {
    const cases: [unknown, RegExp][] = [
      ['https://api.example.com/v1', /\[0\] must be an origin.*got "https:\/\/api\.example\.com\/v1"/],
      ['https://api.example.com?x=1', /\[0\] must be an origin/],
      ['https://api.example.com#top', /\[0\] must be an origin/],
      ['https://user:pass@api.example.com', /\[0\] must be an origin/],
      ['ftp://api.example.com', /\[0\] must be an origin/],
      ['api.example.com', /\[0\] must be an origin/],
      [3, /\[0\] must be an origin.*got number/],
      // These parse as URLs but match no request.
      ['https://*.vercel.app', /\[0\] must be an exact origin.*wildcard/],
      ['http://*:3000', /\[0\] must be an exact origin.*wildcard/],
      ['http://127.0.0.1:0', /\[0\] must name the port.*port 0/],
    ];
    for (const [origin, message] of cases) {
      expect(() => web({ headers, credentialOrigins: [origin as string] })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) }));
    }
    expect(() => web({ headers, credentialOrigins: 'https://api.example.com' as unknown as string[] })).toThrowError(/must be an array of origins/);
  });

  it('rejects credentialOrigins without headers or the app\'s basicAuth to send', () => {
    expect(() => web({ credentialOrigins: ['https://api.example.com'] }).validate!({ url: 'http://127.0.0.1:3000' }, {})).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/requires web\(\{ headers \}\) or the app's basicAuth/) }),
    );
  });
});

describe('web({ basicAuth })', () => {
  it('points at the app field it moved to', () => {
    expect(() => web({ basicAuth: { username: 'ada', password: 'x' } } as unknown as WebOptions)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/moved to the target's app: app: \{ url, basicAuth/) }),
    );
  });
});

describe('web({ testIdAttribute })', () => {
  it('rejects anything that is not an attribute name as INVALID_CONFIG', () => {
    for (const attribute of ['', 'data qa', 'data="qa"']) {
      expect(() => web({ testIdAttribute: attribute })).toThrowError(
        /testIdAttribute.*must be an attribute name/,
      );
    }
  });
});

describe('web({ touchscreen })', () => {
  it('rejects a value that is not a boolean as INVALID_CONFIG', () => {
    // @ts-expect-error: a config written in JavaScript can pass a string, which the engine refuses at load.
    expect(() => web({ touchscreen: 'yes' })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ touchscreen }) must be a boolean, got a string' }),
    );
  });

  it.each<'firefox' | 'webkit'>(['firefox', 'webkit'])('refuses touchscreen: true on %s, which cannot send a long press, a drag, or a swipe by touch', (browser) => {
    expect(() => web({ browser, touchscreen: true })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("Use browser: 'chromium'") }));
  });

  it('accepts touchscreen: true on chromium, and any browser without it', () => {
    expect(() => web({ touchscreen: true })).not.toThrow();
    expect(() => web({ browser: 'chromium', touchscreen: true })).not.toThrow();
    expect(() => web({ browser: 'firefox', touchscreen: false })).not.toThrow();
    expect(() => web({ browser: 'webkit' })).not.toThrow();
  });

  it('includes touchscreen in replayProfile only when enabled', () => {
    expect(web().replayProfile?.(undefined)).toBeUndefined();
    expect(web({ touchscreen: false }).replayProfile?.(undefined)).toBeUndefined();
    expect(web({ touchscreen: true }).replayProfile?.(undefined)).toMatchObject({
      browser: 'chromium',
      touchscreen: true,
    });
  });
});

describe('web({ userAgent })', () => {
  it('rejects an empty or non-string value and a control character', () => {
    expect(() => web({ userAgent: '' })).toThrowError(/non-empty string/);
    expect(() => web({ userAgent: 3 as unknown as string })).toThrowError(/non-empty string/);
    expect(() => web({ userAgent: 'a\r\nx-injected: 1' })).toThrowError(/control character/);
  });

  it('rejects a user-agent header beside it, which would override it on the app site only', () => {
    expect(() => web({ userAgent: 'playwright', headers: { 'User-Agent': 'other' } })).toThrowError(/conflict/);
    expect(() => web({ userAgent: 'playwright', headers: { 'x-preview': 'token' } })).not.toThrow();
  });
});

describe('web({ locale, timezoneId })', () => {
  it('accepts a time zone alias', () => {
    expect(() => web({ timezoneId: 'US/Eastern' })).not.toThrow();
  });

  it('rejects a value that is no language tag or time zone', () => {
    for (const locale of ['', 'de_DE', 'und']) {
      expect(() => web({ locale })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/BCP 47/) }));
    }
    for (const timezoneId of ['', 'Mars/Olympus_Mons', '+01:00', 'utc']) {
      expect(() => web({ timezoneId })).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/IANA time zone/) }));
    }
  });

  it('rejects an accept-language header beside locale, which would override it on the app site only', () => {
    expect(() => web({ locale: 'de-DE', headers: { 'Accept-Language': 'fr' } })).toThrowError(/conflict/);
    expect(() => web({ locale: 'de-DE', headers: { 'x-preview': 'token' } })).not.toThrow();
  });
});

describe('web({ colorScheme, reducedMotion })', () => {
  it('accepts the emulated values on a persistent context', () => {
    const connect = { cdpEndpoint: () => 'ws://127.0.0.1:9222', reconnectEndpoint: () => 'ws://127.0.0.1:9222' };
    expect(() => web({ connect, colorScheme: 'dark', reducedMotion: 'reduce' })).not.toThrow();
  });

  it('rejects any other value as INVALID_CONFIG, listing the ones it takes', () => {
    const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });
    expect(() => web({ colorScheme: 'Dark' } as unknown as WebOptions)).toThrow(
      refused('web({ colorScheme }) must be "light", "dark", or "no-preference", got "Dark"'),
    );
    expect(() => web({ reducedMotion: true } as unknown as WebOptions)).toThrow(
      refused('web({ reducedMotion }) must be "reduce" or "no-preference", got true'),
    );
    // A value no message could serialize still gets the configuration error, not a TypeError.
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(() => web({ colorScheme: circular } as unknown as WebOptions)).toThrow(
      refused('web({ colorScheme }) must be "light", "dark", or "no-preference", got an object'),
    );
  });
});

describe('web({ initScripts })', () => {
  it('rejects anything else, naming the entry', () => {
    const refused = (message: RegExp) => expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(message) });
    const cases: [unknown, RegExp][] = [
      ['window.x = 1', /must be an array of scripts/],
      [[3], /\[0\] must be a string of source, a \{ path \}, or a function, got number/],
      [['ok', null], /\[1\] must be a string of source.*got null/],
      [[{ path: '' }], /\[0\] path must be a non-empty string/],
      [[{ content: 'x' }], /\[0\] takes only path, got content/],
      // oxlint-disable-next-line no-sparse-arrays -- the hole is the case
      [['ok', , 'ok'], /\[1\] must be a string of source.*got undefined/],
    ];
    for (const [initScripts, message] of cases) {
      expect(() => web({ initScripts: initScripts as NonNullable<WebOptions['initScripts']> })).toThrow(refused(message));
    }
  });
});

describe('web({ screencast })', () => {
  it('rejects a fractional or empty size, a quality outside 0-100, and an unknown key as INVALID_CONFIG', () => {
    for (const screencast of [null, [], 'on', 1, new Date()]) {
      expect(() => web({ screencast } as unknown as Parameters<typeof web>[0])).toThrow(/must be a plain object/);
    }
    const invalid = [
      { size: { width: 1280.5, height: 720 } },
      { quality: 101 },
      { size: { width: 1280, height: 720, depth: 2 } },
    ];
    for (const screencast of invalid) {
      expect(() => web({ screencast } as unknown as Parameters<typeof web>[0])).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    }
    expect(() => web({ screencast: { mode: 'on' } } as unknown as Parameters<typeof web>[0])).toThrow(/which attempts record is the config's video/);
  });

  it('refuses the old video key, naming screencast', () => {
    expect(() => web({ video: {} } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('web({ video }) was renamed web({ screencast })') }),
    );
  });
});

describe('web({ browser })', () => {
  it('rejects a name the engine does not launch, which would run chromium under it', () => {
    expect(() => web({ browser: 'Firefox' } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ browser }) must be one of chromium, firefox, webkit, or a browser provider, got "Firefox"' }),
    );
  });

  it('rejects a value that is neither a name nor a provider, naming only its kind', () => {
    for (const [browser, kind] of [[null, 'null'], [5, 'a number'], [['chromium'], 'an array']] as const) {
      expect(() => web({ browser } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(new RegExp(`got ${kind}$`)) }),
      );
    }
  });

  it('takes the three browser names', () => {
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(() => web({ browser })).not.toThrow();
    }
  });
});

describe('web({ viewport })', () => {
  it('rejects a viewport that is not a size of whole pixels, each side at least 1', () => {
    const invalid = [390, { width: 390 }, { width: 1.5, height: 10 }, { width: 100, height: 0 }];
    for (const viewport of invalid) {
      expect(() => web({ viewport } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ viewport }) must be { width, height } in whole pixels, each at least 1' }),
      );
    }
  });

  it('names a key a size does not have', () => {
    expect(() => web({ viewport: { width: 390, height: 844, deviceScaleFactor: 2 } } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ viewport }) has unknown key "deviceScaleFactor"; it is { width, height }' }),
    );
  });

  it('takes a size, and null for the browser window', () => {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1, height: 1 }, null]) {
      expect(() => web({ viewport })).not.toThrow();
    }
  });
});

describe('web({ deviceScaleFactor })', () => {
  it('rejects a factor that is not a number above 0', () => {
    for (const deviceScaleFactor of [0, Number.POSITIVE_INFINITY, '2']) {
      expect(() => web({ deviceScaleFactor } as unknown as Parameters<typeof web>[0])).toThrow(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ deviceScaleFactor }) must be a number above 0' }),
      );
    }
  });

  it('needs a viewport size', () => {
    expect(() => web({ viewport: null, deviceScaleFactor: 2 })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'web({ deviceScaleFactor }) needs a viewport size; viewport: null leaves the window at its own scale' }),
    );
  });

  it('takes a whole or fractional factor, with the default viewport or a size', () => {
    expect(() => web({ deviceScaleFactor: 2 })).not.toThrow();
    expect(() => web({ deviceScaleFactor: 1.5, viewport: { width: 390, height: 844 } })).not.toThrow();
  });
});

describe('web() option keys', () => {
  const refused = (message: string) => expect.objectContaining({ code: 'INVALID_CONFIG', message });

  it('rejects an option it does not know, naming the nearest driving option', () => {
    expect(() => web({ viewprt: { width: 1, height: 1 } } as unknown as Parameters<typeof web>[0])).toThrow(
      refused('web() has unknown key "viewprt"; did you mean "viewport"?'),
    );
    expect(() => web({ launchOptions: {} } as unknown as Parameters<typeof web>[0])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^web\(\) has unknown key "launchOptions"; expected one of /) }),
    );
  });

  it('rejects an unknown key inside connect', () => {
    const cdpEndpoint = () => 'ws://127.0.0.1:9222';
    expect(() => web({ connect: { cdpEndpoint, reconectEndpoint: cdpEndpoint } } as unknown as Parameters<typeof web>[0])).toThrow(
      refused('web({ connect }) has unknown key "reconectEndpoint"; did you mean "reconnectEndpoint"?'),
    );
  });

  it('keeps the removed options their own messages', () => {
    expect(() => web({ allowedOrigins: [] } as unknown as Parameters<typeof web>[0])).toThrow(/allowedOrigins }\) is gone/);
  });
});

describe('basic-auth credentials', () => {
  const app = 'http://127.0.0.1:3000';

  it('scopes one entry to each origin: the app\'s, then the extras, normalized', () => {
    const origins = credentialOrigins(app, ['https://API.example.com:443/', 'http://127.0.0.1:3000']);
    const credentials = httpCredentials({ username: 'ada', password: 'plain-value' }, origins, 'chromium');
    expect(credentials).toEqual([
      { username: 'ada', password: 'plain-value', origin: app },
      { username: 'ada', password: 'plain-value', origin: 'https://api.example.com' },
    ]);
  });

  it('sends nothing, on any browser, for an app with no origin and no extra listed', () => {
    const none = credentialOrigins(undefined, undefined);
    for (const browser of ['chromium', 'firefox', 'webkit'] as const) {
      expect(httpCredentials({ username: 'ada', password: 'plain-value' }, none, browser)).toEqual([]);
    }
    expect(configuredHeadersFor('file:///tmp/site/index.html', none, { 'x-preview': 'token' })).toBeUndefined();
  });

  it('goes unscoped on WebKit when an origin is on a default port or an IPv6 host, which WebKit cannot match', () => {
    const plain = { username: 'ada', password: 'plain-value' };
    for (const extra of ['https://api.example.com', 'http://[::1]:3000']) {
      expect(httpCredentials(plain, credentialOrigins(app, [extra]), 'webkit')).toEqual([plain]);
    }
    expect(httpCredentials(plain, credentialOrigins(app, ['http://localhost:4000']), 'webkit')).toEqual([
      { ...plain, origin: app },
      { ...plain, origin: 'http://localhost:4000' },
    ]);
    expect(httpCredentials(plain, credentialOrigins('https://example.com', undefined), 'firefox')).toEqual([
      { ...plain, origin: 'https://example.com' },
    ]);
  });
});
