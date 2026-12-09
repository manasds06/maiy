# Live Artifacts (Phase 3b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Agents build sandboxed interactive artifacts that stream live into a side panel, live in a library with undo, and keep their own private data.

**Architecture:** An in-process `artifacts` MCP server for chat turns; the bridge streams the partial `html` of create/update tool calls as `artifact` turn events; SQLite v4 tables for artifacts, versions and per-artifact data; a `/artifact-frame` route with its own sandbox CSP and a self-reinstalling bootstrap that renders HTML sent by `postMessage` and relays `maiy.get/set` to the parent page.

**Spec:** `docs/superpowers/specs/2026-12-09-live-artifacts-design.md`

## Global Constraints

- iframe `sandbox="allow-scripts allow-modals"`. Frame CSP: `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`, plus a `sandbox allow-scripts allow-modals` CSP directive.
- Artifact HTML at most 500 KB. Data: key ≤ 200 chars, value ≤ 100 KB (JSON), ≤ 1 MB per artifact. Up to 20 old versions.
- Live redraw at most every 150 ms (server-side throttle of events at 120 ms).
- No artifact tools in incognito or background tasks. No co-author trailers.

## Review Focus

1. A message from the frame claiming another artifact's id is ignored (the id comes from the page).
2. Partial JSON with escapes split across chunks (`\\`, `\"`, `é`) decodes correctly and never throws.
3. `edit_artifact` with text that's missing or appears more than once refuses, without changing anything.
4. Deleting an artifact removes its versions and data; the open panel closes.
5. The frame route can't be used to serve anything but the bootstrap (no user HTML reaches it from the URL).

### Task 1: DB v4 + ArtifactStore (`core/src/db-artifacts.ts`, test `core/test/db-artifacts.test.ts`)
`createArtifact`, `getArtifact`, `listArtifacts` (no html), `updateArtifact(id, html, title?)` (keeps a version), `editArtifact(id, old, new)` → `'ok' | 'missing' | 'ambiguous'`, `revertArtifact(id)`, `deleteArtifact`, `getData`/`setData`/`removeData`/`allData` with limits; `messages.artifacts` column for cards.

### Task 2: Bridge (`core/src/agent.ts`, `core/src/partial-json.ts`)
`partialString(json, field)`; `ArtifactTools` interface; `artifacts` MCP server and tool names; `TurnEvent` `{type:'artifact', toolId, name, title?, html}` throttled; guide text in the system prompt.

### Task 3: Server
Per-turn handlers (collect cards and send `artifact-saved` SSE events), `openArtifactId` prefix, routes `GET /api/artifacts`, `GET|DELETE /api/artifacts/:id`, `POST /api/artifacts/:id/revert`, `GET|PUT|DELETE /api/artifacts/:id/data[/key]`, `GET /artifact-frame` with its CSP.

### Task 4: Web
`ArtifactFrame` (renders through postMessage, relays data with the page-chosen id), side panel in chat (live while streaming, Undo, Close, Open full), Artifacts library page, chat cards.

### Task 5: Real test with the subscription (build a tracker, tick, reload, still ticked; edit by asking), review, push.
