import { launch } from '@e2e-dev/core';
import { desktop } from '@e2e-dev/desktop/engine';

await using context = await launch(desktop({ app: { appPath: 'build/MyApp.app' } }));
await context.app.open();
await context.screen.getByRole('textbox', 'Username').fill('ada');
await context.screen.getByRole('button', 'Sign in').tap();
await context.app.close();
