import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

// e2e reads CI the same way: unset, '', '0', and 'false' mean a local run.
const ci = !['', '0', 'false'].includes(process.env.CI?.trim().toLowerCase() ?? '');

export default {
  // Keep the `agents` entry that `init` wrote.
  services: {
    // CI serves the production build: run `next build` before `e2e run`.
    app: server(ci
      ? { executable: 'npm', args: ['run', 'start'], port: 3000, host: 'localhost' }
      : { executable: 'npm', args: ['run', 'dev'], port: 3000, host: 'localhost', reuseExisting: true }),
  },
  targets: [{ engine: web({ app: { service: 'app' } }) }],
} satisfies E2EConfig;
