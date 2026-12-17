import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { github } from '@e2e-dev/github';
import { htmlReport } from '@e2e-dev/html-reporter';

/**
 * Deterministic suite against the benchmark scenarios. `pnpm test` builds the
 * Next.js app and serves the production build on the port below. Outside CI a
 * server already answering there is reused instead of started, which is the
 * loop for writing tests: keep `pnpm dev` running and re-run the suite.
 *
 * `benchmark.yml` runs it on every pull request; the GitHub reporter posts
 * the run as one comment there and says why when it cannot.
 */
const app = server({ executable: 'pnpm', args: ['run', 'start'], port: 4280, reuseExisting: true });

export default {
  projectId: 'dev.e2e.web-benchmark',
  tests: 'tests/**/*.e2e.ts',
  services: { app },
  targets: [
    {
      name: 'web',
      // The committed cache is keyed by this URL, so the target names it and needs the server.
      engine: web({ app: { url: 'http://127.0.0.1:4280' } }),
      needs: { app },
    },
  ],
  // The key names this suite's comment and PR artifact beside the agentic one's.
  reporters: ['list', github({ key: 'web', artifact: htmlReport() })],
  credentials: {
    // The Login Form scenario's hardcoded account; the page prints it as a hint.
    benchmark: {
      username: 'tester@tester.army',
      password: 'benchmark123',
    },
  },
} satisfies E2EConfig;
