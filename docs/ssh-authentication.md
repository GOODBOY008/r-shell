# SSH authentication and menu gateways

Choose the authentication method for each server in the route. A jump host can ask
for a code even when the final server accepts a key alone. Check the username,
host and port shown above each challenge before entering a response.

| What the server expects | Connection settings |
| --- | --- |
| The server supplies every question, including the password or one-time code | Choose **Keyboard Interactive**. R-Shell starts with the server's questions and does not offer a previously saved password. |
| A password followed by a code | Choose **Password** and configure the password or a [shared credential](shared-credentials.md). |
| A key followed by a code | Select the key or agent as usual. After the server accepts the key, R-Shell prompts for the next factor if the server offers keyboard-interactive. |

A challenge can contain multiple questions or just instructions. Respond in the
order shown. **Continue** sends the answers, including any fields left empty.
**Cancel** stops the login. R-Shell does not save challenge answers. Each round
allows up to three minutes for input, with a maximum of four rounds. The
connection timeout applies to the server's reply separately.

A rejected answer is not automatically the end of the login. When the server
keeps the interactive method open, the dialog reports that the code was
incorrect and lets you type another one — at most three submissions per login,
and only when you submit, so a gateway never sends a code on its own. When the
server closes the login instead, R-Shell says so and asks you to reconnect: the
tab keeps its **Connect** action, and reconnecting starts a fresh login, which
can request a new one-time code.

## Connecting to a menu

To use a gateway's own asset menu, save the gateway itself as an SSH connection
and enable **Advanced → Terminal only**. Each tab signs in separately. R-Shell
skips shell detection, system monitoring and file browsing. Connections in this
mode cannot be used as dashboard sources. Reconnect to apply a changed setting.

For a tunnel, save the destination as your connection and configure the gateway
under **SSH Tunnel (Jump Host)**. The destination controls the shell and file
browser. Leave **Terminal only** off for a regular shell, including one with MFA.

## Restoring a workspace

Background logins cannot open authentication dialogs. A session that needs user
input waits for you to select **Connect**. For dashboards, retry the connection
manually. Standalone SFTP and extra transfer connections cannot answer interactive
challenges. For a regular SSH server with MFA, use the file browser in the
authenticated terminal tab.
