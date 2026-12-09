import type { AgentBridge, TaskRequest, TaskRunResult, TaskStepEvent, TurnEvent, TurnRequest, TurnResult } from '../src/agent.ts';

export class FakeBridge implements AgentBridge {
  calls: TurnRequest[] = [];
  warmed: string[] = [];
  next: (req: TurnRequest, emit: (e: TurnEvent) => void) => Promise<TurnResult> = async (req, emit) => {
    emit({ type: 'tool', status: 'start', tool: { id: 't1', name: 'WebSearch', detail: 'weather' } });
    emit({ type: 'tool', status: 'end', tool: { id: 't1', name: 'WebSearch' } });
    emit({ type: 'text', delta: 'Hello ' });
    emit({ type: 'text', delta: 'there' });
    return { sessionId: req.sessionId ?? 'sess-new', text: 'Hello there', tools: [{ id: 't1', name: 'WebSearch', detail: 'weather' }] };
  };
  runTurn(req: TurnRequest, onEvent: (e: TurnEvent) => void) {
    this.calls.push(req);
    return this.next(req, onEvent);
  }
  tasks: TaskRequest[] = [];
  nextTask: (req: TaskRequest, step: (s: TaskStepEvent) => void) => Promise<TaskRunResult> = async (_req, step) => {
    step({ kind: 'tool', text: 'WebSearch: flights' });
    return { text: 'Task done.' };
  };
  runTask(req: TaskRequest, onStep: (s: TaskStepEvent) => void) {
    this.tasks.push(req);
    return this.nextTask(req, onStep);
  }
  warm(req: Omit<TurnRequest, 'prompt'>) {
    this.warmed.push(req.conversationId);
  }
  spares = 0;
  warmSpare() {
    this.spares++;
  }
  async interrupt() {
    return true;
  }
  forgotten: string[] = [];
  forget(id: string) {
    this.forgotten.push(id);
  }
  live = new Set<string>();
  hasLive(id: string) {
    return this.live.has(id);
  }
  async status() {
    return { signedIn: true, method: 'claude.ai' };
  }
  stats() {
    return { liveSessions: 0, spare: 'none' as const };
  }
  async shutdown() {}
}
