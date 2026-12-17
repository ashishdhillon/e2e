import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile';

export default {
  targets: [
    {
      name: 'ios',
      engine: mobile({
        platform: 'ios',
        device: 'iPhone 17',
        app: {
          bundleId: 'com.example.app',
          appPath: '../build/Build/Products/Debug-iphonesimulator/MyApp.app',
          launchArguments: ['-uitesting', '-mockServer', 'http://localhost:9001'],
          permissions: { camera: 'grant', location: 'grant' },
        },
      }),
    },
  ],
  workers: 1,
} satisfies E2EConfig;
