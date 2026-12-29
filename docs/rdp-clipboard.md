# RDP clipboard sharing

Enable **Share Clipboard** in an RDP profile and reconnect. Use **Ctrl+C** and **Ctrl+V** inside Windows and the usual shortcuts in local applications. On a Mac, Command still maps to the Windows key inside the session.

| Local platform | Text and images | Files and folders |
| --- | --- | --- |
| macOS | Both directions | Both directions using Finder |
| Windows | Both directions | Both directions using Explorer and OLE |
| Linux | Both directions on X11, XWayland or supported Wayland compositors | Unavailable |

Only enable this for a trusted server. While sharing is active, the server can request copied data and replace the local clipboard. Switching to another app keeps the clipboard connected so you can paste there. Switching R-Shell tabs changes which session can share. Let a file transfer finish before switching tabs or disconnecting.

On macOS, paste remote files with Finder. The native backend creates temporary sparse files and fetches their contents when Finder performs a coordinated read. Apps that read those files directly without coordination can see incomplete data. The server must provide file sizes. A server policy can block some formats or disable redirection entirely without affecting the desktop.

## Implementation plan

1. **Gate access per connection.** Store the opt-in on this device. Default new and older profiles to off and discard imported grants. Pass the choice through the shared desktop connection request. Register CLIPRDR alongside display control on every enabled handshake attempt.
2. **Separate negotiation from clipboard access.** Respond to Monitor Ready with capabilities and an empty format list. Wait for the server's acknowledgement before registering the session for native access. This keeps a silent or rejecting server from starting an OS clipboard monitor.
3. **Give one view ownership.** The embedded viewer reports the active connection and a unique owner ID. Native windows report focus through Tauri. Only the selected, negotiated session gets a bridge. Keep AppKit and Windows clipboard operations on the main event loop and open Linux clipboard services off the GUI thread. Revoke the old offer and release the bridge on a change of ownership or session shutdown.
4. **Route data through the session loop.** IronRDP handles CLIPRDR framing, format negotiation, delayed rendering and file locking. The session forwards native backend messages, drives timeouts and assigns file stream IDs that survive changes of view. Text, image data and file bytes stay out of the frame WebSocket. VNC keeps its existing clipboard path.

## Verification

Run `pnpm test`, `pnpm i18n:check` and `pnpm build`. In `src-tauri`, run `cargo test --lib`. The protocol tests use a simulated peer and exercise Unicode, delayed rendering, file descriptors, range requests, stale replies and restricted servers. To exercise the Linux backend with xclip installed, run the following on a private X display. It replaces that display's clipboard.

```sh
env -u WAYLAND_SOCKET WAYLAND_DISPLAY=/nonexistent xvfb-run -a cargo test --lib x11_native_clipboard -- --ignored
```

For a live Windows host, check both the embedded tab and the native window where available.

- With sharing off, copy on each side and confirm the other side keeps its own clipboard. Repeat with sharing on and clipboard redirection disabled by server policy.
- Enable sharing on a permitted host. Copy multiline Unicode text and a screenshot in each direction, then resize the remote desktop and repeat.
- On macOS or Windows, copy a nested folder containing an empty file and a multi-megabyte file in both directions. Compare sizes and SHA-256 hashes after each paste.
- Switch between two RDP connections. Confirm a background session cannot replace the clipboard. Disconnect and reconnect, then check that the new session can copy again.
