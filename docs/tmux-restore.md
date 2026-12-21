# Restore an SSH terminal with tmux

Open a saved SSH connection, choose **Advanced**, turn on **Automatically restore tmux** and save. The setting is off by default and applies the next time R-Shell opens a fresh SSH terminal. You can also turn it on while creating a connection with **Save as persistent connection** enabled.

R-Shell restores tmux after SSH authentication. If the destination or a jump host requires [manual login](ssh-authentication.md#automatic-login), choose **Connect** in the tab to sign in first.

The remote host needs `sh` and a version of `tmux` that supports `new-session -A`. Both must be available to SSH commands. If the availability check fails, R-Shell opens the usual shell. A failed tmux launch falls back to a login shell. The switch is unavailable for **Terminal only** gateways and one-off logins.

## What persists

- The first login creates a remote session named `rshell-` followed by a generated identifier. Reconnects and restored tabs attach to that same session while it exists. If the server has restarted or the session ended, tmux creates a fresh session.
- Duplicate tabs for the same saved connection share the session, including typed commands and the active window. Broadcast input prevents selecting two tabs for the same managed tmux session. If a server refuses the launch after a successful probe, the dialog may still treat those tabs as shared. Save a separate connection for independent work.
- Close the tab or detach with the default tmux shortcut **Ctrl+B**, then **D**, to leave the remote session running. Exiting the last shell in tmux ends the session. Server policies can also end sessions after logout.
- Disabling the setting leaves the remote session intact. Turning it back on for the same saved connection resumes it. Use `tmux ls` on the server to list sessions.

The setting and generated identifier stay on this device. Changing the host, port, account, jump hosts or proxy requires a new opt-in. Confirm the switch after editing the route. Saving a different route forgets the previous session identifier on this device. Backups and cloud sync do not carry this preference.

R-Shell requests tmux directly when opening a fresh SSH terminal. A reattached live terminal keeps its existing process. R-Shell skips its directory-tracking startup commands inside tmux so an existing pane receives only your input.
