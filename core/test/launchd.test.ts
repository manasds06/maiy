import { describe, expect, it } from 'vitest';
import { LABEL, launchAgentPlist } from '../src/launchd.ts';

describe('login item', () => {
  it('starts maiy at login and restarts it after a crash', () => {
    const xml = launchAgentPlist({ node: '/opt/node/bin/node', repo: '/Users/me/My <Apps>/maiy', home: '/Users/me' });
    expect(LABEL).toBe('com.maiy.core');
    expect(xml).toContain('<string>com.maiy.core</string>');
    expect(xml).toContain('<string>/opt/node/bin/node</string>');
    expect(xml).toContain('<string>/Users/me/My &lt;Apps&gt;/maiy/core/src/index.ts</string>');
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(xml).toContain('<string>/Users/me/Library/Logs/maiy.log</string>');
    expect(xml).toMatch(/<key>PATH<\/key>\s*<string>\/opt\/node\/bin:\/Users\/me\/\.local\/bin:/);
  });
});
