/** Compile-time assertions for media emulation: the features and values `web()` and `context.emulateMedia` take. */
import { web, type WebContext } from '../../src/index.ts';

declare const context: WebContext;
void context.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
void context.emulateMedia({ reducedMotion: 'no-preference' });
void context.emulateMedia({});
web({ app: { url: 'https://app.example' }, colorScheme: 'no-preference', reducedMotion: 'reduce' });

// @ts-expect-error a color scheme is light, dark, or no-preference.
void context.emulateMedia({ colorScheme: 'sepia' });
// @ts-expect-error reduced motion is reduce or no-preference, not a boolean.
web({ app: { url: 'https://app.example' }, reducedMotion: true });
// @ts-expect-error only the emulated features are taken.
void context.emulateMedia({ forcedColors: 'active' });
// @ts-expect-error the features go in one object.
void context.emulateMedia();
