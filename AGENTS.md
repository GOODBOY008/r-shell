# R-Shell agent guide

R-Shell (`GOODBOY008/r-shell`) is a Tauri 2 desktop client for SSH, SFTP, FTP/FTPS,
RDP, VNC and local terminals. The UI uses React 19, strict TypeScript, Vite and Tailwind. Rust
handles network sessions, native integration and filesystem access.

## Working in this checkout

- Check `git status --short --branch` before editing. Preserve unrelated changes
  and work in the intended checkout. Nested worktrees can appear in search results.
- Use CodeGraph for symbol, caller and impact questions when indexed. Start with
  focused context or `codegraph_explore`. Use text search for literals and config.
- Read versions and scripts from `package.json`, `src-tauri/Cargo.toml` and
  `src-tauri/tauri.conf.json`. CI uses Node 22, the pinned pnpm version and stable
  Rust. See [.github/workflows/test.yml](.github/workflows/test.yml) for native
  prerequisites and platform checks.

## Run and verify

Run pnpm commands from the repository root. Run cargo commands in `src-tauri/`.

| Task | Command |
| --- | --- |
| Install dependencies from the lockfile | `pnpm install --frozen-lockfile` |
| Run the desktop app with hot reload | `pnpm tauri dev` |
| Run the UI alone on port 1420 | `pnpm dev` |
| Run a focused frontend test | `pnpm exec vitest run src/__tests__/app-ssh-reconnect.test.tsx` |
| Run the frontend suite | `pnpm test` |
| Check code and translations | `pnpm lint` and `pnpm i18n:check` |
| Check TypeScript or build the frontend | `pnpm exec tsc --noEmit` or `pnpm build` |
| Run a focused Rust test group or the full suite | `cargo test acl_tests` or `cargo test` |
| Check Rust formatting and lints | `cargo fmt --check` and `cargo clippy --all-targets -- -D warnings` |
| Build the desktop bundle | `pnpm tauri build` |

Tauri starts Vite for development and runs `pnpm build` before bundling. Port 1420
is strict. Browser-only development lacks native IPC, the keychain and the
authenticated session bridge.

- Add regression tests near the behavior being changed. Vitest uses jsdom and
  `src/__tests__/i18n-setup.ts`. Suites live under `src/__tests__/`,
  `src/components/__tests__/` and `src/lib/__tests__/`. See `vitest.config.ts`
  for discovery and the live SSH test exclusion. ESLint skips these test folders.
- For SSH integration, `pnpm test:e2e` uses Docker and Python 3. It restarts the
  named local test containers and isolates SSH host trust in a temporary home.
  `bash scripts/test-ssh-import.sh` exercises disposable OpenSSH jump hosts.
  Keep fixtures separate from personal keys, saved connections and trusted hosts.
- Run checks relevant to the change. Distinguish unit tests, fixture runs, native
  desktop checks and CI results. Report skipped checks and remaining warnings.

## Where to make changes

| Area | Start here |
| --- | --- |
| Bootstrap and windows | `src/main.tsx`, `src/App.tsx`, `src/FileViewerWindow.tsx` |
| Connection forms, storage and mapping | `src/components/connection-dialog.tsx`, `src/lib/connection-storage.ts`, `src/lib/connection-config.ts` |
| Authentication and request construction | `src/lib/ssh-auth-flow.ts`, `src/lib/ssh-connect-request.ts`, `src/lib/ftp-connect-request.ts`, `src/lib/desktop-connect.ts` |
| Terminal state and rendering | `src/lib/terminal-group-*.ts*`, `src/components/terminal/`, `src/components/pty-terminal.tsx` |
| Files, transfers and editing | `src/components/integrated-file-browser.tsx`, `src/components/file-browser-view.tsx`, `src/lib/transfer-queue-service.ts`, `src/components/code-editor.tsx` |
| Monitoring and dashboards | `src/components/session-monitors.tsx`, `src/lib/dashboard-runtime.ts`, `src/lib/dashboard-transport.ts` |
| Native commands and session ownership | `src-tauri/src/lib.rs`, `src-tauri/src/commands.rs`, `src-tauri/src/connection_manager.rs` |
| Protocol implementations | `src-tauri/src/ssh/`, `src-tauri/src/sftp_client.rs`, `src-tauri/src/ftp_client.rs`, `src-tauri/src/rdp/`, `src-tauri/src/vnc_client.rs` |

### Connection and terminal invariants

- A tab's runtime ID can differ from its saved connection ID. The sidebar uses
  `nextDuplicateId`. Use `originalConnectionId` when looking up a duplicate's
  saved settings. Target the exact runtime ID for disconnect, reconnect and PTY I/O.
- Trace the affected entry points in `App.tsx` including the dialog, sidebar,
  quick connect, duplicate, restore and reconnect. The dialog authenticates SSH
  before calling the parent. An existing SSH tab needs `RECONNECT_TAB` to remount
  the terminal without a second login. Full reconnect establishes a new session.
- Restore each group's active tab eagerly and defer other tabs until activation.
  A failed restore stays `pending` with a Connect action. Mounting `PtyTerminal`
  too early sends `StartPty` before the backend session exists.
- Keep the reducer, serializer, tab portals and grid in sync. Preserve the
  versioned `r-shell-terminal-groups` layout and migration of older sessions.
  Guard async callbacks against cancellation, closed tabs and stale generations.
- Use `getWebSocketUrl` in `src/lib/websocket-endpoint.ts`. The native
  `get_websocket_endpoint` command supplies a per-launch token and loopback port
  selected from 9001–9010. Never log the token or full URL. Preserve generation
  checks on PTY close and detach in `src-tauri/src/websocket_server.rs`.
- Keep terminal input fast. Let xterm handle IME composition first
  (`event.isComposing || event.keyCode === 229`). Ancestor handlers must leave
  Space and Enter alone inside xterm and textareas. Avoid per-keystroke logging
  and allocations in `onData`. Follow the focus and modifier rules in
  [keyboard shortcuts](docs/keyboard-shortcuts.md) and `src/lib/shortcut-registry.ts`.

### Credentials, files and native permissions

- Use `src/lib/credential-crypto.ts` for stored secrets. Preserve the distinction
  between an absent password, an explicitly empty SSH password and a blank
  editor field that retains a sealed value. Keep plaintext out of storage, logs
  and ordinary exports. Check nested jump hosts and profiles when changing
  [OpenSSH import](docs/openssh-import.md) or `src/lib/config-export-import.ts`.
- SSH uses OpenSSH's `~/.ssh/known_hosts`. Strict mode records unknown hosts
  and refuses changed keys. Keep the confirmed `accept-new` retry scoped to
  the specific host and port. Fail closed if trust data cannot be read.
- Development builds use `dev-master-key.dat` in app data and skip automatic
  update checks. For isolated packaged tests the respective overrides are
  `RSHELL_DISABLE_KEYCHAIN=1` and `RSHELL_DISABLE_AUTO_UPDATE=1`.
- Keep integrated SSH file browsing, standalone SFTP and FTP paths distinct.
  Test cancellation, retry and late progress events against the
  [transfer queue design](docs/transfer-subsystem-design.md). Preserve local
  file authorization and download confinement.
- For a new Tauri command, implement `#[tauri::command]` in the owning module,
  register it in `tauri::generate_handler!` in `src-tauri/src/lib.rs`, add it to
  the app manifest in `src-tauri/build.rs`, and grant the corresponding
  `allow-*` permission in `src-tauri/capabilities/default.json`. Keep
  `src-tauri/capabilities/file-viewer.json` narrowly scoped. Check the frontend
  `invoke` payload and `src-tauri/src/acl_tests.rs` together.
- Follow existing Rust conventions for snake_case commands, Serde payloads,
  Tokio cancellation, error propagation and `tracing`. Avoid production panics.

## UI and localization

- Use kebab-case filenames, PascalCase React components and `@/` imports from
  `src/`. Reuse `src/components/ui/`, `cn()`, theme variables and Lucide icons.
  Use `notify` from `src/lib/notifications.ts` for notification history and
  Do Not Disturb support.
- Keep tall Radix dialogs inside the webview with inset centering, automatic
  margins and cleared translations. Give growing flex layouts a bounded height
  and scrollable children `min-h-0`. Avoid `h-fit` when children need `flex-1`.
- Use `useTranslation()` and `t()` for visible copy and accessibility labels.
  Use interpolation, `count` with locale-specific CLDR plural forms, and
  `<Trans>` for markup. Keep protocol values, option IDs, keyboard symbols,
  font names and raw backend error details intact.
- Add keys to `src/locales/en.json` and every other locale in `src/locales/`.
  Check English, Simplified Chinese, Polish, Brazilian Portuguese and Arabic at narrow
  widths. Run `pnpm i18n:check` and check `src/lib/i18n.ts` for language selection
  and native menus.

## Contributions and releases

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for focused Conventional Commits,
regression coverage and user-facing documentation. For release work, use the
[release procedure](.github/skills/release-version/SKILL.md) and
[version scripts](scripts/README.md). Preview bumps with `--dry-run` and verify
the chosen tag with `pnpm run version:verify <tag>`. Stable releases publish
`latest.json`. The `current` channel publishes prereleases with `current.json`
and leaves the stable updater and Homebrew unchanged.
