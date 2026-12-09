# Performance (phase 1)

Measured on 2026-12-09 on Manas's Mac (macOS 27.0, Node 24.22, Claude Agent SDK 0.3.337, Claude Code 2.1.287), General agent on Opus 5.5 with low effort.

## Budget from the PRD

| Target | Budget | Measured |
| --- | --- | --- |
| First streamed word, quick chat | < 1.5 s | **0.60 s** new chat (warm spare), **0.47 s** follow-up (live process), **0.78 s** with no warm process (cold start) |
| Core idle memory | well under 150 MB | **~84 MB RSS** (20 MB JS heap) |
| Core idle CPU | near zero | **0.0 %** |

## Claude processes

The core starts Claude Code processes through the Agent SDK. They are separate from the core and are counted separately:

| Process | Memory | Idle CPU | When it exists |
| --- | --- | --- | --- |
| Warm spare (for the next new chat) | ~255 MB | ~0.1 % | While "Keep Claude warm" is on (default) |
| Live conversation | ~220 MB | ~0.4 % | For a few minutes after each reply (default 5, configurable), then closed |

Turning off "Keep Claude warm" in Settings saves the spare's memory; the first word in a new chat then takes about 0.8 s instead of 0.6 s.

Replies that use web search take longer to start (about 7.5 s in testing), because the search runs before the answer.

## How these were measured

- First-word times: the core records `firstTokenMs` for each turn (time from receiving the message to the first streamed text) and sends it to the UI, which logs it in the browser console. The cold and live numbers come from `npm run test:smoke`.
- Memory and CPU: `ps` and `top` on the running core and its child processes after the app was idle.
