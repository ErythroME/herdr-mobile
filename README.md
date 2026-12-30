![Herdr Mobile — session list and chat with sample data](docs/mobile-preview.png)

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> &nbsp; / &nbsp;
  <a href="https://github.com/ErythroME/herdr-mobile/releases">Releases</a> &nbsp; / &nbsp;
  <a href="README.zh-CN.md">简体中文</a>
</p>

Your agents run on your computer. Follow their work and reply from your phone’s browser.

- **Sessions** — Check agent status and preview the latest message.
- **Chat** — Send follow-ups and copy replies as Markdown.
- **Terminal** — Tap **Terminal** in a local chat to control its pane. Tap **Chat** to return.

## Quick start

Install **Node.js 20+**, [Herdr TUI](https://herdr.dev/tui/), and your agent CLI on your computer. Start Herdr, then run this in a second terminal:

To keep an existing global install of upstream `herdr-mobile`, [run this fork from source](#run-from-source).

```sh
npm install --global --registry=https://registry.npmjs.org https://github.com/ErythroME/herdr-mobile/releases/download/mobile-0.4.10-10/herdr-mobile.tgz
herdr-mobile --tunnel
```

1. Sign in to Microsoft Dev Tunnels on your computer.
2. Scan the QR code with your phone and sign in with the same account.
3. Open a session. Keep your computer awake and the bridge running.

> [!NOTE]
> Keep the tunnel URL private. It gives authorized users access to your terminals.

<details>
<summary><strong>Home screen, local access, and updates</strong></summary>

- **iPhone:** In Safari, tap **Share → Add to Home Screen**.
- **Android:** Use Chrome’s install option.
- **Local only:** Run `herdr-mobile` and open `http://127.0.0.1:7681`.
- **Daily checklist:** `/apps/daily/` uses the bridge’s access checks and forwards to `127.0.0.1:8793`. To use a different local port, set `HERDR_WEB_DAILY_PORT` before starting the bridge.
- **Named session:** Add `--session NAME`. See `herdr-mobile --help` for all options.
- **Update:** Stop the bridge, install the new release, then restart it. The host saves your private tunnel address.

</details>

## Run from source

```sh
git clone https://github.com/ErythroME/herdr-mobile.git
cd herdr-mobile
npm ci --registry=https://registry.npmjs.org
npm run build
npm run start:tunnel
```

For default CLI arguments, set `VITE_CODEX_ARGS` or `VITE_CLAUDE_ARGS` in `web/.env.local` before building. Separate arguments with spaces. These values ship in the browser bundle, so keep secrets out.

After building, run `npm test` and `npm run test:e2e`. Browser tests require Playwright and Chromium or Edge.

---

Based on [ASLONGAS/herdr-mobile v0.4.10](https://github.com/ASLONGAS/herdr-mobile/tree/v0.4.10) · [MIT license](LICENSE)
