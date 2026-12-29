# Web connections

Save a management page in the same folder as its SSH or remote desktop
connection. A Web connection is independent, so it also works for devices
that have no shell access.

1. Choose **New Connection** and set **Protocol** to **Web**.
2. Enter a name such as **Proxmox VE** and a full address such as
   `https://pve1.lan:8006/`. Check the destination displayed under the URL.
3. Choose a folder. You can add tags, notes and a favorite star.
4. Choose **Save** or **Save and open**. Double-click a saved entry to open it
   again. The context menu also lets you copy the full URL.

R-Shell passes the address to your default browser, including any path, query
and fragment. The browser handles certificates, cookies, sign-in and MFA. Use
HTTPS whenever possible. The site must be reachable from the browser. Opening
it does not start an SSH tunnel, use a saved proxy or create a terminal tab.
A recent entry means the browser accepted the request. It cannot tell you
whether the page loaded or you signed in.

## Opening an imported or synced address

Import, sync and session restore never open a site automatically. When you
open an unfamiliar address, check the full URL before continuing. Your browser
may already be signed in. You can approve one visit or remember this exact
address on this device. Changing even the path or fragment requires a fresh
approval unless you entered the new URL yourself.

Use permanent HTTP or HTTPS addresses. Keep credentials, signed links and
tokens out of URLs. R-Shell rejects embedded usernames and passwords and common
token parameters, but cannot identify every secret. URLs are included in
plain backups and [cloud sync](cloud-sync.md) even with password transfer off.
The connection tree and recent list show only the site's origin. Use a
version of R-Shell that supports format v4 on all devices before syncing Web
connections.
