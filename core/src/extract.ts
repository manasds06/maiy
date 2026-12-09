import { query } from '@anthropic-ai/claude-agent-sdk';
import { tmpdir } from 'node:os';
import { cleanEnv } from './agent.ts';
import type { Extractor } from './memory.ts';

export const EXTRACTION_MODEL = 'claude-haiku-5-5';

/** One short, tool-less Haiku call that returns the model's text. Nothing is saved to Claude's history. */
export const sdkExtractor: Extractor = async (prompt) => {
  const q = query({
    prompt,
    options: {
      model: EXTRACTION_MODEL,
      tools: [],
      allowedTools: [],
      maxTurns: 1,
      persistSession: false,
      settingSources: [],
      strictMcpConfig: true,
      permissionMode: 'dontAsk',
      cwd: tmpdir(),
      systemPrompt: 'You pick out lasting facts about a user from a chat and reply with JSON only.',
      env: cleanEnv(),
    },
  });
  let text = '';
  for await (const m of q) {
    if (m.type === 'result') {
      if (m.is_error || m.subtype !== 'success') throw new Error('Memory check failed');
      text = m.result;
    }
  }
  return text;
};
