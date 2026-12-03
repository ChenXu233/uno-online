<p align="center">
  <img src="packages/client/public/favicon.svg" width="120" alt="UNO Online Logo" />
</p>

<h1 align="center">UNO Online</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License" /></a>
  <a href="https://cnb.cool/ChenXu233/uno-online"><img src="https://img.shields.io/badge/source-cnb.cool-1f6feb.svg" alt="Source" /></a>
</p>

<p align="center"><a href="README.md">中文文档</a></p>

Web-based multiplayer UNO with real-time play, voice chat, spectator mode, configurable house rules, and MCP support for AI clients.

> This repository is a fork of [UNO Online](https://github.com/letsuno/uno-online). The code is hosted at
> [cnb.cool/ChenXu233/uno-online](https://cnb.cool/ChenXu233/uno-online) and distributed under AGPL-3.0.
> See [NOTICE](NOTICE) for upstream authorship and the list of modifications.

## Highlights

- 2-10 players per room, invite by 6-character room code
- Complete UNO gameplay: action cards, challenges, scoring, and multi-round games
- 34 configurable house rules with Classic, Party, and Crazy presets
- Socket.IO authoritative server with responsive client-side feedback
- Mumble-based voice chat with per-player mute and speaking indicators
- Passkey (WebAuthn) passwordless login with fingerprint, face, or security key
- Server selector, admin panel, spectator mode, color-blind mode, sound, and animations
- MCP server so AI clients can join and play via tools

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS v4, Zustand
- **Backend**: Fastify, Socket.IO, TypeScript
- **Shared logic**: pure TypeScript rules engine in `packages/shared`
- **Storage**: SQLite via Kysely; persistent Redis in production, with an in-memory KV option for development
- **Voice**: Mumble + mumble-web-gateway
- **Deployment**: Docker + Caddy
- **Monorepo**: pnpm workspaces

## Project Layout

```text
packages/
  shared/  # rules engine, types, constants
  server/  # Fastify + Socket.IO + SQLite
  client/  # player web app
  admin/   # admin web app
  mcp/     # MCP server for AI clients
```

## Quick Start

Requirements:

- Node.js 22+
- pnpm 10+

```bash
git clone https://cnb.cool/ChenXu233/uno-online.git
cd uno-online
corepack enable && corepack prepare pnpm@10.11.0 --activate
pnpm install
cp .env.example .env
```

Run the apps in separate terminals:

```bash
DEV_MODE=true JWT_SECRET=dev-secret pnpm --filter server dev
pnpm --filter client dev
pnpm --filter admin dev
```

- Client: `http://localhost:5173`
- Admin: `http://localhost:5174`
- Server: `http://localhost:3001`

With `DEV_MODE=true`, third-party login is bypassed and any username can log in. Production enables GitHub or QQ sign-in per channel.

## Common Commands

```bash
pnpm test
pnpm --filter shared test
pnpm --filter shared build
pnpm --filter server exec tsc --noEmit
pnpm --filter client exec tsc --noEmit
```

## More Documentation

- [House rules extension guide](docs/house-rules-extension-guide.md)
- [Protocol reference](docs/protocol.md)
- [Deployment guide](docs/deployment.md)
- [MCP guide](docs/mcp.md)

Configuration lives in `.env.example`. HTTP APIs are mounted under `/api`; see the protocol reference for routes and Socket.IO events.

## License & Attribution

Released under [AGPL-3.0](LICENSE). The original project is
[letsuno/uno-online](https://github.com/letsuno/uno-online) by A60 and its contributors. This repository is a fork;
see [NOTICE](NOTICE) for the modifications and where to get the source.

If you run this project as a network service, keep the source code offer consistent with the deployment: the
"CNB" button in the lobby links to this repository, satisfying AGPL-3.0 section 13.
