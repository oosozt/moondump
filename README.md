# Moondump

A small self-hosted personal cloud: [FileBrowser Quantum](https://github.com/gtsteffaniak/filebrowser) with a
synthwave look, invite-only accounts, and **Swipe**, a Tinder-style way to clean up photos and videos.

- **Swipe** (the start page): random photos/videos from your files. Swipe **left** = Trash, **right** = keep.
  Drag a picture **down** onto a round folder to sort it there (**+** makes a new folder). ★ favorites, undo,
  filters (photos/videos/★, random/biggest/oldest/newest, folder), full-screen mode, keyboard shortcuts.
- **Trash** with restore; anything in a Trash folder is deleted for good after 30 days.
- **Invite-only accounts**: the admin makes one-time invite links. Each invited person gets a private folder and
  only sees that; the admin sees everything. Password resets by link, sign out devices, remove accounts.
- **Files**: FileBrowser Quantum, restyled (dark purple / cyan / pink, Orbitron + Share Tech Mono), with a
  FILES | SWIPE switch and File actions moved to the top bar. Works as a home-screen app on iPhone.

No build step and no npm dependencies: Node.js 22+ (uses `node:sqlite`).

## How it fits together

```
browser ──▶ Cloudflare Tunnel / Tailscale Serve ──▶ gateway (127.0.0.1:5180) ──▶ FileBrowser (127.0.0.1:8085)
```

The **gateway** (`gateway/server.mjs`) does sign-in, invites and sessions (`auth.mjs`), serves the Swipe, sign-in
and People pages, and passes signed-in requests to FileBrowser with `X-Moondump-User` / `X-Moondump-Role`
headers (FileBrowser's proxy sign-in). Everyone else only gets the sign-in page and public share links.

Security notes:
- FileBrowser must listen on `127.0.0.1` and only be reached through the gateway: anything that can reach it
  directly can pretend to be any user by sending the header.
- The gateway strips FileBrowser's own sign-in token (cookie, `?auth=`, `Authorization`) in both directions, so
  FileBrowser always decides from the gateway's header. Otherwise a token left in a shared browser would win
  over the header and act as the previous person.
- Swipe reads and moves files on disk itself (`gateway/swipe.mjs`), so it checks every path: a person only reaches
  `Home/<their name>/…`, `..` and symlinks out of the folder are refused.
- A new username that matches an existing folder in Home is refused (it would get that folder).

## Files

| Path | What |
|---|---|
| `gateway/server.mjs` | the gateway: routing, proxy to FileBrowser, script injection, admin set-up |
| `gateway/auth.mjs` | accounts, sessions, invites, password resets (scrypt, SQLite) |
| `gateway/swipe.mjs` | Swipe API: random picks, keep/trash/restore, favorites, folders, media with Range, 30-day sweep |
| `gateway/swipe.html`, `login.html`, `people.html` | the pages |
| `theme/moondump.css` | FileBrowser restyle (loaded by FileBrowser's `customCSS`) |
| `theme/moondump.js` | added to FileBrowser pages by the gateway: FILES/SWIPE switch, File actions button |
| `theme/icon.*` | app icon |
| `deploy/` | example FileBrowser config, systemd unit, Cloudflare Tunnel config |

## Setup

1. Install [FileBrowser Quantum](https://github.com/gtsteffaniak/filebrowser) (tested with v2.1.0) and Node.js 22+.
2. Copy this repo to e.g. `/opt/moondump` and make a folder for the files, e.g. `/srv/moondump/home`.
3. Configure FileBrowser from `deploy/filebrowser.config.example.yaml` (adjust paths and `externalUrl`) and start it.
4. Start the gateway (see `deploy/moondump-gateway.service.example`):
   ```sh
   cd gateway
   PORT=5180 FILEBROWSER_URL=http://127.0.0.1:8085 PUBLIC_URL=https://files.example.com \
   MD_HOME_DIR=/srv/moondump/home node server.mjs
   ```
5. On first start the gateway prints a one-time link to make the admin account (valid 30 days).
6. Put it on the internet or your tailnet, pointing at the gateway: `deploy/cloudflared.example.yml`, or
   `tailscale serve --bg --https=443 http://127.0.0.1:5180`.

Gateway settings (environment): `PORT`, `FILEBROWSER_URL`, `PUBLIC_URL` (used in invite links), `MD_HOME_DIR`,
`MOONDUMP_DB` (default `gateway/data/moondump.db`), `OLD_HOSTS` (old addresses that forward to `PUBLIC_URL`),
`MD_TRASH_DAYS` (default 30), `MD_CLOUD_DIR` (optional admin-only second source named "Cloud").

Notes:
- FileBrowser reads `customCSS` only at startup: restart it after editing `theme/moondump.css`.
- `theme/moondump.js` is served as `/_md/moondump.js?v=<file time>` so CDNs and phones pick up new versions at once.
- HEIC photos only display in Safari. `.mov` videos are sent as `video/mp4` so Chrome/Edge play them.

## License

MIT, see [LICENSE](LICENSE). FileBrowser Quantum is a separate project with its own license.
