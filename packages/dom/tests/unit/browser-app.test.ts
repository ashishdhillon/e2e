import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { browserApp, leftFileApp } from '../../src/browser-app.ts';

describe('browserApp', () => {
  it('normalizes the origin and keeps the base path separate from the frame site', () => {
    expect(browserApp('shop.EXAMPLE.co.uk:443/shop/../app')).toEqual({
      base: { href: 'https://shop.example.co.uk/app', origin: 'https://shop.example.co.uk', basePath: '/app' },
      file: false, site: 'example.co.uk', origin: 'https://shop.example.co.uk',
    });
    expect(browserApp('localhost:443').base.href).toBe('http://localhost:443/');
    expect(browserApp('localhost:3000').base.href).toBe('http://localhost:3000/');
    expect(browserApp('file:8443/report').file).toBe(false);
    expect(browserApp('[::1]:8080').site).toBe('[::1]');
  });

  it.each([undefined, '', '  '])('requires a non-empty URL (%s)', (url) => {
    expect(() => browserApp(url)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });

  it.each(['ftp://site.test', 'http://site.test', 'https://u:p@site.test', 'https://site.test/?q', 'https://site.test/#x', 'file:///tmp/', 'file://remote/path', '127.0.0.1:0'])('rejects %s', (url) => {
    expect(() => browserApp(url)).toThrowError(expect.objectContaining({ code: 'INVALID_APP_URL' }));
  });

  it('withholds escaped files and directories, including symbolic links', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'browser-app-'));
    try {
      const app = browserApp(pathToFileURL(path.join(directory, 'index.html')).href);
      expect(app).toMatchObject({ file: true, site: undefined, origin: undefined });
      const problem = (relative: string) => leftFileApp(new URL(relative, app.base.href).href, app.base);
      expect(problem('page.html')).toBeUndefined();
      expect(problem('../private.txt')).toContain('outside');
      expect(problem('./')).toContain('directory');
      symlinkSync(path.dirname(directory), path.join(directory, 'link'), 'junction');
      expect(problem('link/private.txt')).toContain('outside');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
