# Phase 2 design: long-term memory and multiple agents

Status: draft for Manas's approval · 2026-12-09

## Why

General chat apps forget you between conversations. maiy should feel like assistants that know you: tell one agent something on Monday and a different agent uses it on Friday without being reminded. You should also be able to make focused agents (a Study Coach, a Researcher) that share that one memory but each do one job.

**Done when:** a fact told to one agent is used, unprompted, by another agent in a later session (tested end to end with the real subscription).

## Goals

- Shared long-term memory across all agents: preferences, people, projects, deadlines and other lasting facts, as short entries.
- Facts are picked up automatically, and an agent also saves, updates or forgets a memory when you say "remember that…" / "forget…".
- Every reply uses what maiy knows about you.
- A Memory page: entries grouped by category, with edit, delete, "Forget everything", and which agent saved each one.
- Create, edit and delete agents: name, emoji icon, job (role instructions), personality, abilities, model and effort. General can do everything and can't be deleted.
- Incognito chat: never reads or writes memory, and leaves nothing behind.

## Non-goals (this phase)

- Searching memory by meaning (P1, once memory is large).
- Merging duplicate or stale memories on a schedule (P1).
- Private per-agent memory, agent templates, agents handing work to each other (P1).
- New abilities beyond web search and web page reading (file, shell, reminders and tasks come in phase 3).

## Anti-goals (a failure even if it works)

- Slower replies. The first word must still arrive in under 1.5 s, and idle memory of the core must stay under 150 MB.
- Silent memory you can't see or fix. Everything saved is visible and undoable.
- Memory that leaks into incognito, or incognito that leaves a trace.
- A big hidden bill on the plan: extraction must be cheap and only run when there is something new.

## Decided with Manas

- **Automatic saves:** save, and show a small note under the reply, "Saved to memory: …", with an Undo button. (Chosen 2026-12-09.)
- **When automatic extraction runs:** in the background, about a minute and a half after you stop chatting with an agent, using a small fast model (Haiku), only over the new messages since the last check.
- **What goes into replies:** all memories while there are few (a few hundred short entries). Search by meaning later.
- **One continuous chat per agent** (already built), with "Delete history" in Settings.

## Approaches considered

**Getting memory into replies**

1. *Memory in the agent's instructions, plus a short "new since last message" note* — when Claude starts for an agent, all memories go into its instructions. If memory changes while that Claude process is running, the next message you send carries a one-line note with just the changes. Replies stay fast (no restart), and the instructions stay stable, which keeps Claude's prompt caching effective. **Picked.**
2. *A memory lookup tool the agent calls when it thinks it needs to* — small prompts, but the agent often won't look, so facts aren't used "unprompted". Fails the done-when test.
3. *Paste all memories in front of every message* — simplest, but it repeats the whole memory in the chat history on every turn, wasting context and plan usage.

**Picking up facts automatically**

1. *Background check after a quiet period with a small model* — cheap, never slows a reply, catches facts the agent didn't explicitly save. **Picked** (Manas accepted).
2. *Only when the agent decides to call its save tool* — no extra cost, but misses most facts.
3. *After every single reply* — catches things fastest, but costs more and saves half-finished thoughts.

## How it works

### Memory

- New table `memories`: id, category (`preference`, `person`, `project`, `deadline`, `fact`), content (one short sentence), agent that saved it, the message it came from, created/updated time. Undo removes a new entry or restores the previous text of an updated one, so each change is recorded in a small `memory_changes` log.
- **Mid-chat:** agents get three memory tools (save, update, forget) through an in-process tool server. When you say "remember…" or "forget…", the agent calls one; the reply shows the "Saved to memory" note right away.
- **Automatic:** ~90 s after an agent's last reply, if there are new messages since the last check, a one-off Haiku call reads those messages plus the current memory list and returns additions or updates as JSON. Changes are saved, attached to the latest reply in that batch, and the note appears under it.
- **Using memory:** described in approach 1 above. The memory block lists each entry with its category, newest first, capped at about 4,000 words; if it ever grows past that, the oldest entries are left out until search by meaning arrives.
- **Live updates:** the web page gets a small always-on event stream from the core, so notes appear even when they arrive after the reply finished.

### Agents

- Settings gets an **Agents** section, and the sidebar gets a **New agent** button. An agent has: name, emoji icon, job (what it's for), personality (how it talks), abilities (web search, web page reading; memory is always on), model and effort.
- General has every ability and can't be deleted. Deleting another agent removes its chat; the memories it saved stay, because memory is shared.
- Each agent keeps its own Claude process and session, as now.

### Incognito

- An **Incognito** entry at the bottom of the agent list opens a temporary chat with General's abilities. It does not get memory, can't save memory, isn't stored in the database or in Claude's session files, and disappears when you leave it or close maiy.

### Memory page

- Grouped by category, newest first. Each entry shows the agent's icon and when it was saved. Click to edit in place; delete per entry; "Forget everything" with a confirmation that says it can't be undone.

## Constraints

- Mac-only, runs on the Claude subscription (no API key), data stays in `~/Library/Application Support/PersonalAgent`.
- Performance budget above. Extraction never runs while a reply is streaming for that agent.
- Public repo: no personal data in commits; tests use made-up facts.

## Left to the builder

- Exact prompt wording for extraction and for the memory block.
- The quiet-period length (start at 90 s) and the memory-size cap.
- Visual details of the Memory page and agent editor, within the current maiy look.
