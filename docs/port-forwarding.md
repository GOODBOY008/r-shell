# TCP port forwarding

Open **Port Forwarding** in a connected SSH tab and choose **New rule**.
Use a temporary rule for this session, or save a rule with the SSH connection.
You can also configure saved rules in the connection editor before signing in.

| Rule | Where the listener runs | Where the destination is reached |
| --- | --- | --- |
| Local (`-L`) | This computer | From the SSH server |
| Remote (`-R`) | The SSH server | From this computer |
| Dynamic (`-D`) | This computer | From the SSH server, using the destination requested by each SOCKS4/5 client |

Keep the default `127.0.0.1` binding for access from the listening machine only.
Other bindings may expose the service to other computers. With remote forwarding,
the SSH server’s `GatewayPorts` policy can change the address it listens on.

Select **Start** to run a saved rule. **Start on connect** is optional and off
by default. A saved rule can run in one tab at a time. **All running** shows
the owning sessions. Closing the owner stops its listeners and active streams.
Manually stopping a listener leaves the next-login preference unchanged.

## Read run details

Expand **Run details** on a rule to see the totals for its current run.
The client is the application that connected to the listener, even when the
listener runs on the remote SSH server.

- **Sent to destination** counts payload bytes written toward the target.
- **Received by client** counts payload bytes written back toward the client.
- **Uptime** shows how long the listener has been listening, in hours, minutes,
  and seconds. It includes idle time.
- **Recent errors** lists up to five timestamped errors, newest first.

Totals include all streams in the run, including closed ones. They exclude
SSH framing and SOCKS negotiation. Hover over a traffic value for the byte
count. Collapsing the details pauses display updates. The listener keeps
counting. Restarting a rule starts fresh counters and error history.

A listening rule can report a destination error and still accept new clients.
Check that the destination is reachable from the side shown in the table.
If a local port is in use, choose another port or stop the conflicting listener.
For **Remote release unconfirmed**, the server has yet to confirm that the
port is free. Use **Retry stop** before trying to reuse the port.
