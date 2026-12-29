# Shared credentials

A credential belongs to a set of logins that rotate together. Two machines with
a local user named `admin` may need separate credentials. The same directory
account can be used across folders, protocols and hosts.

## Move existing connections

1. Open **Settings → Security → Shared credentials** or use the key button
   in the connection manager. Select **New credential**.
2. Choose a saved connection as the password source, or enter a new password.
   Give it a recognizable name such as *Production domain*. Account entries
   have a username and an optional RDP domain. Password-only entries fit
   standard VNC and sudo. Notes are for context, never for secrets.
3. Save the entry. When copying from an existing connection, the next view
   preselects that connection. Creating the entry alone changes no connection.
4. In **Link connections**, search for a host, folder, protocol or account.
   Select matching logins or check individual uses. Verify the host, port,
   domain, username and role. A username match says nothing about the password.
5. Review the selection and confirm once. Only the selected uses lose their
   individual passwords or previous links. A single storage write applies
   the set. A changed or missing target cancels the batch.

For a new connection, choose an entry under **Authentication**. The key
button opens the manager. The plus button saves a manually entered credential
for reuse. You can keep using individual passwords or choose **Ask every
time** for the main login. An intentionally empty SSH password and a request
to prompt are different choices.

| Where the credential is used | What to select |
| --- | --- |
| SSH, SFTP, FTP/FTPS, RDP password login | Account. Only RDP uses its domain field. |
| Standard VNC login | Password only |
| VNC → [macOS Screen Sharing](macos-screen-sharing.md) | Username and password for an authorized Mac account |
| SSH and VNC proxy | Separate account for the proxy |
| SSH and SFTP tunnels and jump hosts | Account for each password-authenticated hop |
| Terminal sudo action | Explicit account or password-only entry. Only the password is sent. |
| SSH private key authentication | Existing SSH keys manager and its unlock settings |

**macOS Screen Sharing** defaults to **Ask every time**. Enter the Mac account's
short name and supply the password when you connect. If your organization allows
password storage, choose **Enter manually** to save it with one connection or
link a **Username and password** entry to reuse it. The username and password
must each be 1–63 UTF-8 bytes and contain no NUL characters.

## Rotate or split an account

Select a credential to inspect its linked uses. One connection can appear
more than once, for example for login and sudo. **Edit credential** shows the
affected list before saving. After changing the password on the server or
in the directory, enter the new password once in R-Shell. The next login or
reconnect reads it. Existing sessions stay open. R-Shell never changes the
remote account password. The terminal reads a sudo credential only when
you explicitly send it.

For a rolling migration, create a second entry and link just the upgraded
hosts. Move later batches as their passwords change. To make an exception,
edit that connection and switch the affected field to another entry or manual
input. To delete an entry, first remove or replace every reference, including
profile links and folder defaults.

A folder's **Default credential** preselects an entry when creating a compatible
connection from that folder on this device. You can clear the suggestion before
saving. Moving an existing connection keeps its login. Subfolders do not
inherit defaults. Folder preferences stay on the device.

## Storage and transfer

Entries have stable IDs. A linked login stores the reference and display
metadata with the connection. Its password is stored once using the existing
machine key and credential encryption. The app opens it transiently for the
authentication request. Names, domains and notes are metadata and should be
treated as visible to local users with access to the configuration.

- Plain exports use the current usernames and RDP domains while omitting
  passwords, reusable entries and their live IDs. A receiving
  device asks for a missing primary password. Choose a new account or enter
  missing proxy and jump-host passwords manually.
- Select **Include passwords and other credentials** for a passphrase-encrypted
  backup. The backup includes the full credential collection. Import creates
  new IDs, reconnects all imported references to them and seals passwords
  with the destination's machine key. Existing local entries survive, even
  when names match.
- [Cloud sync](cloud-sync.md) has a separate, opt-in credential setting.
  The first use of shared credentials or prompt requirements can require
  a reviewed format upgrade. Update all clients before approving it.
  Passwords stay hidden in conflict reviews.
- If a credential is missing, locked or incompatible, repair the link in
  the connection editor. Unattended attempts stop rather than retrying with
  a previous inline password.
