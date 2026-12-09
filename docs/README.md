# Docs

- Product requirements (PRD): https://claude.ai/artifact/A4hRHh37qn5AefB492v76r
- [Performance measurements](performance.md)

## Phase 1 decisions

- Mac-only, personal use.
- Claude through the Claude Agent SDK, signed in with the Claude Pro/Max subscription (no API key).
- TypeScript core (Node) + React web UI now; a thin Swift menu bar/notch app later for voice, cursor and drawing.
- One seeded agent, General. The `agents` table already has name, icon, instructions, allowed tools, model and effort, so phase 2 can add more agents without a schema change.
- Phase 1 tools: WebSearch and WebFetch only. No file-write or shell tools yet.
