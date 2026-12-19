# SSH session logs

Recording is off by default. Open **Settings → Terminal → SSH session logs**,
turn on **Record SSH terminal output**, choose the limits, and select
**Save Settings**. Recording starts with the next output from each open SSH
terminal. The setting also applies to new and restored SSH terminals on this
device. R-Shell keeps the preference and files out of cloud sync and connection
exports.

**Logs are unencrypted.** The recorder receives the SSH terminal's output and
error streams. Keystrokes, paste events, SSH authentication exchanges, file
transfers, and background monitoring use separate paths. Commands echoed by the
server, passwords printed by a program, and other sensitive output can appear in
the files. Turn recording off and save before working with sensitive data. Local
shells, Telnet, raw TCP, serial, RDP, and VNC sessions are excluded.

## Finding and reading logs

Select **Open log folder** next to the location shown in Settings. R-Shell
uses the `ssh-sessions` subdirectory of its application log folder. The usual
locations are listed below.

| Platform | Folder |
| --- | --- |
| macOS | `~/Library/Logs/com.aiden.r-shell/ssh-sessions` |
| Windows | `%LOCALAPPDATA%\com.aiden.r-shell\logs\ssh-sessions` |
| Linux | `$XDG_DATA_HOME/com.aiden.r-shell/logs/ssh-sessions` or `~/.local/share/com.aiden.r-shell/logs/ssh-sessions` |

Files are named `ssh-<sequence>-<session>.log`. The sequence sorts files by
creation order. The random session identifier stays the same when a terminal
reattaches to its SSH channel. Reconnecting with a new channel starts a separate
log. Open files in a text editor. Raw server output may contain terminal control
sequences, carriage returns, or binary data. A character can span two files.

## Rotation and cleanup

The defaults are **5 MiB per file** and **10 files across all SSH sessions**.
You can set 1–100 MiB and 1–50 files. When a file fills, the next bytes go to
a new file. The oldest files are removed first, including files from previous
launches. If the number of open sessions exceeds the file count, one session's
output may displace another session's file.

Saving a smaller count while recording removes excess files immediately.
R-Shell also checks the count when it starts with recording enabled. Changing
the size applies to new files. Turning recording off or resetting settings
keeps existing files. To delete them, turn recording off, save, and remove the
files in the log folder.

If R-Shell cannot save your request to turn recording off, it stops recording
for the current run and reports the error. Retry the save before restarting.
The previous setting may still be enabled on disk.

Recording runs in the background. If the writer falls behind, R-Shell warns
that some output was skipped. If storage fails, recording pauses while the
terminal stays connected. Check folder permissions and free disk space, then
toggle recording off and back on and save to retry. An abrupt exit may lose
pending output.
