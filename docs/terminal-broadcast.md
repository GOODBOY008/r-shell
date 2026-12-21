# Broadcast input

1. Choose **Broadcast input** (the radio tower on the top toolbar). Check the
   connected terminals you want to reach. Groups follow the visible split
   order, including splits added on the left or above. SSH targets show the
   account, host and port used at login.
2. Type or paste text. Enable **Append Enter after pasting** to submit the
   last line. The default leaves off this final Enter.
3. Choose **Review targets**. Check the terminal names, endpoints, exact
   text and Enter setting. Use **Back** to edit, **Esc** to discard, or
   **Confirm and send** to send once. A new broadcast starts empty.

Each terminal receives a normal xterm paste. Newlines appear as ↵ during
review and can run commands immediately, depending on the receiving program.
The dialog rejects tabs, other control characters and bidirectional control
marks. Check the current program and prompt in each terminal before sending.
If tabs share an R-Shell managed tmux session, select just one. The dialog
marks duplicate targets and blocks review until you deselect the extras.
Sessions attached manually inside a shell cannot be detected.

Only connected, writable terminal tabs in this window are eligible. If a
selected tab closes, disconnects or replaces its PTY before the final check,
the entire selection must be made again. The app does not reconnect targets.
Delivery is independent once it starts. A successful send means the terminal
input path accepted the text. Check the output for command results. If a
write fails, inspect the reported tabs before retrying.

The dialog keeps drafts in memory and never mirrors normal keystrokes. Avoid
broadcasting secrets. Remote echoes, session logs and shell history can
retain text after delivery.
