import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

export default {
  // The Vercel AI Gateway serves the model and reads AI_GATEWAY_API_KEY.
  // Only tests that use `agent` need it; tests/deterministic.e2e.ts runs without one.
  agents: {
    default: {
      model: gateway('openai/gpt-6-luna-fast'),
      system: 'You are a thorough QA agent. Verify every outcome.',
    },
  },
  services: {
    // The runner starts the Angular dev server and waits for it to answer.
    // Outside CI, a server you already started on that port is reused.
    app: server({ executable: 'npm', args: ['run', 'dev'], port: 4200, host: 'localhost', reuseExisting: true }),
  },
  targets: [
    { engine: web({ app: { service: 'app' } }) },
  ],
} satisfies E2EConfig;
