# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.7.3] - 2026-12-30

### 🔖 R-Shell 3.7.3 — In-app updates for Homebrew and SSH login fixes

**Installed with Homebrew?** If R-Shell still says Homebrew manages updates, run `brew upgrade --cask r-shell` once after 3.7.3 reaches the tap. From 3.7.3 onward, use **Check for Updates** in R-Shell to review and install a new version. You can finish active sessions and transfers before restarting.

Homebrew continues to track Stable. Pinning the cask only affects Homebrew. To stay on a fixed version, also turn off automatic checks in R-Shell and skip manual installs. Run one installer at a time.

**Cloud sync users** who disable the SSH agent or default identity files with `IdentityAgent none` or `IdentityFile none` should update every device before approving [sync format v8](https://github.com/GOODBOY008/r-shell/blob/v3.7.3/docs/cloud-sync.md). File paths and agent sockets stay local.

### New Features 🎉

- feat(updater): let Homebrew users install signed updates in R-Shell and stop a pending installation if another installer has replaced the app by @GOODBOY008 and @sunxiaobin89 in #454

### Bug Fixes 🐛

- fix(ssh): preserve disabled credential sources when routes change, honor gateway IP restrictions and try available keys before retrying RSA signatures on each hop by @GOODBOY008 in #442

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) for reporting [#158](https://github.com/GOODBOY008/r-shell/issues/158) and contributing to the Homebrew update flow, and to [@GOODBOY008](https://github.com/GOODBOY008) for the updater and SSH fixes.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.7.2...v3.7.3

## [3.7.2] - 2026-12-27

### 🔖 R-Shell 3.7.2 — Background Terminal Output on macOS

You can now switch to another app while a build or update runs in a local terminal on macOS. Previously, commands that printed a lot of output could stall until you brought R-Shell back to the foreground.

### Bug Fixes 🐛

- fix(terminal): keep processing terminal output when macOS pauses animation frames, then resume normal batching when frames return by @JayChauhan2 and @GOODBOY008 in #450

### Contributors

Thanks to [@piersandro](https://github.com/piersandro) for reporting [#449](https://github.com/GOODBOY008/r-shell/issues/449) and to [@JayChauhan2](https://github.com/JayChauhan2) and [@GOODBOY008](https://github.com/GOODBOY008) for the fix and regression tests.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.7.1...v3.7.2

## [3.7.1] - 2026-12-25

### 🔖 R-Shell 3.7.1 — Sidebar Icons and SSH Jump Hosts

Switch tabs or split panes to see the active connection highlighted in the sidebar. To give a dashboard or [saved workspace](https://github.com/GOODBOY008/r-shell/blob/v3.7.1/docs/named-workspaces.md#edit-a-workspace) its own icon, choose **… → Change icon**. You can also pick an icon beside the name when creating one.

The [OpenSSH importer](https://github.com/GOODBOY008/r-shell/blob/v3.7.1/docs/openssh-import.md#gateway-address-selection) now recognizes `ProxyCommand ssh gateway -W %h:%p` as a jump host. If you use `-4` or `-6`, check the first jump host’s **IP version** in the import preview.

**Cloud sync users** should update every device before approving [format v7](https://github.com/GOODBOY008/r-shell/blob/v3.7.1/docs/cloud-sync.md#included-configuration). Choosing **IPv4 only** or **IPv6 only** for the first jump host requires v7 for sync, backups and connection or profile exports. **Automatic** keeps the existing format requirements.

### New Features 🎉

- feat(connections): reveal and highlight the active session’s saved connection while preserving search and folder preferences by @GOODBOY008 in #444
- feat(sidebar): distinguish ten connection types and let each dashboard use a custom icon by @GOODBOY008 in #446
- feat(sidebar): choose from the same 18 icons for saved workspaces and keep the choice across renames and layout updates by @GOODBOY008 in #447
- feat(ssh): import supported OpenSSH forwarding commands as jump hosts and preserve gateway IP version restrictions by @sunxiaobin89 and @GOODBOY008 in #441

### Bug Fixes 🐛

- fix(sidebar): align the three sidebar tabs and restore the height of **Save current workspace** in narrow panels by @GOODBOY008 in #445
- fix(ssh): prefer RSA SHA-2 signatures supported by the server and try available identities before retrying with legacy signatures by @sunxiaobin89 and @GOODBOY008 in #439
- fix(ssh): show which keys the server rejected even when the SSH agent is disabled, and report when no keys are available by @sunxiaobin89 and @GOODBOY008 in #440
- fix(restore): keep skipped tabs pending after a startup timeout so a late login cannot reconnect them unexpectedly by @sunxiaobin89 and @GOODBOY008 in #440

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) and [@GOODBOY008](https://github.com/GOODBOY008) for the SSH, session restore and sidebar improvements.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.7.0...v3.7.1

## [3.7.0] - 2026-12-23

### 🔖 R-Shell 3.7 — SSH Login Controls and Named Workspaces

If signing in to a gateway sends a code or a phone approval request, set **Automatic login → Manual only** on that jump host. Restored tabs wait for **Connect**. Answer prompts in the tab that started the [SSH login](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/ssh-authentication.md). If the server rejects a code and allows a retry, choose **Verify again** when you are ready to request another challenge.

Choose **Workspaces → Save current workspace** to keep a set of tabs and splits on this device. Reopen it alongside your existing sessions. To resume a remote shell, enable **Automatically restore tmux** on a saved SSH connection.

**Cloud sync users** should update every device before approving the [format v6 upgrade](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/cloud-sync.md#included-configuration). An explicit login policy on a connection, jump host or template requires v6. Removing a local manual login requirement needs separate approval.

### New Features 🎉

- feat(ssh): control background login separately for each destination and jump host by @GOODBOY008 and @sunxiaobin89 in #437
- feat(ssh): keep MFA, retries and credential repair in the original tab and prevent duplicate challenges for a busy gateway account by @GOODBOY008 and @sunxiaobin89 in #437
- feat(ssh): reuse a live jump connection for up to three minutes when reconnecting to a failed target in the same tab by @GOODBOY008 and @sunxiaobin89 in #437
- feat(ssh): distinguish typed and saved credentials and stop before connecting if a required saved credential cannot be read by @GOODBOY008 and @sunxiaobin89 in #437
- feat(sync): preserve login policies across devices and request approval before relaxing manual login requirements by @GOODBOY008 in #437
- feat(workspaces): save and reopen [named workspaces](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/named-workspaces.md) with tab order, split sizes and selected tabs by @GOODBOY008 in #432
- feat(terminal): review the exact text and selected terminals before [broadcasting input](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/terminal-broadcast.md) by @GOODBOY008 in #432
- feat(quick-commands): fill in [snippet parameters](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/quick-command-parameters.md) such as `{{path}}` and `{{lines=50}}` and preview the result before running, inserting or copying it by @GOODBOY008 in #432
- feat(ssh): reconnect to a [tmux session](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/tmux-restore.md) automatically when enabled for a saved connection by @GOODBOY008 in #432
- feat(ssh): add optional [local SSH logs](https://github.com/GOODBOY008/r-shell/blob/v3.7.0/docs/ssh-session-logs.md) with limits on file size and count by @GOODBOY008 in #432

**SSH logging is off by default.** Log files are unencrypted and can contain commands echoed by the server and sensitive output. Turn recording off before working with secrets.

### Bug Fixes 🐛

- fix(dashboard): pause refresh when a manual route has no matching authenticated session by @GOODBOY008 and @sunxiaobin89 in #437
- fix(ssh): retain login permissions on OpenSSH reimport only when the account and route still match by @GOODBOY008 in #437
- fix(frontend): resolve ESLint warnings in React and storage code without relaxing the rules by @GOODBOY008 in #432
- fix(ssh): correct the TypeScript type for jump hosts when copying login credentials by @GOODBOY008 in #432

### Documentation 📚

- docs(ssh): explain manual login, recovery after a disconnect and policy changes across devices by @GOODBOY008 and @sunxiaobin89 in #437

### Other Changes

- test(ssh): verify gateway reuse, credential checks and cancellation of outdated login permissions with local SSH servers by @GOODBOY008 and @sunxiaobin89 in #437

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) for identifying and testing gateway login issues and co-authoring the SSH changes, and to [@GOODBOY008](https://github.com/GOODBOY008) for the SSH, sync and terminal workspace improvements.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.6.1...v3.7.0

## [3.6.1] - 2026-12-19

### 🔖 R-Shell 3.6.1 — Directory Sync and Terminal Input

Choose **Remote → Local** in **Compare / sync** to download missing files and folders, including empty directories. If you change the direction, comparison criteria or exclusions, run **Compare** again to review the new plan. Remote deletion is available only for **Local → Remote** and starts unchecked.

In **Settings → Terminal → Mouse and Clipboard**, you can enable **Copy on selection** and **Paste on right-click** independently. Both are off by default. Use **Shift+right-click** to open the menu when right-click paste is enabled.

### New Features 🎉

- feat(terminal): open HTTP and HTTPS links, including OSC 8 links, in the system browser with Cmd+click on macOS or Ctrl+click on Windows and Linux by @GOODBOY008 (issue #416)
- feat(terminal): copy a completed mouse selection and paste with a right-click when enabled by @GOODBOY008 (issue #11)
- feat(monitor): show compact bars for the 1-, 5- and 15-minute load averages relative to the host’s logical CPU count by @GOODBOY008 in #431

### Bug Fixes 🐛

- fix(sync): include files found only on the source side, create missing directories on the destination and keep nested transfers within the selected local folder by @GOODBOY008
- fix(terminal): reduce dropped and repeated characters when typing quickly with Apple Pinyin and Caps Lock on macOS by @GOODBOY008 (issue #1)

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for these changes and to the users who reported the terminal issues.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.6.0...v3.6.1

## [3.6.0] - 2026-12-18

### 🔖 R-Shell 3.6 — macOS Screen Sharing, RDP Audio and Clipboard, and New Terminal Protocols

Choose **VNC → macOS Screen Sharing** to sign in with an authorized Mac account. You can leave the Mac's legacy VNC password disabled. Apple Remote Desktop authentication protects your login credentials only. Use a trusted network or an [SSH tunnel](https://github.com/GOODBOY008/r-shell/blob/v3.6.0/docs/macos-screen-sharing.md) to protect the session.

For a trusted RDP connection, enable **Share Clipboard** or **Play remote audio on this device**, then reconnect. Both options are off by default. You can mute each session separately.

Use **Serial** to open a device such as `COM3` or `/dev/ttyUSB0`. Match the baud rate to your device. Use **Telnet** and **Raw** only on trusted networks because they send everything you type in plaintext, including passwords.

**Cloud sync users** should update every device before choosing **Apply and sync**. Web and Serial connections and saved RDP audio preferences require format v4. Saved macOS Screen Sharing connections require v5. Keep secrets out of Web addresses because backups and sync include the full URL even when password transfer is off.

### New Features 🎉

- feat(vnc): sign in to macOS Screen Sharing with a Mac account and prompt for the password on each connection by @GOODBOY008 in #430
- feat(rdp): play remote audio and share text and images in both directions, plus files and folders on macOS and Windows by @GOODBOY008 in #426
- feat(terminal): open Telnet, raw TCP and serial sessions and keep the terminal output visible after disconnecting by @GOODBOY008 in #427
- feat(connections): validate saved Web addresses and include them in backups and cloud sync by @GOODBOY008 in #424
- feat(connections): open saved sites in the default browser and review imported or synced addresses before opening them by @GOODBOY008 in #425

### Bug Fixes 🐛

- fix(sync): ask for approval before upgrading the sync format for Serial settings or RDP audio preferences, even when no items changed by @GOODBOY008 in #429

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for all six contributions in this release.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.5.0...v3.6.0

## [3.5.0] - 2026-12-15

### 🔖 R-Shell 3.5 — SSH Port Forwarding, Shared Credentials, and MFA

Open **Port Forwarding** in a connected SSH tab to start a temporary tunnel or save a rule for later. Use **Copy from…** to reuse rules on another connection. Copied rules start manually so you can check the listener and destination before enabling **Start on connect**.

You can now link several connections to one account under **Settings → Security → Shared credentials**. After changing the password on the server, update it once in R-Shell. Linked connections use it at the next login.

**Cloud sync users** should update R-Shell on all devices before approving a sync format upgrade for shared credentials or password prompts. Syncing credentials remains optional.

### New Features 🎉

- feat(forwarding): manage SOCKS listeners in the SSH tab that owns them and stop them when the session closes by @GOODBOY008 in #412
- feat(forwarding): create local TCP forwards and choose which saved rules start on connect by @GOODBOY008 in #413
- feat(forwarding): listen on a remote TCP port and confirm that the SSH server releases it when stopped by @GOODBOY008 in #414
- feat(forwarding): show traffic in both directions, uptime, and the five most recent errors for each run by @GOODBOY008 in #421
- feat(forwarding): copy selected rules between saved SSH connections by @GOODBOY008 in #422
- feat(credentials): link connections to shared credentials, review where each account is used, and update its saved password in one place by @GOODBOY008 in #417
- feat(ssh): answer keyboard-interactive MFA prompts on servers and jump hosts and use terminal-only sessions for gateways with menus by @sunxiaobin89 and @GOODBOY008 in #418
- feat(i18n): add Arabic (Egypt) and support the language in Settings search and cloud sync by @moamen-ui and @GOODBOY008 in #420

### Bug Fixes 🐛

- fix(rdp): keep Windows Remote Desktop Services connections from failing when network probes arrive during licensing by @GOODBOY008 in #411

### Other Changes

- test(x11): restore the SSH configuration used by the X11 forwarding tests by @GOODBOY008 in #409
- test(monitor): give Docker CPU tests time to start on slow Windows runners and limit how long each shell command can run by @GOODBOY008 in #419

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) for SSH authentication and gateway support, [@moamen-ui](https://github.com/moamen-ui) for Arabic localization, and [@GOODBOY008](https://github.com/GOODBOY008) for port forwarding, shared credentials, the RDP fix, and integration work.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.5...v3.5.0

## [3.4.5] - 2026-12-12

### 🔖 R-Shell 3.4.5 — Custom Font Storage and SFTP Start Folders

Close older R-Shell windows before upgrading. On first launch, R-Shell moves your imported fonts into the app data directory and keeps your saved terminal and editor selections. Font files stay on this device. If the move fails, your existing fonts remain available in read-only mode and R-Shell retries on the next launch.

Standalone SFTP sessions now open in the remote login directory. If the server cannot provide an absolute home path, both file browsers start at `/`.

### New Features 🎉

- feat(fonts): store desktop fonts in app data and load them in detached editors by @sunxiaobin89 and @GOODBOY008 in #406

### Bug Fixes 🐛

- fix(fonts): limit new imports to 5 MB, reuse identical files, and cancel pending removal when the same font is imported again by @sunxiaobin89 and @GOODBOY008 in #404
- fix(sftp): open standalone sessions in the remote login directory and retry unresolved paths on reconnect by @GOODBOY008 in #400
- fix(file-browser): use the filesystem root when remote home lookup fails or returns a relative path by @sunxiaobin89 in #403
- fix(layout): align terminal, file browser, and sidebar spacing and keep the active split visible by @sunxiaobin89 in #407

### Other Changes

- refactor(shortcuts): use consistent platform detection for keyboard shortcuts by @sunxiaobin89 in #405
- chore(ui): remove the unused SFTP panel and basic log viewer by @sunxiaobin89 in #401

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) and [@GOODBOY008](https://github.com/GOODBOY008) for this release.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.4...v3.4.5

## [3.4.4] - 2026-12-04

### 🔖 R-Shell 3.4.4 — Custom Fonts and macOS Monitoring

Import a Nerd Font in Settings → Terminal or Editor to display prompt icons without installing the font on your operating system. The file stays on this device. Saving applies the font to open terminals and editors, and cancelling a removal keeps the font available.

### New Features 🎉

- feat(settings): import TTF, OTF, WOFF, and WOFF2 files for terminal and editor text by @ahsanf in #396
- feat(monitor): show Apple Silicon GPU model, utilization, and memory usage reported by macOS by @sunxiaobin89 in #383

### Bug Fixes 🐛

- fix(settings): preserve same-named font imports, defer removal until Save, reset affected terminal and editor preferences, and translate picker and storage messages by @GOODBOY008 in #399
- fix(file-browser): open the remote login user's home directory on SSH and SFTP connections by @sunxiaobin89 in #380
- fix(terminal): keep the file browser and monitor attached to the last connected tab when a split opens an empty pane by @sunxiaobin89 in #381
- fix(terminal): let the file browser follow directory changes in remote zsh sessions using OSC 7 by @sunxiaobin89 in #382
- fix(logs): discover macOS log files on hosts that use BSD `find` by @sunxiaobin89 in #384
- fix(window): preserve error handling when closing an empty window while integrating the frontend and Rust changes by @GOODBOY008 in #393

### Performance Improvements 🚀

- perf(frontend): split vendor bundles and load CodeMirror when a file editor opens by @sunxiaobin89 in #387
- perf(i18n): load non-English language packs on demand and keep the selected language consistent through startup and recovery by @sunxiaobin89 and @GOODBOY008 in #395

### Other Changes

- chore(frontend): remove unused React imports and enforce ESLint in CI by @sunxiaobin89 in #385
- chore(rust): resolve Clippy warnings across all targets, format the crate, and enforce both checks in CI by @sunxiaobin89 in #386, #390, #391, and #392
- test(frontend): reuse jsdom environments across tests and remove order dependencies from shuffled suites by @sunxiaobin89 in #388, #389, and #397
- chore(repo): ignore local agent tooling directories by @sunxiaobin89 in #394
- chore(website): publish the IndexNow ownership verification file by @GOODBOY008 in #398

### Contributors

Thanks to [@ahsanf](https://github.com/ahsanf) for the custom-font feature, [@sunxiaobin89](https://github.com/sunxiaobin89) for the terminal, monitoring, performance, and test improvements, and [@GOODBOY008](https://github.com/GOODBOY008) for integrating the changes and hardening font persistence.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.3...v3.4.4

## [3.4.3] - 2026-12-02

### 🔖 R-Shell 3.4.3 — Managed SSH Keys

Import an SSH private key once in Settings → Security → SSH keys, then select it for SSH, SFTP, or jump hosts. Keys stay on the current device by default. To include a key in encrypted backups or cloud sync, mark it portable and enable private-key export or sync.

The first sync that publishes a managed key or key reference asks you to upgrade the sync space. Update the other devices sharing that space before syncing them again. Backups containing managed keys or references require v3.4.3 or later.

### New Features 🎉

- feat(ssh): add a managed SSH key vault with encrypted backup and sync by @GOODBOY008 in #367

### Documentation 📚

- docs(website): improve search discovery for the bilingual site and guides by @GOODBOY008 in #368

### Other Changes

- chore(ci): update actions/setup-python from v6 to v7 by @dependabot[bot] in #369
- chore(deps): update Rust dependencies by @dependabot[bot] in #370
- chore(deps): update 15 JavaScript dependencies by @dependabot[bot] in #371
- chore(deps): update react-i18next from 17.1.13 to 18.0.3 by @dependabot[bot] in #372

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [Dependabot](https://github.com/apps/dependabot).

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.2...v3.4.3

## [3.4.2] - 2026-11-28

### 🔖 R-Shell 3.4.2 — Signed Update Failover

R-Shell can now download signed updates from Cloudflare when GitHub is unavailable. The new English and Chinese website includes a handbook, installer downloads, and SHA-256 checksums.

### New Features 🎉

- feat(updater): add signed update failover and publish the bilingual website by @GOODBOY008 in #362

### Bug Fixes 🐛

- fix(rdp): keep xrdp sessions active during desktop resize by @GOODBOY008 in #358
- fix(terminal): close the tab when its top-level shell exits cleanly by @GOODBOY008 in #360
- fix(sessions): require an authenticated bridge endpoint for SSH, RDP, and VNC tabs by @GOODBOY008 in #364

### Documentation 📚

- docs(readme): link the official website, handbook, and download mirrors by @GOODBOY008 in #363

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for these changes and [@twkrol](https://github.com/twkrol) for reporting the bridge connection issue.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.1...v3.4.2

## [3.4.1] - 2026-11-24

### 🔖 R-Shell 3.4.1 — Local Terminal Tabs

Open a local shell alongside an SSH session with Cmd+Shift+T on macOS or Ctrl+Shift+T on Windows and Linux. Cloud sync keeps terminal, editor, and remote desktop input available while applying changes. Clearing an explicit SSH key lets synced devices use their default keys again. The RDP viewer now follows xrdp desktop size changes after login.

### New Features 🎉

- feat(terminal): open local shells alongside remote sessions by @GOODBOY008 in #349

### Bug Fixes 🐛

- fix(cloud-sync): keep session input usable while a sync is applied by @twkrol in #348
- fix(cloud-sync): honor an explicit SSH key removal across synced devices by @twkrol in #346
- fix(rdp): keep the viewer in sync with xrdp desktop resizes by @GOODBOY008 in #350

### Other Changes

- chore(deps): update six Rust dependencies by @dependabot[bot] in #351
- chore(deps): upgrade the FTP client library `suppaftp` to 13.0.0 by @dependabot[bot] in #352
- chore(deps): apply 20 npm minor and patch updates by @dependabot[bot] in #353
- chore(deps): upgrade `i18next` to 27.2.2 by @dependabot[bot] in #354
- chore(deps-dev): upgrade `@testing-library/jest-dom` to 8.0.0 by @dependabot[bot] in #355

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [@twkrol](https://github.com/twkrol) for the terminal, cloud sync, and RDP changes. [Dependabot](https://github.com/apps/dependabot) contributed the dependency updates.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.4.0...v3.4.1

## [3.4.0] - 2026-11-21

### 🔖 R-Shell 3.4.0 — Compressed Folder Transfers

Queue a folder upload or download as one cancellable transfer. SSH and SFTP can send the folder as a compressed archive, and FTP and FTPS use compression when the server supports it. Credential exports can now carry WebDAV or S3 storage settings to a new device. In the terminal, tmux redraws preserve the cursor column.

### New Features 🎉

- feat(files): compress folder uploads and downloads by @GOODBOY008 in #329
- feat(settings): include cloud sync storage settings in credential exports by @twkrol in #339
- feat(cloud-sync): show a mask for secret fields with a saved value by @twkrol in #341

### Bug Fixes 🐛

- fix(terminal): preserve the cursor column during tmux redraws by @GOODBOY008 in #345
- fix(ssh): run file and log commands through the POSIX shell by @twkrol in #335
- fix(deps): update rustls-webpki to 0.103.16 and rustls to 0.23.46 by @twkrol in #337

### Other Changes

- chore(ssh): remove the unused `ssh_tab_complete` command by @twkrol in #343

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [@twkrol](https://github.com/twkrol) for contributing to this release.

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.3.0...v3.4.0

## [3.3.0] - 2026-11-18

### 🔖 R-Shell 3.3.0 — Encrypted Configuration Sync

Sync connections, snippets, preferences, and dashboards across macOS, Windows, and Linux using your own WebDAV server or S3-compatible bucket. R-Shell encrypts the configuration before upload and lets you review conflicting edits. Saved credentials are opt-in. The redesigned FTP, FTPS, and SFTP workspace shows which files will move and where they will land, even in a narrow window.

### New Features 🎉

- feat(sync): add encrypted cross-platform configuration sync with WebDAV and conflict review by @GOODBOY008 in #324
- feat(sync): support S3-compatible buckets for encrypted configuration storage by @GOODBOY008 in #327
- feat(files): redesign the dual-pane transfer workspace with independent navigation and explicit transfer destinations by @GOODBOY008 in #326
- feat(rdp): remember the last scaling mode for each saved connection by @GOODBOY008 in #320
- feat(monitor): improve charts and keep enabled monitors collecting session history across tab switches by @GOODBOY008 in #311
- feat(i18n): add Brazilian Portuguese localization by @GOODBOY008 in #319

### Bug Fixes 🐛

- fix(appimage): bundle the FreeType library used by WebKitGTK on Linux by @GOODBOY008 in #323
- fix(input): finish IME composition before handling Enter and use in-app dialogs to create remote files and folders by @GOODBOY008 in #321
- fix(files): repair copy and paste in the SSH file browser by @GOODBOY008 in #315
- fix(ssh): honor strict host key settings when importing OpenSSH connections by @GOODBOY008 in #310

### Documentation 📚

- docs: showcase the SSH workspace and multi-host dashboards in the README by @GOODBOY008 in #312
- docs: add GitHub forms for bug reports, feature requests, questions, and ideas by @GOODBOY008 in #313

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release!

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.2.0...v3.3.0

## [3.2.0] - 2026-11-11

### 🔖 R-Shell 3.2.0 — Multi-Host Dashboards

Build dashboards that collect metrics from multiple saved SSH connections. Combine templates for Linux hosts, Docker, storage, processes, networking, systemd, and NVIDIA GPUs, then arrange live metrics alongside text and Markdown in resizable cards. Dashboards reuse compatible SSH connections and limit retained output to reduce memory usage.

### New Features 🎉

- feat(dashboard): expand templates and compose mixed-host boards by @GOODBOY008 in #309
- feat(dashboard): add multi-host dashboards with templates and resizable layouts by @GOODBOY008 in #307
- feat(monitor): add customizable dashboards and multicolumn layouts by @GOODBOY008 in #306
- feat(monitor): visualize logical CPU usage with compact bars by @GOODBOY008 in #304

### Bug Fixes 🐛

- fix(connections): distinguish desktop and file transfer icons by @GOODBOY008 in #305
- fix(settings): restore defaults and display saved font families by @GOODBOY008 in #303

### Performance Improvements 🚀

- perf(dashboard): reuse SSH transports and reduce memory overhead by @GOODBOY008 in #308

### Other Changes

- chore(deps-dev): bump jsdom from 30.1.3 to 31.0.0 by @dependabot[bot] in #301
- chore(deps): bump the npm-minor-patch group across 1 directory with 10 updates by @dependabot[bot] in #300
- chore(deps): bump the cargo-minor-patch group across 1 directory with 3 updates by @dependabot[bot] in #299

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [@dependabot[bot]](https://github.com/apps/dependabot) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.1.4...v3.2.0

## [3.1.4] - 2026-11-09

### 🔖 R-Shell 3.1.4 — System Overview & Workspace Polish

This patch refreshes System Overview with compact gauges, CPU and memory history, and readable memory capacity units. Background images now span the whole workspace, blank secret fields restore correctly, and the main window closes cleanly on Windows and Linux.

### New Features 🎉

- feat(monitor): redesign System Overview by @GOODBOY008 in #302
- feat(ui): render the background image across the whole app by @sunxiaobin89 in #296

### Bug Fixes 🐛

- fix(settings): restore blank secret fields as blank, not sealed by @twkrol in #294
- fix(window): allow clean main-window close on Windows and Linux by @GOODBOY008 in #298

### Other Changes

- chore(deps): run Dependabot updates monthly by @GOODBOY008

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@twkrol](https://github.com/twkrol) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.1.3...v3.1.4


## [3.1.3] - 2026-11-08

### 🔖 R-Shell 3.1.3 — Encrypted Backups & Remote Access

This patch release adds optional passphrase-encrypted credentials to configuration exports, OpenSSH configuration import with jump chains, and Bitwarden SSH Agent support. VNC connections now provide a working remote desktop, saved credentials have explicit Change and Remove controls, and hosts can store notes and a sudo password. Remote editing uses reusable workspace tabs, while keyboard shortcuts follow focus and preserve terminal input.

### New Features 🎉

- feat(settings): optional passphrase-encrypted credentials in config exports by @twkrol in #287
- feat(ssh): support Bitwarden SSH agents by @imbyoe in #293
- feat(ssh): import OpenSSH configurations with jump chains by @GOODBOY008 in #290
- feat(connection): show stored secrets as saved, with Change and Remove by @twkrol in #289
- feat(connection): per-host notes and a saved sudo password typed from the terminal menu by @twkrol in #286
- feat(editor): unify remote editing in reusable workspace tabs by @GOODBOY008 in #280

### Bug Fixes 🐛

- fix(vnc): implement remote desktop connections by @htazq in #292
- fix(editor): reveal main window before confirming offline quit by @GOODBOY008 in #281

### Other Changes

- refactor(shortcuts): route commands by focus and preserve terminal input by @GOODBOY008 in #282

### Contributors

Thanks to [@twkrol](https://github.com/twkrol), [@imbyoe](https://github.com/imbyoe), [@htazq](https://github.com/htazq), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.1.2...v3.1.3

## [3.1.2] - 2026-11-03

### 🔖 R-Shell 3.1.2 — RDP Input & Connection Hardening

This patch release keeps keyboard input in focused remote desktop sessions, improves RDP logon diagnostics and display scaling, and updates the IronRDP release family together. SSH host-key checks and default-key fallback are hardened, downloads of server-named files stay inside the selected directory, and process monitoring correctly handles Alpine and macOS hosts.

### New Features 🎉

- feat(rdp): expose logon diagnostics and adapt display scaling by @GOODBOY008 in #278

### Bug Fixes 🐛

- fix(monitor): parse Alpine and macOS process lists correctly by @GOODBOY008
- fix(rdp): give focused remote sessions exclusive keyboard input by @GOODBOY008 in #278
- fix(rdp): use x509-cert 0.3 certificate accessors by @GOODBOY008 in #276
- fix(deps): align IronRDP release family and connector config by @GOODBOY008 in #270
- fix(ssh): make accept-new a one-shot for the confirmed host only by @twkrol in #266
- fix(file-browser): confine downloads of server-named files to the chosen directory by @twkrol in #264
- fix(ssh): refuse a host key of another type than the one recorded by @twkrol in #262
- fix(ssh): try every default key in ~/.ssh when no key file is set by @twkrol in #260

### Other Changes

- chore(deps): bump x509-cert from 0.2.5 to 0.3.0 in /src-tauri by @dependabot[bot] in #276
- chore(deps): bump png from 0.17.16 to 0.18.1 in /src-tauri by @dependabot[bot] in #277
- chore(deps): bump russh from 0.64.1 to 0.65.0 in /src-tauri by @dependabot[bot] in #275
- chore(deps): bump the npm-minor-patch group with 4 updates by @dependabot[bot] in #274
- chore(deps): bump ironrdp-dvc from 0.9.0 to 0.10.0 in /src-tauri by @dependabot[bot] in #270
- chore(deps): bump ironrdp-input from 0.8.0 to 0.9.0 in /src-tauri by @dependabot[bot] in #270
- chore(deps): bump ironrdp-graphics from 0.10.0 to 0.11.0 in /src-tauri by @dependabot[bot] in #270
- chore(deps): bump ironrdp-connector from 0.11.0 to 0.12.0 in /src-tauri by @dependabot[bot] in #270
- chore(deps): bump the cargo-minor-patch group by @dependabot[bot] in #268
- chore(deps): bump the npm-minor-patch group with 10 updates by @dependabot[bot] in #273

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008), [@twkrol](https://github.com/twkrol), and [@dependabot[bot]](https://github.com/apps/dependabot) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.1.1...v3.1.2

## [3.1.1] - 2026-10-29

### 🔖 R-Shell 3.1.1 — macOS RDP Recovery & Session Protection

This patch release signs the complete macOS app bundle and adds localized Local Network guidance with cancellable retries for RDP connections. Quitting now warns about active remote desktop sessions and brings the confirmation window into view. Idle RDP sessions stop sending synthetic Shift input, and bracketed IPv6 hosts remain usable.

### Bug Fixes 🐛

- fix(rdp): recover macOS connections and protect active sessions by @GOODBOY008 in #257

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.1.0...v3.1.1

## [3.1.0] - 2026-10-28

### 🔖 R-Shell 3.1.0 — Remote Desktops & Workspace Refresh

This minor release adds an IronRDP remote desktop client with an in-tab canvas and native window pop-out, trusted SSH X11 forwarding, and a VS Code-style notification center. The workspace theme, dialogs, and branding are refreshed. Connection storage preserves corrupt data, SSH command deadlines adapt to their workloads, and system-monitor fixes improve Linux, BusyBox, and macOS readings.

### New Features 🎉

- feat(ui): refresh workspace theme, dialogs, and branding by @GOODBOY008 in #256
- feat(rdp): iron-rdp remote desktop with in-tab canvas and native window pop-out by @GOODBOY008 in #154
- feat(ui): VS Code-style notification center by @GOODBOY008 in #251
- feat(x11): SSH X11 forwarding (always trusted, -Y) by @GOODBOY008 in #64

### Bug Fixes 🐛

- fix(storage): preserve corrupt connection data instead of overwriting it by @sunxiaobin89 in #255
- fix(monitor): parse ss and netstat active connections separately by @sunxiaobin89 in #253
- fix(ssh): size command deadlines per workload and bound channel closes by @sunxiaobin89 in #249
- fix(ui): VS Code-style toast notifications by @GOODBOY008 in #250
- fix(monitor): detect BusyBox top by scanning all of top -v's output by @GOODBOY008 in #245
- fix(e2e): make the docker e2e suite runnable from a clean checkout by @GOODBOY008 in #243
- fix(monitor): query the macOS Data volume for disk usage by @GOODBOY008 in #242
- fix(monitor): compute Linux CPU from /proc/stat deltas and match the swap row by token by @GOODBOY008 in #241

### Other Changes

- chore(deps): bump the npm-minor-patch group with 11 updates by @dependabot[bot] in #248
- chore(deps): bump the cargo-minor-patch group by @dependabot[bot] in #247

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@dependabot[bot]](https://github.com/apps/dependabot) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.5...v3.1.0

## [3.0.5] - 2026-10-21

### 🔧 R-Shell 3.0.5 — Session Lifecycle & Webview Hardening

This patch release closes the loop on session lifecycle: closing a tab now tears down its backend SSH/SFTP/FTP/desktop session and stops the remote shell, a double-clicked connect can no longer create duplicate tabs that break closing and switching, and exported config bundles finally record the real app version. The webview attack surface shrinks (per-window command allowlist, CSP, no whole-disk fs scope), FTPS certificates are verified by default, remote listings keep setuid/sticky entries, and the directory tree stops jumping when a folder expands.

### Bug Fixes 🐛

- fix(terminal): tear down backend sessions when tabs close by @sunxiaobin89 in #229
- fix(ftp): verify FTPS certificates and escape remote shell arguments by @sunxiaobin89 in #232
- fix(listing): accept setuid/setgid/sticky permission bits by @sunxiaobin89 in #233
- fix(file-browser): keep the directory tree in place when expanding by @sunxiaobin89 in #234
- fix(security): restrict the webview to the commands it needs by @sunxiaobin89 in #236
- fix(config): record the real app version in exported bundles by @sunxiaobin89 in #238
- fix(app): make duplicate connects structurally impossible by @GOODBOY008 in #240
- fix(ci): feed real changelog notes to tauri-action v1 so it can't strip the release body by @GOODBOY008 in #223

### Other Changes

- chore(deps): bump the npm-minor-patch group with 46 updates by @dependabot[bot] in #226
- chore(deps): bump aes-gcm from 0.10.3 to 0.11.1 in /src-tauri by @dependabot[bot] in #225
- chore(deps): bump the cargo-minor-patch group across 1 directory with 7 updates by @dependabot[bot] in #239

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [@sunxiaobin89](https://github.com/sunxiaobin89) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.4...v3.0.5

## [3.0.4] - 2026-10-17

### 🔧 R-Shell 3.0.4 — Connection Reliability & Panel Drag Fix

This patch release hardens the connection pipeline: the SSH authentication phase is now bounded by a timeout so a silent server can never leave the UI stuck on "connecting" forever, and closing a pending tab cancels its in-flight connect instead of resurfacing an error toast and the connection dialog long after the tab was abandoned. Layout separators track the pointer for the whole drag again, F3 reaches the remote application when the search bar is closed, and the new-connection folder no longer swallows the first click. The first Dependabot batch keeps dependencies fresh (russh 0.64.1, russh-sftp 3, tauri-action v1 and more).

### Bug Fixes 🐛

- fix(ssh): bound the authentication phase so a silent server can't hang "connecting" forever by @GOODBOY008 in #221
- fix(app): don't resurface an abandoned connection after its tab is closed by @GOODBOY008 in #222
- fix(layout): report panel sizes on pointer release so separators keep dragging by @sunxiaobin89 in #214
- fix(terminal): pass F3 to the remote application unless the search bar is open by @twkrol in #216
- fix(connection): ignore the click event leaked into the new-connection folder by @twkrol in #219
- fix(ci): rename includeUpdaterJson to uploadUpdaterJson for tauri-action v1 by @GOODBOY008

### Documentation 📚

- docs(readme): replace the app screenshot and add a shortcut-editor screenshot by @twkrol in #217

### Other Changes

- chore(deps): bump tauri-apps/tauri-action from 0 to 1 by @dependabot[bot] in #212
- chore(deps): bump actions/setup-node from 6 to 7 by @dependabot[bot] in #211
- chore(deps): bump russh from 0.63.3 to 0.64.1 in /src-tauri by @dependabot[bot] in #207
- chore(deps): bump the cargo-minor-patch group in /src-tauri with 4 updates by @dependabot[bot] in #206
- chore(deps): bump russh-sftp from 2.4.0 to 3.0.1 in /src-tauri by @dependabot[bot] in #210
- chore(deps): bump tokio-tungstenite from 0.29.0 to 0.30.0 in /src-tauri by @dependabot[bot] in #209
- chore(deps): bump socket2 from 0.5.10 to 0.6.5 in /src-tauri by @dependabot[bot] in #208
- chore(deps): bump the npm-minor-patch group with 40 updates by @dependabot[bot] in #205
- chore: add dependabot for npm, cargo and github-actions by @GOODBOY008
- chore: add CODEOWNERS defaulting to repo owner by @GOODBOY008

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008), [@sunxiaobin89](https://github.com/sunxiaobin89) and [@twkrol](https://github.com/twkrol) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.3...v3.0.4

## [3.0.3] - 2026-10-09

### 🔧 R-Shell 3.0.3 — Settings Refresh & macOS Monitor Fixes

This patch release ships a completely redesigned Settings experience with a self-service keyboard-shortcut editor, fixes macOS system-monitor readings (memory, CPU, and network bandwidth), and stops hidden sidebar panels from doing background work. Dependency maintenance is also included: all 12 outdated major-dependency versions were refreshed or migrated.

### New Features 🎉

- feat(settings): ZCode-style settings + self-service keybinding editor by @GOODBOY008 in #204

### Bug Fixes 🐛

- fix(sidebar): mount sidebar tab panels lazily and stop work while hidden by @sunxiaobin89 in #193
- fix(monitor): correct macOS memory/CPU readings and network bandwidth by @sunxiaobin89 in #192

### Other Changes

- chore(deps): refresh compatible deps and migrate all 12 outdated major versions by @GOODBOY008 in #201
- test: give the file-browser keyboard file a real async-wait budget by @sunxiaobin89 in #197

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) and [@sunxiaobin89](https://github.com/sunxiaobin89) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.2...v3.0.3

## [3.0.2] - 2026-10-02

### 🔧 R-Shell 3.0.2 — AppImage Compatibility Fix

This patch release makes the Linux AppImage run on older distributions again: release builds now happen on Ubuntu 22.04 instead of `ubuntu-latest` (24.04), so the AppImage no longer requires glibc 2.38/2.39 and launches anywhere back to Ubuntu 22.04 / Debian 12 — including the AppImage catalog's ubuntu-22.04 test environment ([AppImage/appimage.github.io#4426](https://github.com/AppImage/appimage.github.io/pull/4426)). The Rust build cache is also keyed by runner image so a 22.04 build can never restore 24.04-compiled objects. No application code changed in this release.

### Other Changes

- ci(release): build Linux artifacts on ubuntu-22.04 for glibc 2.35 compat by @GOODBOY008 in #202
- ci(release): key rust-cache by runner image by @GOODBOY008 in #203

### Contributors

Thanks to [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.1...v3.0.2

## [3.0.1] - 2026-10-01

### 🔧 R-Shell 3.0.1 — Line-Rate SFTP Transfers, SOCKS Proxy & Windows Polish

This patch release makes big files move at line rate: SFTP uploads and downloads now use multi-connection segmented transfer on russh 0.63 (with the compression-disconnect fix), so transfers saturate the link in both directions instead of crawling. SSH tunnels gain SOCKS4/5 dynamic port forwarding, the connection dialog can pick the SSH private key with the OS file dialog, and a batch of Windows fixes lands — Ctrl+V now pastes into the terminal, and the toast spam on window refocus and settings save is gone — alongside dead-settings cleanup, macOS shortcut fixes and a relative `.DirIcon` symlink for AppImage catalogs.

### New Features 🎉

- feat(connection): pick the SSH private key with the OS file dialog by @twkrol in #142
- feat(tunnel): add SOCKS4/5 dynamic port forwarding (SSH tunnel proxy) by @kerneltravel in #33

### Bug Fixes 🐛

- fix(sftp): line-rate transfers both directions — multi-connection segmented transfer, russh 0.63, compression-disconnect fix by @GOODBOY008 in #187
- fix(terminal): Ctrl+V pastes on Windows/Linux instead of typing ^V by @GOODBOY008 in #198
- fix(shortcuts): serialize register/unregister to stop refocus "registration failed" toast spam by @GOODBOY008 in #199
- fix(settings): stop the every-save autostart "os error 2" toast on Windows by @GOODBOY008 in #200
- fix(settings): wire up or remove dead settings controls by @sunxiaobin89 in #170
- fix(settings): macOS ⌃Tab shortcut fallback, ⌘, menu accelerator, accurate export credential note by @sunxiaobin89 in #164
- fix(linux): bump @tauri-apps/cli to 2.12.0 so AppImages get a relative .DirIcon symlink by @GOODBOY008 in #185

### Contributors

Thanks to [@kerneltravel](https://github.com/kerneltravel), [@sunxiaobin89](https://github.com/sunxiaobin89), [@twkrol](https://github.com/twkrol), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v3.0.0...v3.0.1

## [3.0.0] - 2026-09-20

### 🚀 R-Shell 3.0 — Unified Transfer Queue, Periodic Update Checks & the Dual-Baseline Release System

The first major release in two years promotes everything that was hardened on the current channel to the stable line, for every platform. File transfers move to a unified queue — one cancellable engine with per-transfer cancel, connection-death cleanup and streaming SFTP progress. Update checks become periodic with non-intrusive notifications, and the app now ships on two release lines: this stable line (all platforms, macOS 10.13+) and the `current` evolution line (macOS 26+ Apple Silicon) that you can switch to in Settings → Advanced → Update Channel; Homebrew-managed installs keep updating through brew while the in-app updater steps aside. Dev/e2e builds stop touching the OS keychain and the update server, and release engineering gains tag validation, prerelease-aware CI manifests and a channel-aware version tooling.

### New Features 🎉

- feat(transfer): frontend unified transfer queue service with guards by @GOODBOY008 in #168
- feat(transfer): backend cancellable transfers via registry and cancel_transfer by @GOODBOY008 in #168
- feat(update): periodic background re-checks with non-intrusive notifications by @sunxiaobin89 in #156
- feat(update): one-click copy for the Homebrew upgrade command by @sunxiaobin89 in #157
- feat(ui): add version visibility on Windows and versioned up-to-date toast by @sunxiaobin89 in #167
- feat(scripts): channel-aware version bumping over a pure version lib by @GOODBOY008 in #85
- feat(updater): skip the startup auto-check in dev/e2e builds by @GOODBOY008 in #155
- feat(security): bypass OS keychain in dev/e2e builds so unattended runs never prompt by @GOODBOY008 in #155

### Bug Fixes 🐛

- fix(terminal): track transient unread output in stable portals by @htazq in #169
- fix(sftp): streaming pipelined transfers with live progress by @GOODBOY008 in #168
- fix(monitor): stabilize zero-value frames and tighten right-panel spacing by @sunxiaobin89 in #159
- fix(ci): build NSIS-only on Windows for prerelease tags by @GOODBOY008 in #85

### Documentation 📚

- docs: document the two release lines, promotion flow and stable QA checklist by @GOODBOY008
- docs: document stable, prerelease and current release flows by @GOODBOY008 in #85
- docs(transfer): add transfer subsystem design with decision records by @GOODBOY008 in #168

### Other Changes

- ci(release): validate release tags and gate prerelease artifacts by @GOODBOY008 in #85

### Contributors

Thanks to [@htazq](https://github.com/htazq), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.9.3...v3.0.0

## [2.9.3] - 2026-09-14

### 🔧 R-Shell 2.9.3 — Security Hardening & Lazy Session Restore

This patch release hardens security in two places: the local WebSocket PTY bridge now requires authentication, and SSH host keys are verified against your `known_hosts` — an unknown key asks once via a "trust new key" dialog, and a changed key refuses to connect. Startup session restore becomes Chrome-style lazy: only each group's active tab reconnects eagerly while background tabs wait for their first activation. Disconnected terminals can now be reconnected by simply pressing R, and the Homebrew packaging moves to a dual-baseline update channel.

### New Features 🎉

- feat(terminal): add reconnect shortcut (press R) for disconnected sessions by @htazq in #52
- feat(restore): Chrome-style lazy session restore by @GOODBOY008 in #153
- feat(release): Homebrew dual-baseline updates by @GOODBOY008 in #151

### Bug Fixes 🐛

- fix(security): verify SSH host keys against known_hosts, with a "trust new key" dialog and a working Settings switch by @twkrol in #141
- fix(security): authenticate the local WebSocket PTY bridge by @twkrol in #140

### Contributors

Thanks to [@twkrol](https://github.com/twkrol), [@htazq](https://github.com/htazq), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.9.2...v2.9.3

## [2.9.2] - 2026-09-12

### 🔧 R-Shell 2.9.2 — Terminal & Connection Manager Refinements

This patch release polishes the connection manager — collapsed folders are remembered across restarts and the status row is replaced with a relative/compact last-connected date — and stabilizes the terminal: tab dragging is rock solid, a hidden pane keeps its WebGL renderer through a grace period, and the tab close button no longer loses clicks to the drag handler. Global shortcuts stop hijacking keys in other apps and macOS menu chords, the transfer queue gets scrollable rows without bright dividers, and a Polish translation is now available.

### New Features 🎉

- feat(connection-manager): remember collapsed folders across restarts by @twkrol in #143
- feat(connection-manager): drop status row and show relative/compact last-connected date by @GOODBOY008
- feat(i18n): add Polish translation by @twkrol in #132

### Bug Fixes 🐛

- fix(terminal): keep a hidden pane's WebGL renderer through a grace period by @twkrol in #137
- fix(transfer-queue): fix bright row dividers and enable list scrolling by @sunxiaobin89 in #149
- fix(shortcuts): stop hijacking cross-app keys and macOS menu chords by @sunxiaobin89 in #146
- fix(terminal): let the tab close button receive its click under the drag handler by @twkrol in #136
- fix(terminal): stabilize tab drag and round out reorder affordances by @GOODBOY008 in #133
- fix(lint): remove unnecessary type assertion in settings modal by @sunxiaobin89 in #145

### Contributors

Thanks to [@twkrol](https://github.com/twkrol), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.9.1...v2.9.2

## [2.9.1] - 2026-09-08

### 🔧 R-Shell 2.9.1 — Welcome Page, Encrypted Credentials & Connection Fixes

This patch release redesigns the start page with recent connections and quick connect, encrypts stored credentials at rest with a keychain-backed master key, and makes closing the window on macOS hide the app instead of restarting it. SSH connections become more forgiving: default key path fallback, passwordless logins, idle connections that survive the russh 1-hour rekey, and an option to skip automatic session reconnect at startup.

### New Features 🎉

- feat(welcome): redesign start page with recent connections and quick connect by @GOODBOY008 in #131
- feat(macos): red X hides the window; Dock reopens the same webview by @GOODBOY008 in #129
- feat(security): encrypt stored credentials at rest with keychain-backed master key by @sunxiaobin89 in #114
- feat(settings): option to skip automatic session reconnect at startup by @twkrol in #127
- feat(auth): use default ssh key path if field is not filled by @supercute in #103

### Bug Fixes 🐛

- fix(ui): register switch-background token and redesign Switch for light theme by @GOODBOY008 in #129
- fix(settings): start with an empty workspace when startup reconnect is disabled by @GOODBOY008 in #128
- fix(ssh): support connecting to hosts without a password by @sunxiaobin89 in #125
- fix(ssh): keep idle connections alive past the russh 1h rekey and stop the reconnect loop by @GOODBOY008 in #123

### Documentation 📚

- docs(readme): polish for users and refresh for v2.9 by @GOODBOY008 in #124

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89), [@supercute](https://github.com/supercute), [@twkrol](https://github.com/twkrol), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.9.0...v2.9.1

## [2.9.0] - 2026-08-30

### 🚀 R-Shell 2.9 — SSH Jump Hosts, Quick Commands & Terminal Stability

This release adds SSH tunneling through jump hosts and a Quick Commands / Snippets panel in the right sidebar, replaces DOM keydown shortcuts with OS-level global shortcuts, and adds launch-at-login. The terminal gets a series of stability fixes: PTY resize sync with xterm, recovery of SSH-dead sessions, WebGL rendering recovery, bounded output flow control, and deadlock fixes. Window management gains layout persistence and Ctrl+W behavior, and the file browser supports multi-select and batch delete.

### New Features 🎉

- feat(ssh-tunnel): support SSH tunnel (jump host) when creating a connection by @GOODBOY008 in #79
- feat(quick-commands): Quick Commands / Snippets panel in the right sidebar by @GOODBOY008 in #120
- feat(window): Ctrl+W with no tabs closes the main window; app stays running on macOS by @GOODBOY008 in #119
- feat(window): window layout persistence + positioner-centered popups + native image picker by @GOODBOY008 in #111
- feat(shortcuts): replace DOM keydown shortcuts with tauri-plugin-global-shortcut by @GOODBOY008 in #110
- feat(settings): launch at login via tauri-plugin-autostart by @GOODBOY008 in #109
- feat(terminal): per-subsystem session health tracking by @GOODBOY008 in #108
- feat(terminal): park PTYs through transient WebSocket drops with reattach by @GOODBOY008 in #107
- feat(terminal): add Xshell-style Ctrl+A+D session detach with background keep-alive by @GOODBOY008 in #76
- feat(i18n): localize remaining hardcoded user-facing strings by @sunxiaobin89 in #101

### Bug Fixes 🐛

- fix(terminal): keep PTY size in sync with xterm to prevent silent display/input divergence by @GOODBOY008 in #121
- fix(file-viewer): focus-aware Ctrl+W, single-window reuse and persistent editors by @GOODBOY008 in #119
- fix(terminal): deadlock on new PTY connections after first session idles by @GOODBOY008 in #118
- fix(terminal): lazy WebGL per visible pane + deterministic activation repair by @GOODBOY008 in #105
- fix(terminal): recover SSH-dead sessions via typed errors and auto re-auth by @GOODBOY008 in #104
- fix(terminal): keep PTY output flow control bounded by @htazq in #66
- fix(restore): cancel session restore when the 60s overall timeout fires by @sunxiaobin89 in #99
- fix(file-browser): support intuitive multi-select and batch delete by @sunxiaobin89 in #96

### Performance Improvements 🚀

- perf(terminal): event-driven PTY reads and binary input fast path by @GOODBOY008 in #106

### Contributors

Thanks to [@htazq](https://github.com/htazq), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.8.0...v2.9.0

## [2.8.0] - 2026-08-17

### 🌐 R-Shell 2.8 — Close All Tabs, Internationalization & Connection Fixes

This release adds a Close All Tabs action with unified dark-mode borders and search input icons, completes localization of hardcoded strings across the UI, shows owner and group in SSH file listings, and fixes connection sidebar and tab reconnection issues.

### New Features 🎉

- feat(terminal): add Close All Tabs + unify dark-mode borders and search input icons by @sunxiaobin89 in #84
- feat(i18n): localize hardcoded strings across components by @sunxiaobin89 in #83

### Bug Fixes 🐛

- fix(connections): remove sidebar connected-status dot by @sunxiaobin89 in #94
- fix(connections): duplicate keeps advanced and protocol-specific fields by @sunxiaobin89 in #92
- fix(terminal): reconnect existing SSH tab via RECONNECT_TAB by @sunxiaobin89 in #90
- fix(test): stabilize flaky file-browser follow test by @GOODBOY008 in #81
- fix(file-browser): show owner and group in SSH file listings by @GOODBOY008 in #80

### Documentation 📚

- docs(skill): contributor avatars + origin/main sync in release-version by @GOODBOY008 in #82

### Contributors

Thanks to [@sunxiaobin89](https://github.com/sunxiaobin89) and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

**Full Changelog**: https://github.com/GOODBOY008/r-shell/compare/v2.7.0...v2.8.0

## [2.7.0] - 2026-08-08

### 🖥️ R-Shell 2.7 — Terminal-Integrated File Browser & Connections

This release integrates the file browser with the terminal by following the active terminal's working directory and adding directory downloads, makes advanced SSH and proxy options actually apply to live connections and persist across saves and reconnects, and adds password visibility toggles to the connection dialog. It also updates keyboard shortcuts with improved tab management, hardens directory downloads and legacy bash hooks, and wires the Edit menu to the active terminal.

### Added

- 🖥️ **File Browser Follows Terminal CWD**: The integrated file browser now follows the active terminal's working directory, and directories can be downloaded directly
- 👁️ **Password Visibility Toggles**: Added show/hide toggles to the password fields in the connection dialog so credentials can be reviewed before saving (#77)
- ⌨️ **Keyboard Shortcuts & Tab Management**: Updated keyboard shortcuts and improved tab management functionality

### Fixed

- 🔌 **Advanced SSH & Proxy Options on Live Connections**: Advanced SSH and proxy options are now applied to live connections instead of being dropped (#73)
- 💾 **Proxy Config Persistence**: Proxy configuration now persists across saves and reconnects (#72)
- 🖥️ **Edit Menu Targets Active Terminal**: The Edit menu commands are now wired to the active terminal
- 🔒 **Secure Directory Downloads & Legacy Bash Hooks**: Hardened directory downloads and legacy bash hooks, and polished the sync button/icon styling

### Contributors

Thanks to [@htazq](https://github.com/htazq), [@sunxiaobin89](https://github.com/sunxiaobin89), and [@GOODBOY008](https://github.com/GOODBOY008) for contributing to this release! 🙏

## [2.6.0] - 2026-07-30

### 🔗 R-Shell 2.6 — Connection Management, Clipboard & Update Flexibility

This release brings pointer-based drag-and-drop reordering to the connection sidebar (folders and connections, across parents), adds a "New Connection" entry to the folder context menu, integrates the Tauri clipboard manager plugin for more reliable cross-platform clipboard handling, and adds configurable update proxy support. It also fixes SSH file list corruption on non-GNU hosts, a number of connection-dialog and sidebar interaction bugs, and a stuck-text-selection issue in the terminal on WKWebView.

### Added

- 🖱️ **Pointer-Based Connection Reordering**: Implemented pointer-event drag-and-drop to reorder folders and connections in the sidebar, with drag ghosts, before/after/inside drop indicators, invalid-drop prevention (e.g. moving a folder into its own subtree), and success/error toasts — replacing the previous HTML5 drag-and-drop implementation
- ➕ **New Connection in Folder Context Menu**: Added a "New Connection" entry to the folder right-click menu so connections can be created directly inside a target folder (#59)
- 📋 **Tauri Clipboard Manager Integration**: Integrated the `@tauri-apps/plugin-clipboard-manager` plugin for clipboard operations, replacing `navigator.clipboard` usage for more reliable clipboard behavior on Windows and macOS
- 🔄 **Configurable Update Proxy**: Added support for a configurable update proxy so updates can be fetched through a user-defined proxy (#51)

### Changed

- 🧪 **CI Frontend Test Step**: Added a frontend Vitest step (`pnpm test`) to the test workflow matrix, excluding the integration-only `connection.test.ts` from the unit suite (#55)

### Fixed

- 🗂️ **SSH File List Corruption on Non-GNU Hosts**: Resolved file list corruption in the SSH file browser on non-GNU hosts caused by parsing incompatibilities (#68)
- 🛠️ **Edit Connection Tab Sync & Save Flow**: Improved tab synchronization, credential handling, and the save flow in the edit-connection dialog (#67)
- 🌳 **Sidebar Folder Click Selection**: Fixed folder clicks not selecting the node and right-click expanding unrelated nodes in the sidebar (#61)
- 🔢 **Connection Dialog Number Input Override**: Prevented number inputs in the connection dialog from overriding values with defaults when cleared (#62)
- ✋ **WKWebView Text Selection Stuck**: Fixed a stuck text-selection issue in the PTY terminal on WKWebView by tracking mouse-drag state and dispatching a synthetic mouseup when the native event is swallowed, and disabled right-click word selection by default

## [2.5.1] - 2026-07-16

### 🔧 R-Shell 2.5.1 — Input Hardening & UI Polish

This patch release disables browser autofill and spell-check on input fields for cleaner terminal-style input, simplifies date formatting in the integrated file browser, and refines spacing and UI consistency across the system monitor components.

### Added

- 🔒 **Disable Autofill & Spell-Check on Inputs**: Turned off browser autofill and spell-check for input fields to prevent unwanted suggestions and keep input behavior consistent with a terminal client

### Changed

- 📅 **Simplified File-Browser Date Formatting**: Simplified the date-formatting logic in the integrated file browser for improved readability and maintainability
- 🎨 **System Monitor UI Refinements**: Refined spacing and improved UI consistency across system monitor components for a more polished look

## [2.5.0] - 2026-07-01

### 🛠️ R-Shell 2.5 — Settings, Editor & File Browser Polish

This release adds a configuration export/import backup feature, user-configurable settings for the embedded code editor, a scrollable tab bar with navigation buttons in the settings modal, and improved loading overlays and styling for the file browser panels, plus a fix for theme-aware terminal background coloring.

### Added

- 💾 **Config Export/Import Backup**: Added an export/import feature in settings that lets users back up and restore their R-Shell configuration
- 📝 **Embedded Editor Settings**: Added user-configurable settings for the embedded code editor, so editor preferences can be customized from within the app
- 🧭 **Scrollable Settings Tab Bar**: Added a scrollable tab bar with navigation buttons in the settings modal for easier navigation when many options are present
- ⏳ **File Browser Loading Overlays**: Improved loading overlays for the file browser panels for clearer feedback during file operations

### Changed

- 🎨 **File Panel UI Styles**: Updated UI styles for file panels to refresh their look and feel
- 🧪 **Update-Checker Tests**: Removed Tauri runtime tests and checks from the update-checker test suite

### Fixed

- 🐛 **Terminal Background Color**: Resolved theme-aware background color handling for the terminal container so it correctly follows the active theme

## [2.4.0] - 2026-06-26

### 🌍 R-Shell 2.4 — Internationalization & Auto-Update

This release introduces full app internationalization via `react-i18next` (with English and Simplified Chinese, plus system-locale auto-detection), adds a manual update checker that reads `latest.json` from the release feed, refreshes the dark-mode scrollbar styling, and modernizes the CI runner versions.

> 🙏 **Special thanks to [@htazq](https://github.com/htazq)** for thoroughly testing the i18n feature and drafting the initial PR that kicked off this internationalization work!

### Added

- 🌍 **App Internationalization (i18n)**: Integrated `react-i18next` to support multiple languages throughout the UI, with `en` (English) as the source locale and `zh-CN` (Simplified Chinese) translations
- 🌐 **System Locale Language Preference**: Added an `AUTO` language option that detects and follows the OS locale on startup, so R-Shell launches in the user's system language by default
- 🔄 **Manual Update Check**: Added a manual update checker that reads `latest.json` published with each release, letting users check for newer versions from within the app

### Changed

- 🛠️ **CI Runner Upgrades**: Upgraded the GitHub Actions used in CI workflows to their latest versions for reliability and security
- 🔍 **i18n Key-Parity Check**: Added a lightweight CI workflow that verifies translation key parity between `en.json` and `zh-CN.json` to prevent missing translations
- 🎨 **Dark Mode Scrollbar Styling**: Improved the dark-mode scrollbar styling selectors for a more consistent native look

### Fixed

- 🐛 **AUTO Language Preference Handling**: Fixed initialization and handling of the `AUTO` language preference so the detected locale is applied reliably on first launch

## [2.3.0] - 2026-06-14

### 🖥️ R-Shell 2.3 — Tab Drag Reorder & Terminal Reliability

This release adds drag-and-drop tab reordering in the terminal bar, fixes a directory-tree ref synchronization bug, normalizes terminal scrollback across sessions, and bumps key dependencies.

### Added

- 🖱️ **Terminal Tab Drag-and-Drop Reordering**: Tabs in the terminal tab bar can now be rearranged by dragging with the pointer for a more flexible workspace layout

### Fixed

- 🗂️ **Directory Tree Ref Synchronization**: Fixed a bug where directory-tree refs could fall out of sync with component state on initial load, causing stale or missing expansion data
- 📜 **Terminal Scrollback Normalization**: Restored the default scrollback buffer to 10,000 lines and added normalization so all sessions start with a consistent scrollback limit (#34)

### Changed

- 📦 **Dependency Updates**: Bumped `openssh` and other dependencies for improved security and stability (#38)
- 📖 **README & Test Fixes**: Updated README content and resolved a unit-test issue

## [2.2.0] - 2026-06-10

### 📂 R-Shell 2.2 — OS-Native File Drag & Drop

This release adds OS-native drag-and-drop support for mixed files and folders, with reliable coordinate event fallback handling.

### Added

- 📂 **OS-Native File & Folder Drag-and-Drop**: Terminal now supports mixed file and folder drag-and-drop from the OS, with improved coordinate event fallback for cross-platform reliability

### Fixed

- 🖥️ **File Drop Coordinate Handling**: Resolved unreliable drag event coordinate extraction by implementing a multi-level `clientX`/`clientY` fallback chain across `dragOver`, `dragEnter`, and `drop` events

### Changed

- 🎨 **Right Sidebar Tab Styling**: Adjusted tabs padding and overflow styles for a cleaner sidebar appearance

## [2.1.1] - 2026-06-09

### 🖥️ R-Shell 2.1.1 — Terminal & File Browser Fixes

### Fixed

- 🖥️ **Duplicate Paste Prevention**: Terminal paste operations no longer insert duplicate content when using keyboard or middle-click paste
- 🖥️ **Terminal Background & Layout Styling**: Enhanced PTY terminal background rendering and layout for improved visual clarity
- 📁 **File Browser Layout Responsiveness**: Improved file list panel layout and resize behavior for a more consistent browsing experience

## [2.1.0] - 2026-06-04

### 🗂️ R-Shell 2.1 — Directory Tree & Terminal Stability

This release adds caching for the remote directory tree to preserve expand/collapse state and scroll position across tab switches, optimizes PTY terminal memory and flow control to prevent unbounded buffer growth, resolves keyboard shortcut conflicts, and fixes Windows SFTP upload compatibility.

### Added

- 🗂️ **Directory Tree Caching**: Remote directory tree expand/collapse state and scroll position are now cached and restored when switching between file browser tabs

### Fixed

- 🖥️ **PtyTerminal Performance & Flow Control**: Optimized terminal memory usage, implemented credit-based flow control, and added session output limits for more stable terminal behavior during heavy I/O
- ⌨️ **Keyboard Shortcut Handling**: Resolved conflicts between terminal and application-level shortcuts; editable shortcut handling is now preserved correctly across component re-renders
- 🪟 **Windows SFTP Upload**: File upload now works correctly for paths containing Windows-style basenames and folders (#24)


## [2.0.0] - 2026-05-30

### 🚀 R-Shell 2.0 — File Viewer & Performance

This major release introduces a dedicated popup window for viewing SSH files, improves OS-detection performance with concurrent-safe caching, and fixes terminal focus and scrollbar reliability.

### Added

- 🗂️ **SSH File Popup Viewer**: Remote files can now be opened in a dedicated popup window directly from the file browser, keeping the main panel uncluttered

### Changed

- ⚡ **OS Info Caching**: Remote OS detection now uses `OnceCell` for lock-free concurrent access, eliminating redundant SSH round-trips when multiple panels query system info simultaneously

### Fixed

- 🖥️ **Terminal Focus on Tab Switch**: Switching between terminal tabs now correctly restores keyboard focus to the active terminal (fix contributed via PR #13)
- 📜 **Terminal Scrollbar Visibility**: PTY terminal scrollbar is now always rendered and its visibility logic corrected so it appears reliably when content overflows


## [1.8.0] - 2026-05-21

### 🔄 R-Shell 1.8 — Smarter Recovery & Window Controls

This release improves terminal resilience with automatic PTY reconnect handling after dropped connections, and refines desktop window behavior with better drag-region double-click maximize support on non-macOS platforms.

### Added

- 🔁 **Automatic PTY Reconnect**: Interactive terminal sessions now automatically attempt reconnection after connection drops for a smoother recovery experience

### Changed

- 🪟 **Drag Region UX on Non-macOS**: Improved titlebar drag-region behavior to support double-click maximize/restore interactions more consistently on non-macOS platforms

### Fixed

- 🔌 **PTY Drop Recovery Flow**: Improved PTY connection-drop handling to reduce manual recovery steps when SSH sessions are interrupted


## [1.7.0] - 2026-05-16

### 🔖 R-Shell 1.7 — Stable Sessions

This release brings long-lived connection reliability: SSH keepalive prevents servers from silently dropping idle sessions, and the PTY terminal now detects dropped connections gracefully instead of silently replacing the shell. A new lazy-loading directory tree, improved file browser toolbar, and robust path quoting round out the update.

### Added

- 🌳 **Directory Tree**: New lazy-loading, expandable directory tree panel in the integrated file browser for fast folder navigation without changing the main view
- 🔌 **SSH Keepalive**: Client-side SSH keepalive now runs every 60 seconds (3 missed replies triggers clean disconnect), preventing SSH servers from silently timing out idle connections after hours of inactivity

### Changed

- 🖥️ **File Browser Toolbar**: Enhanced integrated file browser UI with an improved toolbar layout, clearer action grouping, and better visual hierarchy

### Fixed

- 🐛 **Path Quoting**: File listing and stat commands now correctly quote paths containing apostrophes, spaces, and other shell special characters — fixes errors browsing directories with unusual names
- 🔄 **PTY Session Loss Detection**: After a session is established, a dropped SSH connection now displays `[SSH session lost. Use right-click → Reconnect]` instead of silently spawning a fresh shell with lost state
- ⚡ **Reconnect Retry**: Implemented cancellation-aware exponential backoff for PTY reconnect attempts; permanent failures (connection not found) now fail fast instead of burning all retry attempts uselessly


## [1.6.0] - 2026-05-08

### 🍎 R-Shell 1.6 — Native macOS Experience

This release brings a native macOS menu bar, quick connect shortcuts, draggable window chrome, and improved SSH key compatibility across all platforms.

### Added

- 🍎 **Native macOS Menu Bar**: Full `NSMenu` integration with standard macOS application menus (File, Edit, View, Window, Help)
  - Provides native keyboard shortcuts and menu-driven access to all major app actions
- ⚡ **Quick Connect**: New quick-connect shortcut in the Connection Manager for one-click access to recently used hosts
- 🖱️ **Draggable Titlebar Region**: Menu bar area is now a native drag region so the window can be moved without a traditional title bar
- 🔲 **Window Maximize Button**: Added native window maximize/restore control to the menu bar

### Changed

- 🎨 **Tab Styling Refresh**: Improved tab bar visual consistency — active, hover, and inactive states now have clearer differentiation
- 📜 **Scrollbar Styling**: Updated scrollbar track and thumb colors for better visibility against dark backgrounds

### Fixed

- 🔐 **Cross-Platform SSH Key Paths**: `~/` tilde in key paths now expands correctly on all platforms (Linux, macOS, Windows)
- 🔑 **SSH Key CRLF Normalization**: Private keys with Windows-style `\r\n` line endings are now normalized before use, fixing auth failures when keys are edited on Windows


## [1.5.0] - 2026-04-30

### 🔁 R-Shell 1.5 — Reliable Reconnect

This release fixes reconnect flows that previously left the terminal permanently stuck after a network drop.

### Fixed

- 🔌 **SSH Reconnect Re-establishes Session**: Reconnect actions (tab bar button and right-click menu) now properly re-authenticate to the backend before restarting the PTY, instead of reusing the dead SSH connection
  - `handleReconnect` in `App.tsx` dispatches `RECONNECT_TAB` after a successful SSH reconnect to remount the terminal on the fresh connection
  - Tab bar Reconnect calls the full backend reconnect path (`onReconnectTab`) instead of a bare state dispatch
  - Right-click Reconnect in the PTY terminal delegates to `onReconnectTab` from context, with a WebSocket-only fallback when run outside a provider


## [1.4.0] - 2026-04-24

### 🖥️ R-Shell 1.4 — OS Detection & Distro-Aware System Monitoring

This release adds intelligent OS detection and cross-distro system monitoring, so CPU, memory, disk, and uptime metrics work correctly across different Linux distributions — not just the common case.

### Added

- 🔍 **OS Detection Module** (`os_detect`): Detects remote OS type and distribution info (distro, version, package manager) on connect
  - Caches `OsInfo` per connection in `ConnectionManager` to avoid repeated system calls
  - Supports accurate metric collection across different Linux distributions

- 🛡️ **Error Boundary Component**: New React `ErrorBoundary` wraps key UI sections to catch and display render errors gracefully instead of crashing the whole app

### Changed

- 🖥️ **Distro-Aware System Monitor**: `get_system_stats` now uses OS-specific commands for CPU, memory, disk, and uptime stats
  - Selects the correct command variant based on detected distro (e.g. handles differences between Debian, Alpine, Arch, etc.)
  - `system-monitor` component updated to pass OS context to backend commands

- ♻️ **WebSocket Server Refactored**: Improved flow control and connection lifecycle handling
- 🧹 **Code Cleanup**: Improved formatting and import organization across `commands.rs`, `ftp_client.rs`, `sftp_client.rs`, `ssh/mod.rs`, and `lib.rs`


## [1.3.1] - 2026-04-01

### Fixed

- 🔐 **RSA SSH Server Compatibility**: Resolved "No common key algorithm" connection failure for RSA-keyed SSH servers
  - Added support for `ssh-rsa` host key algorithm for compatibility with older servers
  - Fixes connection issues with legacy SSH servers that only support RSA host keys

### Changed

- 📖 **README Enhanced**: Added performance metrics and lightweight positioning documentation

### 🔄 R-Shell 1.3 — Multi-Connection Profiles & File Browser Polish

This release enables multiple simultaneous connections to the same server profile, adds a duplicate tab action, and significantly improves the SSH file browser with a unified transfer queue experience.

### Added

- 🔀 **Multi-Connection Support for Same Profile**: Open multiple tabs connecting to the same connection profile
  - Each tab gets an independent session with unique session ID
  - Automatic numeric suffixes for tab names (e.g., "my-server (2)", "my-server (3)")
  - Full lifecycle management — sessions clean up independently on tab close
  - Works across SSH, SFTP, and FTP protocols

- 📋 **Duplicate Tab Action**: Right-click context menu on tabs now includes "Duplicate Tab"
  - Quickly create a new connection to the same server
  - Supported for SSH terminals, SFTP, and FTP sessions

### Changed

- 📁 **SSH File Browser Refactored**: Major overhaul for better reliability and UX
  - Reducer-based state management for predictable behavior
  - Integrated Transfer Queue UI component for visual transfer progress
  - OS-native drag-and-drop upload support (replaces legacy byte-array logic)
  - Download workflows with native file picker dialogs for single and multi-file
  - Removed legacy SFTP panel — unified file browsing experience

### Fixed

- ⏱️ **Connection Restoration Timeouts**: Added timeout handling during session restoration to prevent indefinite hangs
- 📐 **Terminal Size Checks**: Improved terminal dimension validation to prevent layout issues

## [1.2.0] - 2026-03-16

### 🖥️ R-Shell 1.2 — Code Editor, Remote Desktop & Terminal Polish

This release adds a built-in code editor with syntax highlighting, remote desktop protocol support, and several quality-of-life improvements across the terminal and file browser.

### Added

- ✏️ **CodeMirror-Based Code Editor**: Full-featured in-app code editor for remote files
  - Syntax highlighting for 15+ languages (JavaScript, TypeScript, Python, Rust, Go, Java, C/C++, SQL, HTML, CSS, JSON, YAML, XML, Markdown, PHP)
  - One Dark theme integration matching the app's aesthetic
  - Line numbers, code folding, bracket matching, and auto-completion
  - Search and replace functionality

- 🖥️ **RDP & VNC Desktop Protocol Clients**: Remote desktop access alongside SSH terminals
  - Connect to Windows machines via RDP
  - Connect to VNC servers for graphical remote access
  - Integrated as tab types within the existing session management

- 📋 **Editor Tab Type in Connection Storage**: Persistent editor tab state
  - Editor tabs are now tracked in `ActiveConnectionState`
  - Editor sessions restore correctly on app restart

### Fixed

- ⌨️ **macOS Keyboard Shortcuts**: `Cmd` key now correctly maps as `Ctrl` equivalent
  - Layout shortcuts (`Cmd+B`, `Cmd+J`, `Cmd+M`, `Cmd+Z`) work reliably on macOS
  - Consistent cross-platform shortcut behavior

- 🎨 **Terminal Text Selection Visibility**: Theme-aware selection colors
  - Selected text in terminals now uses proper contrast colors
  - Works correctly in both light and dark themes

- 📂 **File Browser Context Menu**: Selection clears when context menu closes
  - Prevents stale selection state after dismissing the menu

## [1.1.0] - 2026-03-01

### 📂 R-Shell 1.1 — SFTP/FTP File Management & Developer Tooling

This release introduces a full-featured dual-pane file manager with SFTP and FTP support, FileZilla-style directory synchronization, a redesigned Log Monitor, and a robust ESLint v10 setup with type-aware checking.

### Added

- 📁 **Dual-Pane SFTP/FTP File Browser**: FileZilla-inspired file manager with transfer queue
  - Side-by-side local and remote pane navigation
  - Drag-and-drop file transfers between panes
  - Transfer queue with pause, resume, and cancel support
  - Progress tracking per file and overall queue

- 🔄 **FileZilla-Style Directory Synchronization**: Sync local and remote directories
  - One-way and two-way sync modes
  - Conflict detection and resolution UI
  - Dry-run preview before applying changes

- 📤 **Recursive Directory Upload/Download**: Context menu actions for bulk transfers
  - Recursively upload entire local directories to remote
  - Recursively download entire remote directories locally

- 📋 **"Open in Log Monitor" from File Browser**: Direct log file viewing from context menu
  - Right-click any remote file to open it in the Log Monitor
  - Seamless integration between file browser and log viewer

- 🗂️ **FileZilla-Style Navigation in Integrated File Browser**: Bookmark bar and breadcrumb navigation
  - Path input bar with history
  - Quick bookmarks for frequently accessed directories

- 🔍 **Redesigned Log Monitor**: Business-grade log viewer rebuilt from scratch
  - Real-time log tailing with configurable refresh intervals
  - Syntax highlighting for common log formats
  - Filtering, search, and line-range selection

- 🛡️ **ESLint v10 with Type-Aware Checking**: Full linting setup for the codebase
  - `typescript-eslint` with type-aware rules (`no-unsafe-*`)
  - `react-hooks` v7 plugin with new `set-state-in-effect`, `refs`, `purity` rules
  - `react-refresh` plugin for HMR safety
  - All existing lint errors resolved

### Fixed

- ⌨️ **Space Key & IME Input Swallowed in Terminal**: Prevented input loss during fast typing and CJK composition
  - `attachCustomKeyEventHandler` now bails out during IME composition (`isComposing`/`keyCode 229`)
  - React capture-phase `onKeyDown` no longer calls `preventDefault()` on textarea events
  - Removed `console.log` and per-keystroke allocations from the `onData` hot path

- 🔒 **FTP Credentials Anonymized in Tests**: Sensitive test credentials replaced with placeholders to prevent accidental exposure

### Changed

- 📝 **README & Welcome Screen Rewritten**: Refreshed documentation and onboarding UI for v1.0.0 feature set

## [1.0.0] - 2026-02-28

### 🎉 R-Shell 1.0 — Stable Release

This is the first stable major release of R-Shell, marking it as production-ready after months of iterative development. This release introduces a fully redesigned VS Code-style terminal group system, improved connection resilience, and a polished UI experience.

### Added

- 🖥️ **VS Code-Style Terminal Groups**: Complete rewrite of the terminal layout system
  - Split terminals horizontally and vertically with keyboard shortcuts
  - Drag-and-drop tabs between terminal groups
  - Recursive grid-based renderer for nested group layouts
  - Tab bar per group with context menu actions
  - Drop zone overlays for intuitive tab organization
  - Terminal group state serialization and restoration across sessions

- 🔄 **Reconnect from Context Menu**: Right-click any terminal tab to reconnect a disconnected session
  - Quick reconnection without opening the connection dialog
  - Available directly from the terminal tab context menu

- 📖 **AI Agent Guide (AGENTS.md)**: Comprehensive project documentation for AI coding agents
  - Full architecture overview, build instructions, and coding conventions
  - State and data flow documentation for terminal groups and connections
  - Key file index, dependency summary, and common pitfalls

### Fixed

- 🎯 **Active Group Switching**: Clicking terminal output area now correctly switches the active group focus
- 🖼️ **Welcome Screen & Sidebar Polish**: Right sidebar hides when no terminal is open; improved welcome screen layout
- 💬 **Tooltip Rendering**: Fixed tooltip content being partially obscured by arrow overlay
- 📏 **Terminal Height Measurement**: Added padding wrapper to correct FitAddon height calculation in PTY terminals
- 🔌 **WebSocket Cleanup**: Ensure WebSocket closes on disconnection to prevent stale PTY state
- ⚡ **Connection Management**: Enhanced terminal connection lifecycle and UI responsiveness

### Changed

- 🏗️ **Terminal Architecture**: Migrated from flat tab list to reducer-based terminal group state management
  - `TerminalGroupProvider` context with `useTerminalGroups()` hook
  - Actions: `ADD_TAB`, `REMOVE_TAB`, `SPLIT_GROUP`, `ACTIVATE_TAB`, `MOVE_TAB`
  - Persistent layout serialization to localStorage

- 📦 **Project Documentation**: Added AGENTS.md for AI agent onboarding and copilot-instructions.md for GitHub Copilot

## [0.7.1] - 2026-02-10

### Fixed

- 🖥️ **Terminal Padding**: Added padding to PTY terminal container for better layout and visual spacing
- 📋 **Duplicate Paste Fix**: Fixed duplicate paste being triggered when using the copy command

## [0.7.0] - 2026-02-08

### Added

- 🔄 **Auto-Update Support**: Integrated Tauri updater plugin for automatic application updates
  - Background update checking on application startup
  - Manual update check via Help menu
  - User notification system for available updates

- 🖱️ **Terminal Context Menu**: Right-click context menu for terminal operations
  - Copy, paste, select all, and clear terminal operations
  - Search functionality accessible from context menu
  - Keyboard shortcuts integration

- 📋 **Terminal Search Bar**: Enhanced terminal search capabilities
  - Find text within terminal output
  - Case-sensitive and regex search options
  - Navigation between search results

- 📂 **File Browser Sorting**: Added comprehensive sorting functionality to integrated file browser
  - Sort by name, size, or modification date
  - Ascending and descending order options
  - Visual indicators for current sort state

- 🌐 **Dynamic WebSocket Port**: Implemented dynamic port assignment for WebSocket server
  - Automatic port selection to avoid conflicts
  - Port retrieval command for frontend connection
  - Improved reliability for PTY terminal connections

### Changed

- 🔧 **Session → Connection Renaming**: Comprehensive refactoring for semantic correctness
  - Renamed all "session" references to "connection" throughout the codebase
  - Updated storage layer: `session-storage.ts` → `connection-storage.ts`
  - Automatic migration from old session storage format
  - Standardized connection ID and path parameter naming

- 💾 **GPU Memory Display**: Enhanced GPU monitoring to show memory usage in MiB for better readability

- 📖 **Documentation Updates**: Updated README with new screenshots and feature descriptions

## [0.6.4] - 2026-01-29

### Added

- 🎮 **GPU Monitoring**: Full GPU detection and monitoring functionality
  - Multi-GPU support with dropdown selection for systems with multiple GPUs
  - Real-time GPU usage, memory, and temperature monitoring
  - Combined usage history chart showing all GPUs together
  - Automatic GPU detection via system commands

- 🌐 **Network Interface Selection**: Enhanced network bandwidth monitoring
  - Dropdown selection to choose specific network interfaces
  - Monitor individual interface traffic (Wi-Fi, Ethernet, etc.)
  - Better visibility into network activity per interface

- 🔄 **Connection Reconnect**: Added reconnect functionality to connection tabs
  - Quick reconnect button for disconnected sessions
  - Reconnect count tracking to monitor connection stability
  - Improved connection recovery workflow

- 📊 **Connection Status Management**: Enhanced terminal connection status tracking
  - Real-time connection status indicators
  - Better visibility into connection health
  - Improved disconnect/reconnect handling

### Fixed

- 🎨 **CSS Syntax**: Corrected anchor tag styling syntax issue_

## [0.6.3] - 2026-01-23

### Added

- ✏️ **Connection Editing**: Added ability to edit existing connections from connection manager
  - Load existing connection details into connection dialog
  - Update connection configurations with proper form state
  - Automatically activate existing tabs when editing connections
  - Loading states and error handling for edit operations

- ⏱️ **Connection Timeout**: Added 3-second timeout for SSH client connections
  - Better error handling for unresponsive connections
  - Prevents indefinite connection attempts
  - Improved user feedback during connection failures

### Fixed

- 🖼️ **Terminal Background Image**: Fixed background images not appearing on already-opened terminals
  - Properly switches from WebGL to canvas renderer when background image is added
  - Avoids unnecessary terminal re-creation for other appearance changes
  - Fixed issue where images only showed at edges while main area remained dark
  - Smart renderer selection based on background image state

### Changed

- 🔄 **UI Terminology Update**: Renamed "Session Manager" to "Connection Manager" throughout the application
  - Updated all UI labels, tooltips, and menu items for consistency
  - Renamed SessionManager component to ConnectionManager
  - Updated keyboard shortcuts and settings to reflect new naming
  - More accurate terminology for managing SSH connections

- 🗂️ **Tab Management**: Enhanced tab handling for connection dialog
  - Updates and activates existing tabs when confirming connection
  - Hides "Save as session" option when editing existing sessions
  - Better session update workflow

- 📚 **Documentation**: Updated README to reflect connection manager naming

## [0.6.2] - 2026-01-17

### Added

- 💾 **Panel Auto-Save**: Resizable panels now automatically save their sizes to localStorage
  - Remembers panel dimensions across sessions
  - Per-panel-group persistence for customized layouts
  - Improved user experience with layout state preservation

### Fixed

- 📁 **Session Folder Selection**: Fixed folder dropdown in connection dialog
  - Now shows only valid folders from the session manager hierarchy
  - Filters out orphaned or deleted folders
  - Consistent folder display with session manager tree structure
  - Improved folder selection UI with cleaner presentation

- 🎨 **Chart Theming**: Updated chart text color to use `currentColor`
  - Better support for light/dark theme transitions
  - More consistent visual appearance across themes
  - Fixed chart text readability issues

- 🔌 **Connection Dialog State**: Reset connection state on dialog open/close
  - Improved cancel button behavior during connection attempts
  - Better state cleanup when dismissing dialog
  - Enhanced connection workflow reliability

### Changed

- 🖱️ **Resizable Panel Cursors**: Improved cursor styles for better visual feedback
  - Enhanced resize handle visibility and interaction
  - More intuitive drag experience
  - Added custom cursor styles for horizontal/vertical resize

- 🔧 **Session Storage**: Added `getValidFolders()` method to filter orphaned folders
  - Better synchronization between connection dialog and session manager
  - More reliable folder hierarchy management

## [0.6.1] - 2026-01-10

### Added

- 🍺 **Homebrew Distribution**: Official Homebrew cask support for macOS
  - Easy installation via `brew install --cask r-shell`
  - Automated release workflow with checksum generation
  - Auto-updating Homebrew tap on new releases
  - Support for both Intel and Apple Silicon Macs

### Changed

- 📦 **Release Pipeline Improvements**:
  - Added SHA256 checksum generation for all release assets
  - Automated Homebrew tap updates via GitHub Actions
  - Enhanced release workflow with proper dependency management
  - Improved release asset naming and organization

- 📚 **Documentation Updates**:
  - Updated README with Homebrew installation instructions
  - Cleaned up obsolete documentation files
  - Streamlined project documentation structure

### Infrastructure

- ✨ Created `homebrew-tap` repository for distribution
- 🔄 Automated cask formula updates on releases
- 🔐 Secure token-based repository dispatch for tap updates
- 📊 Enhanced CI/CD pipeline for release management

## [0.6.0] - 2026-01-03

### Added

- ⚡ **Quick Connect Dropdown**: Fast access to recently connected servers
  - Dropdown menu for quick reconnection to recent servers
  - Streamlined workflow for frequently used connections
  - Reduces time needed to establish common connections

- 🎨 **Terminal Background Image Support**: Customizable terminal appearance
  - Add background images to terminal windows
  - Configurable background settings in terminal preferences
  - Enhance visual customization of your workspace

- 🌓 **Enhanced Theme Management**: Comprehensive theme system with persistence
  - localStorage-based settings persistence across sessions
  - Theme preferences automatically saved and restored
  - Improved theme consistency throughout the application

- ✨ **UI Component Enhancements**:
  - Updated slider components with new color scheme
  - Updated switch components with refined styling
  - Enhanced scrollbar styles for better appearance
  - Improved visual experience in both light and dark modes
  - Dynamic terminal appearance updates based on settings changes

### Changed

- 📦 Updated @tauri-apps/api to version 2.9.1
- 📦 Updated @tauri-apps/cli to version 2.9.6
- 🎨 Improved visual consistency across all UI components
- ⚙️ Better integration between settings and terminal appearance

### Fixed

- 🐛 Theme persistence issues resolved
- 🎨 Scrollbar rendering improvements
- ✨ Settings modal synchronization with terminal display

## [0.5.0] - 2025-12-23

### Added

- 🔄 **Duplicate SSH Connection Tabs**: Right-click any active tab to duplicate it and create a new connection to the same server
  - Duplicated tabs appear right after the original tab
  - Full session state persistence - duplicates are restored on app restart
  - Maintains correct tab order and names across app restarts
  - Accessible via context menu (right-click on tab) or Session menu
  - Smart credential handling - reuses saved credentials from the original session
  - Support for chaining - can duplicate already-duplicated tabs

- 📡 **Enhanced Network Latency Monitoring**: Real-time SSH connection latency measurement
  - Live latency statistics displayed in system monitor
  - Helps identify network performance issues
  - Integrated with existing system monitoring

- 🎨 **Layout Panel Resize State Management**: Panel sizes are now remembered
  - Resizable panels maintain their size across sessions
  - Smooth resizing experience with state persistence
  - Applies to left sidebar, right sidebar, and bottom panel

- ⚡ **Improved Session Restoration**: Enhanced overlay with detailed progress
  - Real-time progress indicator showing which session is being restored
  - Current target display with host and username information
  - Visual progress bar with percentage completion
  - Better error handling and reporting for failed restorations

- 🚫 **Cancel Connection Functionality**: Ability to cancel in-progress connections
  - Stop connection attempts that are taking too long
  - Clean cancellation without leaving orphaned connections
  - Improved connection state management

### Changed

- 📊 Improved session restoration UI with more informative feedback
- 🔧 Enhanced connection handling with better error recovery
- ✨ UI polish for connection dialogs and session management

### Fixed

- 🐛 Connection stability improvements
- 🔄 Better handling of duplicate session credentials
- 📁 Session state persistence edge cases

## [0.4.0] - 2025-11-27

### Added

- 🔐 SSH key authentication support for new and saved connections.
- 🎨 Theme customization controls for light, dark, and high-contrast layouts.
- 🔍 Command history search so every session can surface previous inputs quickly.
- 🌍 Multi-language (i18n) support for the core UI.
- 🧩 Plugin system foundations that let users extend sessions and workflows.
- 🧪 Batch command execution across sessions with grouped controls.
- 🌐 Port forwarding utilities for exposing remote services locally.

### Changed

- ✨ UI polish across session tabs, the system monitor, and the toolbar to feel smoother.
- 🧰 Dependency updates that keep the frontend, Tauri backend, and terminal utilities current.

### Fixed

- 🛠 Stability and connection resiliency improvements for session management.

## [0.3.0] - 2025-11-17

### Added
- 🚀 New features and improvements
- 📦 Package updates and dependency optimizations
- 🎯 Enhanced user experience

### Changed
- 🔄 Codebase refinements and optimizations
- 📚 Documentation updates

### Fixed
- 🐛 Bug fixes and stability improvements

## [0.2.0] - 2025-11-17

### Added
- 🎨 Enhanced UI components and styling improvements
- 📋 Improved session management interface
- ✨ Better error handling and user feedback
- 🔧 Additional terminal customization options

### Changed
- ⚡ Performance optimizations for terminal rendering
- 🔄 Improved session state persistence
- 📊 Enhanced system monitoring display

### Fixed
- 🐛 Various bug fixes and stability improvements
- 🔧 Terminal display issues on some platforms
- 📁 File browser navigation edge cases

## [0.1.0] - 2025-10-30

### Added
- 🎉 Initial release of R-Shell
- 🖥️ Multi-session SSH connection management with tabbed interface
- 📁 Integrated file browser for remote file management
- 📊 Real-time system monitoring (CPU, Memory, Disk, Processes)
- ⚙️ Process management with kill functionality
- 🔐 Password-based SSH authentication
- 💾 Connection profile management (save, load, edit, delete)
- 🎨 Modern UI built with React 19, TypeScript, and Tailwind CSS
- 🦀 High-performance backend using Rust and Tauri 2
- 📱 Responsive resizable panel layout
- 🔔 Toast notifications for user feedback
- ⌨️ Terminal emulator with xterm.js
- 🔄 Session state persistence
- 📝 Comprehensive documentation and guides
- 🤖 AI-assisted development workflow
- 🎨 Figma-generated frontend components

### Technical Details
- Frontend: React 19, TypeScript, Vite, Tailwind CSS
- Backend: Rust, Tauri 2.0
- UI Components: Radix UI primitives
- Terminal: xterm.js
- Icons: Lucide React
- State Management: React hooks
- File Browser: Custom implementation with SFTP support
- System Monitor: Real-time stats via SSH commands

### Known Issues
- Process list refresh interval is fixed at 5 seconds
- No support for SSH key authentication yet
- Limited error handling for network interruptions
- Terminal history not persisted between sessions

### Development Notes
- This release demonstrates the vibing coding methodology
- Frontend UI generated from Figma designs using Figma Make
- Entire development powered by GitHub Copilot
- Experimental project exploring AI-assisted development capabilities

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for details on how to contribute to this project.

## License

This project is licensed under the MIT License - see [LICENSE](LICENSE) for details.
