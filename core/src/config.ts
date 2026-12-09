import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Agent } from './db.ts';

const home = homedir();

export const config = {
  host: '127.0.0.1',
  port: Number(process.env.PA_PORT ?? 4317),
  dataDir: process.env.PA_DATA_DIR ?? join(home, 'Library', 'Application Support', 'PersonalAgent'),
  workspaceDir: process.env.PA_WORKSPACE_DIR ?? join(home, 'PersonalAgent', 'workspace'),
  webDist: new URL('../../web/dist/', import.meta.url),
};

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const PHASE1_TOOLS = ['WebSearch', 'WebFetch'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
];

export const BASE_SYSTEM_PROMPT = [
  "You are the user's personal assistant, running in a private app on their Mac.",
  'Be direct and concise. Use Markdown when it helps (lists, tables, code blocks).',
  'You can search the web and read web pages when a question needs current or specific information; say briefly what you looked up.',
  'You cannot edit files or run commands yet.',
].join(' ');

/** Who this agent is: its name, its job and how it talks. */
export function agentPrompt(a: Pick<Agent, 'name' | 'instructions' | 'personality'>): string {
  const parts = [`Your name is ${a.name}.`];
  if (a.instructions.trim()) parts.push(`Your job: ${a.instructions.trim()}`);
  if (a.personality.trim()) parts.push(`Your personality and how you talk: ${a.personality.trim()}`);
  return parts.join('\n');
}
