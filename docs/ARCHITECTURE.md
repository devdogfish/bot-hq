# Architecture

A web app (`web/`) and a Node server (`server/`) sit in front of one Hermes Agent per Bot. Hermes owns the Agent's loop, memory, persona and model sign-in. Bot HQ owns chat, routines, tasks, the Library and voice.

```text
browser ── HTTP + SSE ──► server ── Hermes API ──► Hermes gateway (one per Bot, on the Bot's own computer)
   │                        ▲                              │
   └── WebSocket (VNC) ─────┤◄──── MCP: POST /mcp/<bot> ───┘
```

## Pieces

| Piece | Where | What it does |
|---|---|---|
| API and realtime | `server/src/routes*.ts`, `lib/hub.ts` | JSON over HTTP plus one Server-Sent Events stream per user (`GET /api/events`) for rows, live state and roster changes |
| Turns | `server/src/agent/` | A per-Bot serial queue. A turn posts the message to the Bot's Hermes gateway and turns its event stream into rows (messages, tool calls) and live state |
| Bots and computers | `server/src/engine.ts` | Each Bot is registered with its own computer: the Hermes API origin and key, a VNC relay, and a Chrome DevTools port (see [Remote Agents](remote-agents.md)) |
| Screens | `server/src/vnc.ts`, `@quantself/agent-screen` | The screen relay and viewer live in `@quantself/agent-screen`. The server does the VNC authentication, so the computer's password never reaches the browser. Watch mode drops input |
| App tools | `server/src/mcp.ts` | An MCP endpoint per Bot (`/mcp/<botId>`, bearer token derived from `SESSION_SECRET`) for tasks, files, routines, check-ins, Bot-to-Bot messages and approvals |
| Voice | `server/src/calls.ts`, `web/src/calls/`, `server/src/voice/`, `server/src/meeting/` | A call runs in a LiveKit room that Quantself makes (Quantself ADR 0173): Bot HQ asks for a room and token with its own Quantself key and never holds the LiveKit secret. The Agent's call service gets persona, tools and a short-lived voice secret from `/api/meeting`, hands work to the Bot's turn queue and delivers the transcript. `voice/providers.ts` is the seam between voices: xAI, or GPT-Live per Bot in its voice settings. GPT-Live has no short-lived secrets, so the Agent connects to this server with a one-time ticket and `voice/gpt-live.ts` passes the socket on. Booked meetings always use xAI, the only one that can be kept silent until asked. The server also proxies xAI's TTS previews and dictation |
| Scheduling | `server/src/routines.ts` | Cron routines, event routines and check-ins. Each run is a turn |
| Muse | `server/src/agent/muse.ts` | Meta's Muse Agent reached through its chat in Quantself Messages. It has no engine, screen, tasks or memory of its own |
| UI | `web/src` | React and zustand: sidebar, chat, details panel, screen viewer, voice call bar |

## Transcript

A conversation is an append-mostly list of rows with a position (`seq`), a per-Bot revision (`updatedSeq`), a `kind` and a JSON body. A streaming reply is one row rewritten with a higher `updatedSeq`. Row kinds are `message`, `tool-call`, `card`, `event` and `notice`. Hermes keeps the model's own history; Bot HQ keeps only what it shows.

## Approvals

Agents work like trusted coworkers. They ask only before paying, sending or publishing to outsiders, acting as the Owner, or deleting what they did not create. Hermes' prompts for risky commands post an approval card in chat. Unattended turns deny them.

## Data

SQLite (`DB_PATH`, WAL) holds users, sessions, Bots, rows, approvals, routines and tasks. Registration secrets live in that database, which has owner-only permissions; other secrets live in `.env` and in each Agent's Hermes home.
