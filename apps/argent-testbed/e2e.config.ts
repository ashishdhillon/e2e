import type { E2EConfig } from 'e2e';
import { argent } from '@e2e-dev/argent-cloud';
import { mobile } from '@e2e-dev/mobile';

// Needs ARGENT_CLOUD_API_KEY and the app built with `pnpm run build:app`; the client comes with @e2e-dev/argent-cloud.
export default {
  targets: [
    {
      name: 'ios',
      engine: mobile({
        platform: 'ios',
        device: argent(),
        app: {
          bundleId: 'dev.e2e.examples.swiftui',
          appPath: 'build/Build/Products/Debug-iphonesimulator/HelloApp.app',
        },
      }),
    },
  ],
  workers: 1,
  // With --workers 2, each test may run in its own worker, so two machines are leased at once.
  fullyParallel: true,
} satisfies E2EConfig;
