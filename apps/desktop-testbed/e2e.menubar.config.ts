import type { E2EConfig } from 'e2e';
import { desktop } from '@e2e-dev/desktop';
import base from './e2e.config.ts';

/**
 * The menu bar suite: FocusTimer, an AppKit app with no Dock icon and no
 * window at launch, read by its status items alone (a titled one with a
 * menu, and an image-only one that shows a popover). `pnpm build:app` builds
 * it beside the other two; `pnpm test:menubar` runs this suite into
 * `.e2e/menubar`, and `pnpm test:all` runs it last.
 */
export default {
  ...base,
  projectId: 'dev.e2e.desktop-testbed-menubar',
  tests: 'tests-menubar/**/*.e2e.ts',
  targets: [{ name: 'macos', engine: desktop({ app: { appPath: 'build/FocusTimer.app' } }) }],
} satisfies E2EConfig;
