# SSH authentication and menu gateways

Choose the authentication method for each server in the route. A jump host can ask
for a code even when the final server accepts a key alone. Check the username,
host and port shown above each challenge before entering a response.

| What the server expects | Connection settings |
| --- | --- |
| The server supplies every question, including the password or one-time code | Choose **Keyboard Interactive**. R-Shell starts with the server's questions and does not offer a previously saved password. |
| A password followed by a code | Choose **Password** and configure the password or a [shared credential](shared-credentials.md). |
| A key followed by a code | Select the key or agent as usual. After the server accepts the key, R-Shell prompts for the next factor if the server offers keyboard-interactive. |

## Answering in the terminal tab

The tab identifies both the current account and the final target. Check the
fingerprint with your administrator before accepting a changed host key.
Switching tabs leaves the prompt with its owner. Closing the tab cancels login.

A challenge can contain multiple questions or just instructions. Respond in the
order shown. **Continue** sends the answers, including any fields left empty.
**Cancel** stops the login. R-Shell does not save challenge answers. Each round
allows up to three minutes for input, with a maximum of four rounds. The
connection timeout applies to the server's reply separately.

If the server rejects an answer and still offers another attempt, choose
**Verify again** to request it. This may send another code. R-Shell allows
up to two such retries within the round limit. The server can also ask a new
question as part of the same login. Answer it in the same tab.

When two targets share a jump account, **Go to verification** takes you to
the tab already signing in. Return to the other tab and choose **Connect**
when you are ready. Waiting tabs never submit answers or start a queued login.

If a downstream connection breaks, **Reconnect** can reuse the authenticated
jump hosts for up to three minutes in the same tab. A disconnected gateway,
expired session or changed configuration may require a fresh sign-in. If a
saved credential cannot be read, use **Repair credentials** and update the
affected entry or shared account before connecting.

## Connecting to a menu

To use a gateway's own asset menu, save the gateway itself as an SSH connection
and enable **Advanced → Terminal only**. Each tab signs in separately. R-Shell
skips shell detection, system monitoring and file browsing. Connections in this
mode cannot be used as dashboard sources. Reconnect to apply a changed setting.

For a tunnel, save the destination as your connection and configure the gateway
under **SSH Tunnel (Jump Host)**. The destination controls the shell and file
browser. Leave **Terminal only** off for a regular shell, including one with MFA.

## Automatic login

Use **Automatic login** on the destination and each jump host. Choose
**Manual only** on the gateway if a password or key can trigger a text
message or phone approval. The server may send it as soon as the first
factor arrives, before R-Shell sees an interactive question.

| Setting | What happens in the background |
| --- | --- |
| Default | Terminal-only SSH connections and keyboard-interactive endpoints wait for you. Ordinary SSH connections can sign in automatically. |
| Automatic | R-Shell may use configured, unattended authentication. A known keyboard-interactive step still requires you to start login. |
| Manual only | Workspace restore, reconnection, dashboards and extra transfer sessions cannot start a login anywhere along this route. |

One manual step protects the entire route. Disabling workspace restore or
automatic reconnection in Settings still takes precedence. A manual tab waits
for **Connect** even when you switch to it. After authentication has started,
an interrupted exchange requires a new user action.

A dashboard can borrow an eligible, fully authenticated connection. If none
matches, retry the dashboard to sign in through a terminal tab. After login,
the dashboard checks for a matching connection again. Integrated file browsing
uses the terminal's connection. A manual or interactive route uses a single
transport for transfers. Standalone SFTP cannot answer an SSH challenge.

[Cloud sync and backups](cloud-sync.md#included-configuration) carry explicit
login settings. Challenges, answers, pending retries and live connections
stay on this device. Other devices can independently sign in.
