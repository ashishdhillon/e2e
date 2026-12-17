import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile';
import { argent } from '@e2e-dev/argent-cloud';

export default {
  targets: [{
    name: 'ios',
    engine: mobile({
      platform: 'ios',
      device: argent(),
      app: {
        bundleId: 'dev.e2e.examples.swiftui',
        appPath: 'build/Build/Products/Debug-iphonesimulator/HelloApp.app',
      },
    }),
  }],
  workers: 2,
} satisfies E2EConfig;
