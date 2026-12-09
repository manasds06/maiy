import { join } from 'node:path';
import { SdkBridge } from './agent.ts';
import { config } from './config.ts';
import { Store } from './db.ts';
import { createApp } from './server.ts';

if (process.env.ANTHROPIC_API_KEY) {
  console.warn('Note: ANTHROPIC_API_KEY is set in your shell. Personal Agent ignores it and uses your Claude subscription sign-in.');
}

const store = new Store(join(config.dataDir, 'personal-agent.db'));
const bridge = new SdkBridge({ workspaceDir: config.workspaceDir });
const server = createApp({ store, bridge, webDist: config.webDist });

server.listen(config.port, config.host, () => {
  console.log(`Personal Agent is running at http://${config.host}:${config.port}`);
  const general = store.listAgents()[0];
  if (general) bridge.warmSpare(general, store.getSettings().keepWarm);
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
