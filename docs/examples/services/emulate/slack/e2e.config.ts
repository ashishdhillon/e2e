import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { slack } from './services/slack.ts';

export default defineConfig({
  projectId: 'dev.example.feedback',
  services: {
    slack,
    // The app under test, started after slack so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { slack },
      env: ({ port, services }) => ({
        PORT: String(port),
        SLACK_BOT_TOKEN: 'xoxb-test',
        SLACK_API_URL: `${services.slack.url}/api`,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
