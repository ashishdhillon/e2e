import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

const vocabulary = 'The catalog lists books. A backorder is a book sold before it is in stock.';

const reviewed = `
Already reviewed by the team. Do not report these again unless the app now
behaves clearly differently or worse, and then say what changed:
- /catalog: a book shows a negative stock count (intended: backorders)
- /checkout: "Recieve" is misspelled on the newsletter label (already filed)
`;

export default {
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
  agents: {
    default: { model: gateway('openai/gpt-6-luna-fast'), context: vocabulary },
    explorer: { model: gateway('openai/gpt-6-luna-fast'), context: `${vocabulary}\n${reviewed}` },
  },
} satisfies E2EConfig;
