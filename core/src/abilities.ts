import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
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

/** The real path of `p`, resolving symlinks in whatever part of it exists. */
function realish(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    tail.unshift(basename(head));
    head = parent;
  }
  let real = head;
  try {
    real = realpathSync(head);
  } catch {
    /* keep as is */
  }
  return tail.length ? join(real, ...tail) : real;
}

/** Whether `p` (absolute, or relative to the workspace) is the workspace or inside it, after symlinks. */
export function insideWorkspace(p: string, workspace: string): boolean {
  const ws = realish(resolve(workspace));
  const target = realish(resolve(workspace, p));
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
      case 'Glob':
        if (typeof i.path === 'string') paths.push(i.path);
        if (typeof i.pattern === 'string' && (isAbsolute(i.pattern) || i.pattern.split(/[\\/]/).includes('..'))) {
          paths.push(i.pattern.replace(/[*?[{].*$/, '') || '/');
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
export function abilityOptions(
  abilities: string[],
  workspace: string,
): Pick<Options, 'tools' | 'allowedTools' | 'hooks' | 'sandbox'> {
  const tools = sdkTools(abilities);
  const local = tools.some((t) => t === 'Bash' || FILE_TOOLS.includes(t));
  const out: Pick<Options, 'tools' | 'allowedTools' | 'hooks' | 'sandbox'> = { tools, allowedTools: [...tools] };
  if (local) out.hooks = { PreToolUse: [{ hooks: [workspaceGuard(workspace)] }] };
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
