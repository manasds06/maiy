export interface ToolUse { id: string; name: string; detail?: string }
export interface MemoryNote { id: string; memoryId: string; kind: 'added' | 'updated' | 'forgotten'; content: string; undone: boolean }
export interface Message {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  tools: ToolUse[];
  error: string | null;
  createdAt: number;
  memory?: MemoryNote[];
  artifacts?: ArtifactCard[];
}
export interface ArtifactCard { id: string; title: string }
export interface ArtifactInfo { id: string; agentId: string | null; title: string; versions: number; createdAt: number; updatedAt: number }
export interface Artifact extends ArtifactInfo { html: string }
export type MemoryCategory = 'preference' | 'person' | 'project' | 'deadline' | 'fact';
export interface Memory { id: string; category: MemoryCategory; content: string; agentId: string | null; createdAt: number; updatedAt: number }
export const INCOGNITO = 'incognito';
export interface Agent {
  id: string;
  name: string;
  icon: string;
  instructions: string;
  personality: string;
  allowedTools: string[];
  model: string;
  effort: string;
  lastMessage?: { role: 'user' | 'assistant'; content: string; createdAt: number } | null;
}
export interface Page { messages: Message[]; hasMore: boolean }
export interface Settings {
  keepWarm: boolean;
  idleMinutes: number;
  theme: 'system' | 'light' | 'dark';
  briefs: { morning: string | null; evening: string | null };
  nudges: boolean;
}
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped';
export interface TaskStep { at: number; kind: 'tool' | 'text'; text: string }
export interface Task {
  id: string;
  agentId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  result: string | null;
  error: string | null;
  steps: TaskStep[];
  source: 'chat' | 'schedule' | 'user';
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}
export interface Schedule {
  id: string;
  agentId: string;
  kind: 'reminder' | 'task';
  text: string;
  cron: string | null;
  at: number | null;
  nextRun: number | null;
  lastRun: number | null;
}
export interface JournalEntry { day: string; content: string }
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
  messages: (agentId: string, before?: string) => req<Page>('GET', `/agents/${agentId}/messages?limit=40${before ? `&before=${before}` : ''}`),
  clearHistory: (agentId: string) => req<void>('DELETE', `/agents/${agentId}/messages`),
  stop: (agentId: string) => req<{ stopped: boolean }>('POST', agentId === INCOGNITO ? '/incognito/stop' : `/agents/${agentId}/stop`, {}),
  warm: (agentId: string) => req<{ ok: boolean }>('POST', `/agents/${agentId}/warm`, {}),
  agents: () => req<Agent[]>('GET', '/agents'),
  updateAgent: (id: string, patch: Partial<Agent>) => req<Agent>('PATCH', `/agents/${id}`, patch),
  createAgent: (a: Partial<Agent>) => req<Agent>('POST', '/agents', a),
  deleteAgent: (id: string) => req<void>('DELETE', `/agents/${id}`),
  memories: () => req<Memory[]>('GET', '/memory'),
  editMemory: (id: string, content: string) => req<Memory>('PATCH', `/memory/${id}`, { content }),
  deleteMemory: (id: string) => req<void>('DELETE', `/memory/${id}`),
  forgetEverything: () => req<void>('DELETE', '/memory'),
  undoNote: (noteId: string) => req<{ note: MemoryNote }>('POST', `/memory/changes/${noteId}/undo`, {}),
  leaveIncognito: () => req<void>('DELETE', '/incognito'),
  tasks: () => req<{ tasks: Task[]; schedules: Schedule[]; paused: boolean }>('GET', '/tasks'),
  startTask: (agentId: string, prompt: string) => req<Task>('POST', '/tasks', { agentId, prompt }),
  stopTask: (id: string) => req<{ stopped: boolean }>('POST', `/tasks/${id}/stop`, {}),
  cancelSchedule: (id: string) => req<void>('DELETE', `/schedules/${id}`),
  journal: () => req<JournalEntry[]>('GET', '/journal'),
  artifacts: () => req<ArtifactInfo[]>('GET', '/artifacts'),
  artifact: (id: string) => req<Artifact>('GET', `/artifacts/${id}`),
  revertArtifact: (id: string) => req<Artifact>('POST', `/artifacts/${id}/revert`, {}),
  deleteArtifact: (id: string) => req<void>('DELETE', `/artifacts/${id}`),
  artifactData: (id: string, op: string, key?: string, value?: unknown) => req<{ value: unknown }>('POST', `/artifacts/${id}/data`, { op, key, value }),
  settings: () => req<Settings>('GET', '/settings'),
  updateSettings: (patch: Partial<Settings>) => req<Settings>('PATCH', '/settings', patch),
};

export type StreamEvent =
  | { event: 'start'; data: { userMessage: Message } }
  | { event: 'text'; data: { delta: string } }
  | { event: 'tool'; data: { status: 'start' | 'end'; tool: ToolUse } }
  | { event: 'memory'; data: { notes: MemoryNote[] } }
  | { event: 'artifact'; data: { toolId: string; name: 'create' | 'update'; id?: string; title?: string; html: string; done?: boolean } }
  | { event: 'artifact-saved'; data: { artifact: Artifact } }
  | { event: 'error'; data: { code: string; message: string } }
  | { event: 'done'; data: { message: Message | null; timing?: { firstTokenMs?: number; totalMs: number; warm: string } } };

/** POST a message and read the server-sent events from the response body. */
export async function sendMessage(agentId: string, text: string, onEvent: (e: StreamEvent) => void, opts: { fresh?: boolean; openArtifactId?: string } = {}) {
  const r = await fetch(agentId === INCOGNITO ? '/api/incognito/messages' : `/api/agents/${agentId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, ...(opts.fresh ? { fresh: true } : {}), ...(opts.openArtifactId ? { openArtifactId: opts.openArtifactId } : {}) }),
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
