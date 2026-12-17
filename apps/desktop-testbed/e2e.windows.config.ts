import type { E2EConfig } from 'e2e';
import { desktop } from '@e2e-dev/desktop';
import base from './e2e.config.ts';

/**
 * The Windows suite: a Windows Forms sign-in form and controls window, the
 * counterpart of the AppKit app, driven through UI Automation in the
 * background with no physical input. Build the app with
 * `pnpm build:app:windows` and the driver with
 * `pnpm --filter @e2e-dev/desktop build:native`, then run
 * `pnpm test:windows` on a Windows x64 machine. Windows asks for no
 * permission.
 */
export default {
  ...base,
  projectId: 'dev.e2e.desktop-testbed-windows',
  tests: 'tests-windows/**/*.e2e.ts',
  targets: [{ name: 'windows', engine: desktop({ app: { appPath: 'build/SignInForm.exe' } }) }],
} satisfies E2EConfig;
