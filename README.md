# Herdr Mobile — compact edition

[简体中文](README.zh-CN.md) | [Releases](https://github.com/ErythroME/herdr-mobile/releases)

Use your existing Herdr TUI sessions from a phone. This fork of [ASLONGAS/herdr-mobile](https://github.com/ASLONGAS/herdr-mobile) starts from upstream v0.4.10 and focuses on reading and replying on small screens.

## Install on your computer

Requires Node.js 20+, [Herdr TUI](https://herdr.dev/tui/), and the agent CLI you want to use. Start Herdr on the machine where your agents run. In another terminal:

```sh
npm install --global --registry=https://registry.npmjs.org https://github.com/ErythroME/herdr-mobile/releases/download/mobile-0.4.10-1/herdr-mobile.tgz
herdr-mobile --tunnel
```

This installs the fork from a GitHub release. The unqualified npm package is upstream. Both use the same command name; use the source setup below if you want to keep an existing global installation.

1. Sign in to Microsoft Dev Tunnels when prompted. Keep the host awake and the bridge running.
2. Scan the QR code. On your phone, sign in with the same account. On iPhone, open in Safari and use **Share → Add to Home Screen**. On Android, use Chrome’s install option.
3. For an update, stop the bridge, install the package from the next release, then restart it. The private tunnel address is saved on the host.

Each person runs a separate bridge. Share this repository, not your tunnel: the bridge can control real terminals. Use `herdr-mobile` without `--tunnel` for local access at `http://127.0.0.1:7681`. Use `--session NAME` for a named Herdr session.

## What changed

- A light, single-column phone layout with a compact agent list. Idle sessions remain visible; shells left behind after an agent exits do not. Title colors reflect status and recency.
- Tap a session to chat. Tool steps collapse while running. Copy a single answer as Markdown. In a local session, tap **Terminal** in the header to control that pane. Tap **Chat** to return.
- On a phone, tap a local Codex long-answer reader link to open its Markdown in the app. Swipe back to return. The reader must still be running on the host. Other localhost websites are not forwarded.
- Drafts and uploaded attachment references persist in browser storage. The composer waits for the bridge to confirm delivery. If the active session disappears, the phone returns to the list.
- New sessions default to Codex CLI. No permission override is included in the release. Expand **More options** to edit CLI arguments for a launch.
- Desktop retains its sidebar, workspace filters, terminal view and tunnel controls.

## Run from source

```sh
git clone https://github.com/ErythroME/herdr-mobile.git
cd herdr-mobile
npm ci --registry=https://registry.npmjs.org
npm run build
npm run start:tunnel
```

For personal build defaults, set `VITE_CODEX_ARGS` or `VITE_CLAUDE_ARGS` in the ignored file `web/.env.local` before building. Values are whitespace-separated CLI arguments embedded in the browser bundle. Never put secrets there.

Run `npm test` and `npm run test:e2e` after building. The browser suite needs Playwright and Chromium or Edge. Run `herdr-mobile --help` for CLI options.

## Credits

Original bridge and client by [ASLONGAS](https://github.com/ASLONGAS). See the [upstream v0.4.10 guide](https://github.com/ASLONGAS/herdr-mobile/blob/v0.4.10/README.md) for the original project and its screenshots. Distributed under the [MIT license](LICENSE).
