import type { E2EConfig } from 'e2e';
import { mobile } from '@e2e-dev/mobile';

export default {
  targets: [
    {
      name: 'android',
      engine: mobile({
        platform: 'android',
        app: {
          bundleId: 'com.example.app',
          appPath: '../app/build/outputs/apk/debug/app-debug.apk',
          launchArguments: { e2e: true },
          permissions: { notifications: 'grant' },
        },
      }),
    },
  ],
  workers: 1,
} satisfies E2EConfig;
