// Run maiy in the background from login (a macOS LaunchAgent), or stop doing so.
//   npm run background:install   build, install and start it now
//   npm run background:uninstall stop it and remove the login item
//   npm run background:status    is it running?
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LABEL, launchAgentPlist } from '../core/src/launchd.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const home = homedir();
const plist = join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
const domain = `gui/${process.getuid()}`;
const launchctl = (...args) => {
  try {
    return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return null;
  }
};

const cmd = process.argv[2];
if (process.platform !== 'darwin') {
  console.error('The background login item is for macOS.');
  process.exit(1);
}
if (cmd === 'install') {
  console.log('Building the web app…');
  execFileSync('npm', ['run', 'build'], { cwd: repo, stdio: 'inherit' });
  mkdirSync(dirname(plist), { recursive: true });
  mkdirSync(join(home, 'Library/Logs'), { recursive: true });
  writeFileSync(plist, launchAgentPlist({ node: process.execPath, repo, home }));
  launchctl('bootout', `${domain}/${LABEL}`);
  if (launchctl('bootstrap', domain, plist) === null) {
    console.error(`Couldn’t start it. Is maiy already running in a Terminal (npm start)? Stop that first (Ctrl+C), then run this again.`);
    process.exit(1);
  }
  console.log(`maiy now runs in the background and starts when you log in: http://127.0.0.1:4317\nLogs: ~/Library/Logs/maiy.log`);
} else if (cmd === 'uninstall') {
  launchctl('bootout', `${domain}/${LABEL}`);
  if (existsSync(plist)) rmSync(plist);
  console.log('maiy no longer runs in the background. Use “npm start” to run it in a Terminal.');
} else if (cmd === 'status') {
  const out = launchctl('print', `${domain}/${LABEL}`);
  if (!out) console.log('Not installed. Run “npm run background:install”.');
  else console.log(/state = running/.test(out) ? 'Running in the background.' : 'Installed, but not running right now (see ~/Library/Logs/maiy.log).');
} else {
  console.log('Use: npm run background:install | background:uninstall | background:status');
}
