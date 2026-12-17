import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';

export default defineConfig({
  services: {
    app: server({
      executable: 'npm',
      args: ({ port }) => ['run', 'dev', '--', '--port', String(port)],
      log: '.e2e/logs/app.log',
    }),
  },
  targets: [{ engine: web({ app: { service: 'app' } }) }],
});
