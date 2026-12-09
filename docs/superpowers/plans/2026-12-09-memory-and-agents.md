# Memory and Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Shared long-term memory across agents (saved mid-chat and picked up automatically), a Memory page, creating and editing agents, and incognito chats.

**Architecture:** Memories live in SQLite next to the chats. Each agent's Claude process starts with the memory list in its instructions and gets three in-process memory tools; later changes ride along with the next message as a short note. A background scheduler asks a small model for new facts ~90 s after an agent goes quiet. A small always-on event stream tells the page when memory notes arrive.

**Tech Stack:** Node 24 (TypeScript type stripping), node:sqlite, Claude Agent SDK 0.3.337 (`query`, `prewarm`, `createSdkMcpServer`, `tool`), zod 4.6.7, React 19 + Vite 7, vitest 3.

**Spec:** `docs/superpowers/specs/2026-12-09-memory-and-agents-design.md`

## Global Constraints

- Claude subscription only, no API key (`cleanEnv()` strips keys).
- First word under 1.5 s; idle core under 150 MB. Extraction never runs while that agent is answering.
- Memory categories, exactly: `preference`, `person`, `project`, `deadline`, `fact`.
- Quiet period before extraction: 90 s. Extraction model: `claude-haiku-5-5`.
- Memory block cap: about 4,000 words (24,000 characters); oldest entries dropped first.
- General (`id = 'general'`) can't be deleted and always has every ability.
- Incognito: no memory block, no memory tools, nothing in SQLite, `persistSession: false`, no extraction.
- No personal data in tests or commits. No Co-Authored-By trailers.

## Review Focus

1. Undo of a note whose memory was edited or deleted since: undo restores the state before that change and never throws.
2. Deleting an agent while it is answering: refused with 409, nothing removed.
3. Extraction returning junk (not JSON, unknown category, unknown id, huge text): ignored safely, nothing saved.
4. Incognito text must never reach the database or the extraction scheduler.
5. Memory changed on the Memory page while an agent's Claude is loaded: the next message to that agent carries the change.

---

### Task 1: Database v2 — agents, memories, changes

**Files:** Modify `core/src/db.ts`; Test `core/test/db.test.ts`

**Interfaces (produces):**
- `Agent` gains `personality: string`.
- `type MemoryCategory = 'preference'|'person'|'project'|'deadline'|'fact'`; `MEMORY_CATEGORIES`.
- `interface Memory { id; category: MemoryCategory; content; agentId: string|null; createdAt; updatedAt }`
- `interface MemoryNote { id; memoryId; kind: 'added'|'updated'|'forgotten'; content; undone: boolean }`; `Message.memory: MemoryNote[]`.
- `Store.createAgent(a: {name, icon, instructions, personality, allowedTools, model, effort}): Agent`, `deleteAgent(id): boolean` (false for General), `updateAgent` accepts `personality`.
- `Store.listMemories(): Memory[]` (newest first), `getMemory(id)`, `saveMemory({category, content, agentId, messageId?}): {memory, note}`, `updateMemory(id, content, {agentId?, messageId?, record?}): {memory, note}|undefined`, `forgetMemory(id, {agentId?, messageId?, record?}): note|undefined`, `deleteMemory(id)` (memory and its notes), `forgetEverything()`, `undoChange(changeId): boolean`, `attachChanges(changeIds: string[], messageId: string)`, `memoryCheckpoint(conversationId): number`, `setMemoryCheckpoint(conversationId, rowid)`, `messagesSince(conversationId, rowid, limit): {messages, lastRowid}`.
- `pageMessages` fills `memory` on each message from `memory_changes` (not undone and undone both, with `undone` flag).

- [ ] Write failing tests: `creates and deletes agents but never General`; `saves, updates and forgets memories with notes`; `undo restores the previous state` (added→gone, updated→old text, forgotten→back, undo of an added memory already deleted returns true without throwing); `notes attach to the reply and show in pageMessages`; `deleteMemory removes its notes`; `forgetEverything clears memories and notes`; `migrates a v1 database to v2 keeping chats`; `messagesSince returns only newer messages`.
- [ ] Run `npm test -w core -- db` → fail.
- [ ] Implement migration v2 (`ALTER TABLE agents ADD personality`, `ALTER TABLE conversations ADD memory_checked_rowid INTEGER NOT NULL DEFAULT 0`, tables `memories(id, category, content, agent_id, created_at, updated_at)` and `memory_changes(id, memory_id, kind, category, content, previous, agent_id, message_id, undone, created_at)` with index on `message_id`; `PRAGMA user_version = 2`). Deleting an agent deletes its thread and messages; memories keep `agent_id` (shown as a deleted agent).
- [ ] Run → pass. Commit.

### Task 2: Memory helpers and extraction

**Files:** Create `core/src/memory.ts`, `core/src/extract.ts`; Test `core/test/memory.test.ts`

**Interfaces (produces):**
- `renderMemoryBlock(entries: Memory[]): string` — '' when empty; else a heading line and one `- [category] content (id: <id>)` line per entry, newest first, cut at 24,000 chars.
- `memoryDelta(seen: Map<string,string>, entries: Memory[]): string` — '' when equal; else `(Memory update: …)` listing new/changed lines and forgotten ids.
- `snapshot(entries): Map<string,string>`.
- `buildExtractionPrompt(transcript: {role, content}[], entries: Memory[]): string`.
- `parseExtraction(text: string, known: Set<string>): {add: {category, content}[]; update: {id, content}[]}` — reads the first JSON object in the text; drops unknown categories, unknown ids, empty or >300-char content; at most 10 ops.
- `type Extractor = (prompt: string) => Promise<string>`; `sdkExtractor: Extractor` in `extract.ts` (one-shot `query` with `claude-haiku-5-5`, `tools: []`, `maxTurns: 1`, `persistSession: false`, `settingSources: []`, clean env).
- `class MemoryScheduler { constructor(opts: {store, extract: Extractor, delayMs = 90_000, isBusy: (agentId) => boolean, onChanges: (agentId, messageId, notes) => void}); touch(agentId); runNow(agentId): Promise<void>; stop() }`.

- [ ] Write failing tests: `renders an empty block as nothing`; `renders entries newest first with ids`; `caps the block size`; `delta lists added, changed and forgotten entries`; `parseExtraction ignores junk, unknown categories and ids`; `scheduler extracts only new messages, saves notes on the latest reply and moves the checkpoint`; `scheduler skips when nothing new and waits while busy`; `touch debounces`.
- [ ] Run → fail. Implement. Run → pass. Commit.

### Task 3: Bridge — memory in prompts, memory tools, incognito

**Files:** Modify `core/src/agent.ts`; Test `core/test/bridge.test.ts`

**Interfaces:**
- `interface MemoryTools { save(category, content): string; update(id, content): string; forget(id): string }` (return the tool's text reply).
- `TurnRequest.memory?: { entries: Memory[]; tools: MemoryTools }` (absent = incognito-style: no block, no tools); `TurnRequest.ephemeral?: boolean` (sets `persistSession: false`).
- `AgentBridge.hasLive(conversationId): boolean`.
- System prompt = `BASE_SYSTEM_PROMPT` + agent prompt (`agentPrompt(agent)` from config: name, job, personality) + `MEMORY_GUIDE` + `renderMemoryBlock`. Spare claims get the same text in `appendSystemPrompt`; the spare is prewarmed with the memory MCP server bound to a mutable per-process context.
- Memory tools are an in-process server `memory` with tools `save_memory`, `update_memory`, `forget_memory`; allowed as `mcp__memory__save_memory` etc. Each turn points the process's context at `req.memory.tools`.
- Before each turn after the first, the prompt is prefixed with `memoryDelta(live.seen, req.memory.entries)` when non-empty; `live.seen` then updates.

- [ ] Write failing tests: `puts memories in the system prompt and offers memory tools`; `memory tool calls reach the turn's handlers`; `prefixes the next message with memory changes`; `incognito turns get no memory and are not persisted`; `hasLive reports a loaded process`.
- [ ] Run → fail. Implement. Run → pass. Commit.

### Task 4: Server — agents, memory, notes, events, incognito

**Files:** Modify `core/src/server.ts`, `core/src/index.ts`, `core/src/config.ts`; Test `core/test/api.test.ts`

**Interfaces (HTTP):**
- `POST /api/agents` (name required ≤100, icon ≤8, instructions ≤20,000, personality ≤5,000, allowedTools ⊆ `PHASE1_TOOLS`, model, effort) → 201 agent. `PATCH /api/agents/:id` also takes personality, allowedTools (General keeps all). `DELETE /api/agents/:id` → 204; 400 for General; 409 while answering.
- `GET /api/memory` → `Memory[]`; `PATCH /api/memory/:id {content}`; `DELETE /api/memory/:id`; `DELETE /api/memory` (forget everything); `POST /api/memory/changes/:id/undo`.
- `GET /api/events` → SSE `memory` events `{agentId, messageId, notes}` (also sent for undo as `{noteId, undone: true}`).
- Message stream adds `memory` events during a turn; the `done` message includes `memory` notes.
- `POST /api/incognito/messages {text}` streams like agent messages (General's model/effort/abilities, no memory, ephemeral, recap from the in-memory transcript when Claude was unloaded); `DELETE /api/incognito` drops it.
- `createApp` deps gain `extract?: Extractor` and `extractDelayMs?`; the scheduler is touched after each agent turn.

- [ ] Write failing tests for each route above, plus Review Focus 2, 4 (incognito leaves no rows and never touches the scheduler) and 5 (`memory` entries passed to the bridge reflect a Memory-page edit), and `a fact saved via one agent reaches another agent's turn`.
- [ ] Run → fail. Implement. Run → pass. Commit.

### Task 5: Web — agents, Memory page, notes with Undo, incognito

**Files:** Modify `web/src/api.ts`, `web/src/App.tsx`, `web/src/Settings.tsx`, `web/src/styles.css`; Create `web/src/AgentEditor.tsx`, `web/src/MemoryPage.tsx`

- Sidebar: agents, then a “New agent” button; footer rows Memory, Incognito, Settings.
- Agent editor (new or edit, opened from the chat header): name, emoji, job, personality, abilities (Web search, Read web pages; General: all, locked), model, effort, Delete history, Delete agent (not General).
- Memory notes under replies: “Saved to memory: …” / “Updated memory: …” / “Forgot: …” with Undo, then “Undone”.
- Memory page: grouped by category (Preferences, People, Projects, Deadlines, Other facts), newest first, agent icon and date, edit in place, delete, Forget everything (confirm).
- Incognito chat: plain banner “Incognito. This chat isn’t saved and doesn’t use memory.”, cleared on leave.
- Settings keeps sign-in and app settings; agent settings move to the editor.

- [ ] `npx tsc --noEmit` and `npm run build -w web` pass; verify in the browser against a test server (`PA_DATA_DIR` in the scratchpad, `PA_PORT=4318`). Commit.

### Task 6: End-to-end check, review, push

- [ ] Real smoke test: tell agent A a made-up fact, create agent B, ask B something that needs it; B uses it unprompted.
- [ ] `npm test`, `npm run typecheck`, `npm run test:smoke`, build. Code review of the whole change; fix findings with tests. Update README. Commit, push to main.
