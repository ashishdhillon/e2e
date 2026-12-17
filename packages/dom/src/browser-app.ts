import { ConfigurationError, normalizeBaseUrl, resolveNavigationUrl, siteOf, type NormalizedBaseUrl } from '@e2e-dev/core/engine';

export interface BrowserApp {
  readonly base: NormalizedBaseUrl;
  readonly file: boolean;
  readonly origin: string | undefined;
  readonly site: string | undefined;
}

/** Resolve the browser's navigation base, credential origin and frame site for a fixed URL or a running service. */
export function browserApp(url: string | undefined): BrowserApp {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'a browser needs app.url, such as http://localhost:3000');
  }
  const base = normalizeBaseUrl(url.trim());
  const file = base.origin === 'file://';
  return { base, file, origin: file ? undefined : base.origin, site: file ? undefined : siteOf(new URL(base.href).hostname) };
}

/** Use the same decoded path and symlink checks for a page-initiated navigation as for a typed URL. */
export function leftFileApp(location: string | undefined, base: NormalizedBaseUrl): string | undefined {
  if (base.origin !== 'file://' || location === undefined || URL.parse(location)?.protocol !== 'file:') return undefined;
  try {
    resolveNavigationUrl(location, base);
    return undefined;
  } catch (cause) {
    if (cause instanceof ConfigurationError) return cause.message;
    throw cause;
  }
}
