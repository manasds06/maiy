export interface ToolUse { id: string; name: string; detail?: string }
export interface Message { id: string; conversationId: string; role: 'user' | 'assistant'; content: string; tools: ToolUse[]; error: string | null; createdAt: number }
export interface Conversation { id: string; agentId: string; title: string; sdkSessionId: string | null; createdAt: number; updatedAt: number }
export interface Agent { id: string; name: string; icon: string; instructions: string; allowedTools: string[]; model: string; effort: string }
export interface Settings { keepWarm: boolean; idleMinutes: number; theme: 'system' | 'light' | 'dark' }
export interface Status {
  auth: { signedIn: boolean | null; method?: string; email?: string; subscription?: string; detail?: string };
  liveSessions: number;
  spare: string;
}
export interface Meta { models: { id: string; label: string }[]; efforts: string[] }

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 204) return undefined as T;
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error ?? `Request failed (${r.status})`);
  return data as T;
}

export const api = {
  status: (refresh = false) => req<Status>('GET', refresh ? '/status?refresh=1' : '/status'),
  meta: () => req<Meta>('GET', '/meta'),
  conversations: () => req<Conversation[]>('GET', '/conversations'),
  createConversation: () => req<Conversation>('POST', '/conversations', {}),
  renameConversation: (id: string, title: string) => req<Conversation>('PATCH', `/conversations/${id}`, { title }),
  deleteConversation: (id: string) => req<void>('DELETE', `/conversations/${id}`),
  messages: (id: string) => req<Message[]>('GET', `/conversations/${id}/messages`),
  stop: (id: string) => req<{ stopped: boolean }>('POST', `/conversations/${id}/stop`, {}),
  warm: (id: string) => req<{ ok: boolean }>('POST', `/conversations/${id}/warm`, {}),
  agents: () => req<Agent[]>('GET', '/agents'),
  updateAgent: (id: string, patch: Partial<Agent>) => req<Agent>('PATCH', `/agents/${id}`, patch),
  settings: () => req<Settings>('GET', '/settings'),
  updateSettings: (patch: Partial<Settings>) => req<Settings>('PATCH', '/settings', patch),
};

export type StreamEvent =
  | { event: 'start'; data: { userMessage: Message; conversation: Conversation } }
  | { event: 'text'; data: { delta: string } }
  | { event: 'tool'; data: { status: 'start' | 'end'; tool: ToolUse } }
  | { event: 'error'; data: { code: string; message: string } }
  | { event: 'done'; data: { message: Message | null; timing?: { firstTokenMs?: number; totalMs: number; warm: string } } };

/** POST a message and read the server-sent events from the response body. */
export async function sendMessage(conversationId: string, text: string, onEvent: (e: StreamEvent) => void) {
  const r = await fetch(`/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!r.ok || !r.body) {
    const data = await r.json().catch(() => ({}));
    throw new Error(data.error ?? `Request failed (${r.status})`);
  }
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = 'message';
      let data = '';
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      if (data) onEvent({ event, data: JSON.parse(data) } as StreamEvent);
    }
  }
}
