import { lstatSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';

/** What an agent can be allowed to do. Files and Commands stay inside the workspace folder. */
export const ABILITIES = ['WebSearch', 'WebFetch', 'Files', 'Commands'] as const;
export type Ability = (typeof ABILITIES)[number];

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'];
const EXPANDS: Record<string, string[]> = { WebSearch: ['WebSearch'], WebFetch: ['WebFetch'], Files: FILE_TOOLS, Commands: ['Bash'] };

/** Claude Code tool names for a list of abilities, in a stable order. */
export function sdkTools(abilities: string[]): string[] {
  return ABILITIES.filter((a) => abilities.includes(a)).flatMap((a) => EXPANDS[a]);
}

const expandHome = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

/**
 * Where `p` really points, following every symlink along the way, including ones whose target
 * doesn't exist yet (a write through a dangling link would create the file at its target).
 */
function realish(p: string, depth = 0): string {
  if (depth > 40) return '/__symlink_loop__';
  const parts = resolve(p).split(sep).filter(Boolean);
  let cur: string = sep;
  for (let i = 0; i < parts.length; i++) {
    const next = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(next);
    } catch {
      return join(next, ...parts.slice(i + 1)); // the rest doesn't exist, so it holds no links
    }
    cur = st.isSymbolicLink() ? realish(resolve(cur, readlinkSync(next)), depth + 1) : next;
  }
  return cur;
}

/** Whether `p` (absolute, or relative to the workspace) is the workspace or inside it, after symlinks. */
export function insideWorkspace(p: string, workspace: string): boolean {
  const ws = realish(resolve(workspace));
  const target = realish(resolve(workspace, expandHome(p)));
  return target === ws || target.startsWith(ws + sep);
}

const deny = (reason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason },
});

/** Runs before every tool call: file tools must stay in the workspace, and commands must stay sandboxed. */
export function workspaceGuard(workspace: string): HookCallback {
  const outside = `Only files inside the workspace folder (${workspace}) can be used. Ask the user to move what you need there.`;
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const i = (input.tool_input ?? {}) as Record<string, unknown>;
    const paths: string[] = [];
    switch (input.tool_name) {
      case 'Read':
      case 'Write':
      case 'Edit':
        paths.push(typeof i.file_path === 'string' ? i.file_path : '/');
        break;
      case 'NotebookEdit':
        paths.push(typeof i.notebook_path === 'string' ? i.notebook_path : '/');
        break;
      case 'Glob':
        if (typeof i.path === 'string') paths.push(i.path);
        if (typeof i.pattern === 'string') {
          // Each brace alternative is its own pattern; any that is absolute, starts at home or climbs out must stay inside.
          for (const alt of i.pattern.split(/[{},]/)) {
            const a = alt.trim();
            if (isAbsolute(a) || a.startsWith('~') || a.split(/[\\/]/).includes('..')) paths.push(a.replace(/[*?[].*$/, '') || '/');
          }
        }
        break;
      case 'Grep':
        if (typeof i.path === 'string') paths.push(i.path);
        break;
      case 'Bash':
        if (i.dangerouslyDisableSandbox) return deny('Commands always run in the sandbox.');
        return {};
      default:
        return {};
    }
    return paths.every((p) => insideWorkspace(p, workspace)) ? {} : deny(outside);
  };
}

/** Tool options for an agent's abilities. Commands run in Claude Code's sandbox: workspace only, no network. */
export type AbilityOptions = Pick<Options, 'tools' | 'allowedTools' | 'hooks' | 'sandbox'> & {
  settings?: { permissions: { blockReadsOutsideWorkingDirectories: boolean; blockWritesOutsideWorkingDirectories: boolean } };
};

export function abilityOptions(abilities: string[], workspace: string): AbilityOptions {
  const tools = sdkTools(abilities);
  const local = tools.some((t) => t === 'Bash' || FILE_TOOLS.includes(t));
  const out: AbilityOptions = { tools, allowedTools: [...tools] };
  if (local) {
    out.hooks = { PreToolUse: [{ hooks: [workspaceGuard(workspace)] }] };
    // A second, symlink-aware fence from Claude Code itself (the working directory is the workspace).
    out.settings = { permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } };
  }
  if (tools.includes('Bash')) {
    out.sandbox = {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: { allowWrite: [workspace], denyRead: [homedir()], allowRead: [workspace] },
      network: { allowedDomains: [] },
    };
  }
  return out;
}
