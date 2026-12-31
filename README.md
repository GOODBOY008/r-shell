<div align="center">

<img src="src/assets/r-shell-logo.svg" alt="R-Shell logo" width="128" height="128">

# R-Shell

[![GitHub license](https://img.shields.io/github/license/GOODBOY008/r-shell)](https://github.com/GOODBOY008/r-shell/blob/main/LICENSE)
[![Test](https://github.com/GOODBOY008/r-shell/actions/workflows/test.yml/badge.svg)](https://github.com/GOODBOY008/r-shell/actions/workflows/test.yml)
[![Latest release](https://img.shields.io/github/v/release/GOODBOY008/r-shell)](https://github.com/GOODBOY008/r-shell/releases/latest)
[![GitHub stars](https://img.shields.io/github/stars/GOODBOY008/r-shell)](https://github.com/GOODBOY008/r-shell/stargazers)

**Split SSH terminals, edit remote files, and monitor multiple hosts in one desktop workspace.**

R-Shell supports SSH, SFTP, FTP/FTPS, RDP, VNC, Telnet, raw TCP, and serial terminals on macOS, Windows, and Linux. It uses a Rust backend and the system webview through Tauri 2.

[Website](https://r-shell.pages.dev/) · [Docs](https://r-shell.pages.dev/docs/) · [Download](#-installation) · [Features](#-features) · [Screenshots](#-screenshots) · [Contributing](#-contributing)

</div>

---

## 📸 Screenshots

### SSH Workspace

[![R-Shell showing deployment checks and color-coded gateway logs on edge-01, htop on edge-02, remote configuration files, and the system monitor](screenshots/ssh-workspace.png)](screenshots/ssh-workspace.png)

*Inspect a canary deployment in split SSH terminals. The SFTP browser follows the shell into the remote configuration directory while the system monitor tracks the active host.*

### Multi-Host Dashboard

[![R-Shell's Edge fleet dashboard comparing request rates, P95 response times, and service readiness across two SSH hosts](screenshots/multi-host-dashboard.png)](screenshots/multi-host-dashboard.png)

*Compare traffic, latency, and readiness across the same two demo hosts, with the canary rollout checklist alongside the metrics.*

---

## ✨ Features

### 📊 Multi-Host Dashboards

- **Combine templates** — Choose from Linux host, Docker, storage, process, network, systemd, and NVIDIA GPU templates. Assign each group of cards to the hosts it should monitor.
- **Collect over SSH** — Turn command output into charts, numbers, tables, or text. Dashboards reuse compatible SSH connections and keep collecting as you switch tabs.
- **Arrange cards and runbooks** — Drag and resize cards, compare readings by host, and keep Markdown checklists alongside the metrics.

Save an SSH connection, then open **Dashboards → Browse templates** to create a board. [Dashboard guide](docs/dashboards.md)

### 🔌 Multi-Protocol Connections

| Protocol | Authentication | Description |
|----------|---------------|-------------|
| **SSH** | Password, public key, SSH agent, keyboard-interactive | Full interactive PTY terminal |
| **SFTP** | Password, Public Key | Standalone file transfer sessions |
| **FTP** | Password, Anonymous | Plain FTP file transfers |
| **FTPS** | Password, Anonymous | FTP over TLS |
| **RDP** | Password | Remote Desktop Protocol |
| **VNC** | Standard VNC password, None, or a Mac account (ARD type 30) | RFB 3.3, 3.7, and 3.8 over TCP |
| **Telnet** | Sign in at the terminal prompt | Plaintext TCP, port 23 by default, with Telnet option and window-size negotiation |
| **Raw** | Handled by the remote application | Plaintext TCP to the specified host and port, with no protocol negotiation |
| **Serial** | Local device permissions | Device path or COM port with a configurable baud rate |

For a managed Mac, choose **VNC → macOS Screen Sharing** and enter the short name of an authorized Mac account. **Ask every time** prompts for the password when you connect. You can leave the Mac's legacy VNC password option off. [Connection and SSH tunnel setup](docs/macos-screen-sharing.md)

**Telnet and Raw send everything you type in plaintext, including passwords.** Use these protocols only on trusted networks. R-Shell never sends saved SSH credentials to these terminals.

For **Serial**, enter a device such as `/dev/ttyUSB0` on Linux, `/dev/cu.usbserial` on macOS, or `COM3` on Windows. Set the baud rate to match the device (default 9600). The port uses 8 data bits, no parity, 1 stop bit (8N1), and no flow control. Check that your account can access the device and that no other terminal has it open.

Close a terminal tab to cancel a pending connection or release its socket or serial port. When a connection ends, the tab keeps its output and offers **Reconnect**.

- **Connection Manager** — Organize connections with folders, favorites, tags, and drag-and-drop reordering. Switch tabs or panes to reveal the current session’s saved connection in the tree. A colored bar marks it even when you select another connection to view its details.
- **[Web connections](docs/web-connections.md)** — Save management pages alongside your servers and open them in the system browser.
- **OpenSSH import** — Preview hosts and jump chains from `~/.ssh/config` and save them as editable connections. [OpenSSH import guide](docs/openssh-import.md)
- **SSH Tunnel (Jump Host)** — Route connections through a bastion or jump server
- **TCP port forwarding** — Run local, remote, or SOCKS listeners and inspect traffic, uptime, and recent errors. [Port forwarding guide](docs/port-forwarding.md)
- **SSH authentication and gateways** — [Choose a sign-in method and set up a menu gateway](docs/ssh-authentication.md)
- **Connection Profiles** — Save, import/export (JSON), duplicate, and edit connections
- **Copy SSH forwarding rules** — In the destination connection’s **Port Forwarding** tab, choose **Copy from…**, select a saved SSH connection and its rules, then choose **Copy rules**. Copies start manually. Review the destination and listener before enabling **Start on connect**.
- **Session Restore** — Chrome-style lazy restore: reopens your workspace on launch, reconnects the tab you were on, and reconnects the rest as you open them
- **Quick Connect** — Toolbar dropdown with recent connections
- **Auto Reconnect** — Exponential backoff reconnection (up to 5 attempts)

### 🖥️ RDP Display, Audio and Clipboard

- **Remote desktop workspace** — Keep an RDP session in a tab or pop it out into a native window.
- **[Audio playback](docs/rdp-audio.md)** — Turn on **Play remote audio on this device** in the RDP connection settings and reconnect. Use the speaker button in the tab to mute or unmute just that session. Playback defaults to off. The microphone stays off.
- **[Clipboard sharing](docs/rdp-clipboard.md)** — Turn on **Share Clipboard** for a trusted RDP connection, then reconnect. Copy text and images in either direction, plus files and folders on macOS and Windows. Sharing defaults to off.
- **Balanced Auto (default)** — Adapts to the window using logical pixels, capped at 1920×1080 while preserving the aspect ratio. Fullscreen uses the same limit and resizing waits for the window transition to settle.
- **Fixed resolution** — Choose 720p, 1080p, or 1440p for a stable remote desktop. Fit to Window scales the image locally; fullscreen does not change the selected resolution.
- **Retina (optional)** — Requests physical pixels with matching Windows text scaling (200% on a 2× display). Requires more bandwidth and processing, and depends on server support.
- **Bounded frame delivery** — Combines dirty rectangles without losing changed pixels and waits for each canvas paint before sending another frame.

### 💻 Interactive PTY Terminal

- **Full terminal emulation** — xterm.js 6 with support for vim, htop, top, less, and all interactive programs
- **WebSocket streaming** — Low-latency bidirectional I/O with bounded flow control
- **WebGL renderer** — Hardware-accelerated rendering with automatic canvas fallback and recovery
- **Terminal links** — Hold Cmd on macOS or Ctrl on Windows and Linux while clicking an HTTP(S) URL or OSC 8 web link to open it in your browser.
- **Mouse and clipboard** — Enable copy on selection and right-click paste independently under **Settings → Terminal**. Shift+right-click opens the menu when right-click paste is on.
- **Terminal search** — Regex and case-sensitive search with F3 navigation
- **Context menu** — Copy, paste, select all, clear, save to file, reconnect
- **IME / CJK input** — Full support for Chinese, Japanese, Korean input methods
- **Session detach** — `Cmd/Ctrl+Shift+H` parks a session in the background with keep-alive; reattach anytime
- **Working-directory follow** — Keep the remote file browser aligned with the active Bash terminal

### 🪟 Split Panes & Tab Groups

- **Split in 4 directions** — Up, Down, Left, Right
- **Recursive grid layout** — Unlimited nested splits with resizable panels
- **Tab management** — Add, close, close all, duplicate, reorder (drag-and-drop), move between groups
- **Drop zone overlay** — Drag tabs onto 5 drop zones (up/down/left/right/center)
- **Keyboard shortcuts** — Remappable split, group-focus, and tab commands with [terminal alternatives that preserve shell input](docs/keyboard-shortcuts.md)

### 📁 Dual-Pane File Browser

![Local website build files selected for upload to the remote site, with two connections in the transfer queue](screenshots/file-transfer-workspace.png)

- **FTP, FTPS and SFTP** — Browse local and remote directories side by side. Each pane shows where its selected files will go. In a [narrow workspace](screenshots/file-transfer-workspace-narrow.png), switch panes with the Local and Remote buttons or `F6`.
- **Directory navigation** — Go back or forward independently in each pane, click a breadcrumb, or enter a full path with `Ctrl/Cmd+L`. Filter the current directory and sort files by name, size or modification time.
- **File operations** — Select individual files with checkboxes or use Shift to select a range. Create folders, rename or delete items, and copy their paths.
- **Built-in code editor** — Open files in reusable workspace tabs, switch without losing edits, and save/discard safely on close. Automatic syntax highlighting for scripts, JSON/YAML/TOML, Nginx and systemd configs, with searchable language selection, find/replace, go-to-line, undo/redo, and quick appearance settings
- **Safer remote editing** — Clear save status, confirmation before reloading unsaved changes, and retained edits when saving or reloading fails
- **Transfer queue** — New transfers update the status strip while you browse. Expand it to inspect progress, destinations or errors across all connections, filter to the current connection, cancel a transfer or retry it.
- **Recursive directory transfer** — Upload/download entire directory trees

### 🔄 Directory Synchronization

- **4-step sync wizard** — Configure → Compare → Review → Sync
- **Sync directions** — Choose Local → Remote to upload or Remote → Local to download. The destination receives missing files and directories, including empty folders. Change any option to discard the preview and compare again.
- **Comparison criteria** — Size, modified time, or both
- **Diff preview** — Check the files to transfer. Selecting a nested file includes its missing parent directories. Symlinks and file/folder conflicts require manual review. Only uploads offer remote deletion, and each deletion starts unchecked.
- **Exclude patterns** — Skip `.git`, `node_modules`, `.DS_Store`, etc.

### 📊 System Monitoring

- **CPU** — Real-time usage with color-coded thresholds
- **Memory & Swap** — Total, used, free with percentage bars
- **Disk** — Per-mount filesystem usage with progress bars
- **Uptime & Load Average** — Compare 1-, 5- and 15-minute averages. Each bar fills at the host’s logical CPU count, and the number above it shows the full reading.
- **Process Manager** — List processes sorted by CPU/MEM, kill with confirmation
- **Real-time charts** — CPU history and memory area charts (Recharts)

### 🎮 GPU Monitoring

- **NVIDIA** (nvidia-smi) — Utilization, memory, temperature, power, fan speed, encoder/decoder
- **AMD** — GPU stats support
- **Multi-GPU** — GPU selector with individual or "all" view
- **History charts** — Utilization, memory, temperature over time
- **Temperature thresholds** — Green < 60°C, yellow < 75°C, orange < 85°C, red ≥ 85°C

### 🌐 Network Monitoring

- **Bandwidth** — Per-interface rx/tx bytes per second
- **Latency** — Real-time network latency measurements
- **Active connections** — Protocol, local/remote address, state, PID
- **Usage charts** — Download/upload history

### 📋 Log Monitoring

- **Multi-source** — Log files, journalctl services, Docker containers, custom paths
- **Auto-discovery** — Finds available log sources on the remote host
- **Level filtering** — ERROR, WARN, INFO, DEBUG, TRACE filter chips
- **Regex search** — With match highlighting
- **Live tail** — Configurable refresh interval (1s – 30s)
- **Rich formatting** — Line numbers, timestamps, and level badges parsed from common log formats
- **Download** — Save log content locally

### 🎨 Appearance & Customization

- **Languages** — English, Simplified Chinese, Polish, Brazilian Portuguese, and Arabic
- **10 terminal color themes** — VS Code Dark, Monokai, Solarized Dark/Light, Dracula, One Dark, Nord, Gruvbox Dark, Tokyo Night, Matrix
- **Dark / Light / Auto** — Application theme follows system preference
- **7 font families** — Menlo, JetBrains Mono, Fira Code, Source Code Pro, Consolas, Monaco, Courier New
- **Custom fonts** — Upload a .ttf/.otf/.woff/.woff2 file (e.g. a Nerd Font for Powerlevel10k prompts) and use it in the terminal and editor
- **Configurable** — Font size, line height, letter spacing, cursor style (block/underline/bar), scrollback (1K–100K lines)
- **Background images** — Custom image with opacity, blur, and position controls
- **Terminal transparency** — Configurable opacity
- **[Shared credentials](docs/shared-credentials.md)** — Link many connections to one account, review its uses and rotate its saved password in one place.
- **Config backup** — Export and import your full configuration
- **Encrypted cloud sync** — Synchronize connections, preferences, snippets and monitor/dashboard definitions across macOS, Windows and Linux using WebDAV or S3-compatible storage, with conflict review and optional credential sync. [Setup and recovery](docs/cloud-sync.md)

[Night Shift 工作台指南（简体中文）](docs/night-shift.md)

### ⌨️ Keyboard Shortcuts

`Mod` means Command on macOS and Control on Windows/Linux. `Ctrl` always means
physical Control, including on macOS. Application shortcuts run in the focused
R-Shell window and follow the focused area; dialogs and menus keep their own keys.

| Action | Default | Windows/Linux terminal alternative |
|--------|---------|------------------------------------|
| Toggle Connection Manager | `Mod+B` | `Ctrl+Shift+B` |
| Toggle File Browser | `Mod+J` | `Ctrl+Shift+J` |
| Toggle Monitor Panel | `Mod+Shift+M` | Same |
| Toggle Zen Mode | `Mod+Shift+Enter` | Same |
| Split terminal right | `Mod+Backslash` | `Ctrl+Shift+E` |
| Split terminal down | `Mod+Shift+Backslash` | Same |
| Focus terminal group | `Mod+1` – `Mod+9` | `Ctrl+Shift+1` – `Ctrl+Shift+9` |
| New session / close active tab | `Mod+N` / `Mod+W` | `Ctrl+Shift+N` / `Ctrl+Shift+W` |
| Next / previous tab | `Ctrl+Tab` / `Ctrl+Shift+Tab` | Same |
| Detach session to background | `Mod+Shift+H` | Same |
| Open Settings | `Mod+Comma` | `Ctrl+Shift+Comma` |
| Search in terminal | macOS `Cmd+F`; others `Ctrl+Shift+F` | Same |
| Clear terminal | macOS `Cmd+K`; others `Ctrl+Shift+K` | Same |
| Paste into terminal | `Mod+V` | Same; local terminal behavior |
| Find next / previous | `F3` / `Shift+F3` | Only while terminal search is open |

The terminal is **shell first**: unshifted Control/Alt combinations without
Command/Meta stay with the shell, except Tab combinations and explicit terminal
commands. For example, tmux still receives `Ctrl+B`; use the terminal alternative
to toggle the sidebar. macOS Command defaults work directly in the terminal.

Application commands can be remapped, disabled, or reset in **Settings → Keyboard**.
Local widget keys and system editing shortcuts retain their own behavior.
See the [keyboard shortcut guide](docs/keyboard-shortcuts.md) for all defaults,
contexts, conflict rules, and saved-binding migration.

### 🔧 Additional Features

- **Quick Commands** — Right-sidebar panel for saving and running reusable command snippets
- **VS Code-like layout** — Resizable left/right sidebars + bottom panel with 5 layout presets (Default, Minimal, Focus, Full Stack, Zen) and layout persistence
- **Remote Desktop** — Built-in RDP and VNC viewers. VNC supports keyboard, mouse, Latin-1 clipboard transfer, and canvas scaling. VNC uses an unencrypted RFB connection, so use an SSH tunnel when connecting over an untrusted network.
- **Launch at login** — Start R-Shell automatically when you sign in
- **Auto-update** — Check for updates with download progress and install-and-relaunch
- **Menu bar** — File, Edit, Tools, Connection menus with full keyboard shortcuts
- **Status bar** — Active connection name, protocol badge, connection status indicator

---

## 📦 Installation

R-Shell ships on two release lines:

| | **Stable** (recommended) | **Current** (evolution line) |
|---|---|---|
| Audience | Most users | Early adopters |
| Versions | `3.1.x`, `3.2.x`… | `3.0.0-current.1`, `-current.2`… |
| macOS | 10.13+, Apple Silicon & Intel | macOS 26+, Apple Silicon only |
| Content | Released features, bug fixes & security patches | All new features, promoted to stable every 4–6 weeks |
| Where | [`releases/latest`](https://github.com/GOODBOY008/r-shell/releases/latest) (marked "Latest") | [Current-channel prereleases](https://github.com/GOODBOY008/r-shell/releases/tag/current) |

### 🍺 Homebrew (macOS — Recommended)

Installs the **stable** line:

```bash
brew tap GOODBOY008/tap
brew install --cask r-shell
```

Use **Check for Updates** in R-Shell to review a release, download and install it, then restart when your sessions are finished. If your version still says Homebrew manages updates (including v3.7.2), run the command below once after the first self-updating release reaches the tap. You can keep using it for stable upgrades.

```bash
brew upgrade --cask r-shell
```

Homebrew tracks Stable independently of your in-app channel. [Pinning the cask](https://docs.brew.sh/FAQ#how-do-i-stop-certain-formulae-from-being-updated) only affects Homebrew. To stay on a specific version, also turn off automatic checks under **Settings → Advanced** and skip manual installs. Avoid running both installers at once.

### 📥 Download Releases (stable)

The [official downloads page](https://r-shell.pages.dev/download/) lists GitHub and Cloudflare R2 download links and a SHA-256 checksum for each installer.

Download from the [Releases](https://github.com/GOODBOY008/r-shell/releases) page:

| Platform | File |
|----------|------|
| macOS (Apple Silicon) | `r-shell_x.x.x_aarch64.dmg` |
| macOS (Intel) | `r-shell_x.x.x_x64.dmg` |
| Windows | `r-shell_x.x.x_x64-setup.exe` |
| Linux | `r-shell_x.x.x_amd64.AppImage` / `.deb` / `.rpm` |

Direct downloads update themselves in-app on the stable channel.

On Fedora, use `sudo dnf install` with the downloaded `.rpm` to install R-Shell with Fedora's WebKitGTK.

The Linux AppImage includes software based in part on the work of the FreeType Team.

On macOS 15 or later, choose **Allow** when macOS asks for Local Network access while connecting to a LAN server or local virtual machine. RDP retries the initial TCP connection for up to 30 seconds after a macOS **“No route to host”** error, so accepting the prompt can continue the same connection. A waiting notice offers **Cancel**; closing the tab also cancels the pending connection. Password and certificate failures are not retried by this permission recovery.

If the server remains unreachable, check **System Settings → Privacy & Security → Local Network → r-shell**, then try **Connect** again. Also check that the VM/server is running and the address, VPN, and route are correct: “No route to host” alone does not prove a permission denial. A development build launched from Terminal can have different access from the installed app; see [Apple's Local Network privacy documentation](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy).

macOS builds use free **ad hoc signing** for the complete app bundle. Building and distributing these packages does not require an Apple Developer account or paid certificate. macOS may still require you to approve opening the downloaded app in Privacy & Security, and Local Network permission may need to be granted again after an update. See [Tauri ad hoc signing](https://v2.tauri.app/distribute/sign/macos/#ad-hoc-signing).

### 🧪 Current channel (pre-release)

The evolution line carries all new features and requires **macOS 26 or later on Apple Silicon**; Windows and Linux builds follow the same version numbers.

- Get it from the [current-channel release page](https://github.com/GOODBOY008/r-shell/releases/tag/current), or
- from `3.0.0-current.1` onward, switch in-app: **Settings → Advanced → Update Channel → Current** (offered only on eligible machines).

Switching back to **Stable** waits for a newer stable release. R-Shell only installs higher versions. To return immediately, quit R-Shell and install the stable DMG manually.

---

## 🛠 Tech Stack

### Backend
- **Tauri 2** — Native desktop framework using the OS webview (no bundled Chromium)
- **Rust** — SSH, file transfer, remote desktop, and monitoring
- **russh / russh-sftp** — Pure Rust SSH & SFTP implementation
- **suppaftp** — FTP/FTPS client
- **tokio** — Async runtime with minimal overhead
- **tokio-tungstenite** — WebSocket server for PTY streaming
- **sysinfo** — System stats collection

### Frontend
- **React 19** + **TypeScript** — Type-safe modern React
- **Tailwind CSS** — Utility-first styling
- **Radix UI / shadcn/ui** — 45+ accessible component primitives
- **xterm.js 6** — Terminal emulation with WebGL, search, web-links, fit, and overlay addons
- **CodeMirror 6** — Embedded code editor with syntax highlighting
- **Recharts** — Data visualization for monitoring
- **i18next** — Internationalization (English, Simplified Chinese, Polish, Brazilian Portuguese, Arabic)
- **Lucide Icons** — Icon set

---

## 🤝 Contributing

We welcome contributions! This project is an experiment in AI-assisted development.

**Quick Links:**
- [Contributing Guidelines](CONTRIBUTING.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)

### How to Contribute

1. Fork the repo
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit (`git commit -m 'feat: add amazing feature'`)
4. Push (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Areas We Need Help

- 🐛 Bug fixes and issue reports
- 📝 Documentation improvements
- ✨ Feature enhancements
- 🧪 Test coverage
- 🌐 Internationalization (i18n)
- 🎨 UI/UX improvements

---

## 📄 License

MIT — see [LICENSE](LICENSE).

## 💬 Community

- [Issues](https://github.com/GOODBOY008/r-shell/issues) — Search existing reports, then [report a bug or request a feature](https://github.com/GOODBOY008/r-shell/issues/new/choose).
- [Discussions](https://github.com/GOODBOY008/r-shell/discussions) — Ask for help in [Q&A](https://github.com/GOODBOY008/r-shell/discussions/categories/q-a) or talk through a proposal in [Ideas](https://github.com/GOODBOY008/r-shell/discussions/categories/ideas).
- [Pull Requests](https://github.com/GOODBOY008/r-shell/pulls)

## 🙏 Acknowledgments

- [shadcn/ui](https://ui.shadcn.com/) — UI components
- [Figma Make](https://www.figma.com/make/) — Design generation
- [Lucide](https://lucide.dev/) — Icons
- [GitHub Copilot](https://github.com/features/copilot) — AI pair programming

---

<div align="center">

**Made with ❤️ and 🤖 AI**

If you like this project, please give it a ⭐!

</div>
