import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abilityOptions, insideWorkspace, sdkTools, workspaceGuard } from '../src/abilities.ts';

const root = mkdtempSync(join(tmpdir(), 'pa-ab-'));
const ws = join(root, 'workspace');
mkdirSync(join(ws, 'notes'), { recursive: true });
mkdirSync(join(root, 'secret'));
symlinkSync(join(root, 'secret'), join(ws, 'link'));
symlinkSync(join(root, 'secret', 'nope', 'evil.plist'), join(ws, 'dangling'));
symlinkSync(join(root, 'secret-missing'), join(ws, 'dangling-dir'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('abilities', () => {
  it('maps abilities to Claude Code tools', () => {
    expect(sdkTools(['WebSearch'])).toEqual(['WebSearch']);
    expect(sdkTools(['Files', 'Commands', 'WebFetch'])).toEqual(['WebFetch', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']);
    expect(sdkTools(['Nope'])).toEqual([]);
  });

  it('knows what is inside the workspace', () => {
    expect(insideWorkspace(join(ws, 'notes/a.md'), ws)).toBe(true);
    expect(insideWorkspace('notes/new/b.md', ws)).toBe(true); // relative, not yet existing
    expect(insideWorkspace(ws, ws)).toBe(true);
    expect(insideWorkspace(join(ws, '../secret/x'), ws)).toBe(false);
    expect(insideWorkspace('../secret', ws)).toBe(false);
    expect(insideWorkspace(join(ws + '-evil', 'x'), ws)).toBe(false);
    expect(insideWorkspace(join(ws, 'link/x'), ws)).toBe(false); // symlink out
    expect(insideWorkspace('/etc/passwd', ws)).toBe(false);
    expect(insideWorkspace(join(ws, 'dangling'), ws)).toBe(false); // dangling symlink pointing out
    expect(insideWorkspace(join(ws, 'dangling-dir/x.md'), ws)).toBe(false);
    expect(insideWorkspace('~/.ssh/id_rsa', ws)).toBe(false);
    expect(insideWorkspace('~', ws)).toBe(false);
  });

  it('the guard refuses file tools outside the workspace', async () => {
    const guard = workspaceGuard(ws);
    const decide = async (tool_name: string, tool_input: object) => {
      const out = (await guard({ hook_event_name: 'PreToolUse', tool_name, tool_input } as never, 'id', { signal: new AbortController().signal })) as {
        hookSpecificOutput?: { permissionDecision?: string };
      };
      return out.hookSpecificOutput?.permissionDecision ?? 'pass';
    };
    expect(await decide('Read', { file_path: join(ws, 'notes/a.md') })).toBe('pass');
    expect(await decide('Read', { file_path: '/Users/someone/.ssh/id_rsa' })).toBe('deny');
    expect(await decide('Write', { file_path: join(ws, '../x') })).toBe('deny');
    expect(await decide('Edit', { file_path: join(ws, 'link/x') })).toBe('deny');
    expect(await decide('Glob', { pattern: '**/*.md' })).toBe('pass');
    expect(await decide('Glob', { pattern: '/etc/*' })).toBe('deny');
    expect(await decide('Glob', { pattern: '../**' })).toBe('deny');
    expect(await decide('Glob', { pattern: '{/etc/*,x}' })).toBe('deny');
    expect(await decide('Glob', { pattern: '~/*' })).toBe('deny');
    expect(await decide('Glob', { pattern: '**/*.md', path: '~' })).toBe('deny');
    expect(await decide('Write', { file_path: join(ws, 'dangling') })).toBe('deny');
    expect(await decide('NotebookEdit', { notebook_path: '/etc/x.ipynb' })).toBe('deny');
    expect(await decide('Grep', { pattern: 'x', path: '/etc' })).toBe('deny');
    expect(await decide('Grep', { pattern: 'x' })).toBe('pass');
    expect(await decide('Bash', { command: 'ls' })).toBe('pass');
    expect(await decide('Bash', { command: 'ls', dangerouslyDisableSandbox: true })).toBe('deny');
    expect(await decide('WebSearch', { query: 'x' })).toBe('pass');
  });

  it('turns on the sandbox only for commands', () => {
    const web = abilityOptions(['WebSearch'], ws);
    expect(web).toEqual({ tools: ['WebSearch'], allowedTools: ['WebSearch'] });
    const all = abilityOptions(['WebSearch', 'Files', 'Commands'], ws);
    expect(all.tools).toContain('Bash');
    expect(all.allowedTools).toEqual(all.tools);
    expect(all.hooks?.PreToolUse).toHaveLength(1);
    expect(all.settings).toEqual({ permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true } });
    expect(all.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
    expect(all.sandbox?.filesystem?.allowWrite).toEqual([ws]);
    expect(abilityOptions(['Files'], ws).sandbox).toBeUndefined();
  });
});
