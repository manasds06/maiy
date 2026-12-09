import { join } from 'node:path';
import { SdkBridge } from './agent.ts';
import { config } from './config.ts';
import { Store } from './db.ts';
import { sdkExtractor } from './extract.ts';
import { createApp } from './server.ts';
import { macNotifier } from './notify.ts';

if (process.env.ANTHROPIC_API_KEY) {
  console.warn('Note: ANTHROPIC_API_KEY is set in your shell. Personal Agent ignores it and uses your Claude subscription sign-in.');
}

const store = new Store(join(config.dataDir, 'personal-agent.db'));
const bridge = new SdkBridge({ workspaceDir: config.workspaceDir });
const server = createApp({ store, bridge, webDist: config.webDist, extract: sdkExtractor, notify: macNotifier });

server.on('error', (e: NodeJS.ErrnoException) => {
  console.error(e.code === 'EADDRINUSE' ? `maiy is already running on port ${config.port} (in the background or another Terminal).` : e.message);
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  console.log(`maiy is running at http://${config.host}:${config.port}`);
  server.jobs.start();
  // Get Claude ready for General so the first reply is quick.
  const general = store.listAgents()[0];
  if (general && store.getSettings().keepWarm) server.warmAgent(general);
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await bridge.shutdown();
  store.close();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
