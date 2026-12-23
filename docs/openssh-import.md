# OpenSSH configuration import

The connection sidebar provides **Import OpenSSH configuration** separately from
R-Shell JSON backup import. Import creates editable R-Shell connections and keeps
private keys as local file references. It does not establish a live link that
automatically changes saved connections when the source file changes.

## Import and reimport

1. Open the sidebar import action. The source defaults to `~/.ssh/config`; a file
   picker and path field allow another source. New connections use the currently
   selected folder unless another destination is chosen.
2. Preview the source, search hosts, and expand rows to inspect authentication,
   the complete jump chain, compatibility diagnostics, and field differences.
   Only new hosts without diagnostics are initially selected.
3. Select hosts and review conflicts. Import writes the resulting connection
   array once and refreshes the sidebar. A target includes its resolved jump
   hosts even when the jump hosts are not selected as separate connections.

A binding consists of the canonical source path and the literal `Host` alias.
Connections sharing an IP address remain distinct. Reimport compares the last
source snapshot, the saved connection, and the new source. Source-only changes
are applied; conflicts retain the local value unless **Use source value** is
selected for that field. Ordered jump chains are compared as one field.

Updates preserve the saved ID, name, folder, notes, favorite state, ordering,
and locally stored credentials. Existing jump credentials are retained for
matching endpoints. A removed source alias never deletes a connection. Duplicating
a saved connection clears its source binding. Cancelling, a parse failure, or
corrupt connection storage leaves saved connections intact. If local connections
change while the preview is open, the dialog refreshes the comparison and asks
the user to select again before committing.

## Configuration semantics

The Rust parser reads regular configuration files and reports filename, line,
option, and reason for diagnostics. Diagnostic codes and interpolation values
are translated into the selected application language, including source-wide
and file-access errors. Preview does not start SSH, execute a shell,
read private keys, or connect to a server. The selected source and its Includes
are evaluated as a user configuration; `/etc/ssh/ssh_config` is not implicitly
merged into it.

| Configuration | Import behavior |
| --- | --- |
| `Host` | Each explicit alias becomes a candidate. Multiple aliases on one line are supported. Wildcards and negations affect matching without generating wildcard connections. |
| Ordinary options | The first applicable value wins. Missing hostname uses the alias, missing user uses the local username, and missing port uses 22. |
| `Include` | Multiple files, lexical glob order, nested includes, and conditional scope are supported. Relative paths are anchored to `~/.ssh`. Host-dependent tokens use values obtained before that Include. Cycles are rejected. |
| `IdentityFile` | Paths accumulate in declaration order. An explicit list replaces automatic default-key discovery. `none` contributes no file and suppresses default-key discovery when used alone. |
| `IdentityAgent` | Uses the default Unix socket or Windows OpenSSH named pipe when unset. Explicit sockets, environment selectors, and `none` are supported. |
| `IdentitiesOnly` | Restricts agent offers to configured/default identities. The agent may still sign for a configured public identity. |
| `StrictHostKeyChecking yes` | Each target or jump host with this setting requires a matching key in the user's `~/.ssh/known_hosts`. Entries marked `@revoked` for that endpoint are rejected. Connections cannot add or replace the key. Other explicit values remain unsupported. |
| `ProxyJump` | Supports aliases, explicit users and ports, SSH URIs with percent-encoded usernames, bracketed IPv6, comma-separated chains, and a first hop's own route. Every hop resolves its own user and identity settings. |
| `ProxyCommand` | A literal `ssh [options] <alias> -W %h:%p` becomes one jump host. The gateway resolves its own host, port, user, identities and upstream route. See [Gateway address selection](#gateway-address-selection). |
| `AddressFamily` | The locally dialed jump host honors `any`, `inet` and `inet6`. An explicit `-4` or `-6` overrides the gateway’s setting. |
| Connection options | Maps `ConnectTimeout`, `Compression`, `ServerAliveInterval`, and `ServerAliveCountMax`. An omitted timeout uses the application setting. |

Paths support `~`, named Unix users, `${VARIABLE}`, and the applicable OpenSSH
tokens. `%C` follows the delimited SHA-1 connection hash in the current OpenSSH
specification. Windows cannot expand `%i` or another account's `~username`; such
entries receive blocking diagnostics instead of a guessed path. A source with
only host-dependent Includes and no discoverable explicit aliases cannot supply
a host inventory.

`Match` prevents importing the source because its complete effect cannot be
determined. `ProxyCommand` values other than the `ssh ... -W %h:%p` forwarding
form, custom host-key verification, unsupported authentication providers, and
other connection semantics that cannot be preserved block affected hosts.
Commands, agent forwarding, port forwarding,
connection multiplexing, and other ignored options produce notices and prevent
automatic selection. Endpoints without an explicit host-key requirement follow
the application setting and use the shared OpenSSH `known_hosts` file.

Preview is bounded to 4 MiB of distinct configuration files, 16 nested files,
4,096 explicit aliases, and eight jump hosts. Included syntax trees are shared;
alias discovery visits each file once. A separate 64 MiB work budget charges
file references and parsed/evaluated directives by their structure and text size
across all aliases and routes. Exceeding that budget aborts the entire preview
with a localized source-location error; it never imports partial results.
Unsupported or invalid values are
diagnosed rather than silently converted. The reference semantics are documented
in the [OpenSSH configuration manual](https://man.openbsd.org/ssh_config).

## Gateway address selection

```sshconfig
Host gateway
    HostName bastion.example.org
    User ops

Host production
    HostName app.internal
    ProxyCommand ssh -6 gateway -W %h:%p
```

Here **IPv6 only** applies to the TCP connection from R-Shell to
`bastion.example.org`. The gateway still resolves `app.internal` on its network.
The [OpenSSH flags](https://man.openbsd.org/ssh.1#DESCRIPTION) map to the
first jump host's **IP version** in the connection editor.

| SSH option | IP version | Connection behavior |
| --- | --- | --- |
| Omitted or `AddressFamily any` | Automatic | Keep the system resolver's address order. |
| `-4` or `AddressFamily inet` | IPv4 only | Try only IPv4 addresses for the gateway. |
| `-6` or `AddressFamily inet6` | IPv6 only | Try only IPv6 addresses for the gateway. |

For both `ProxyJump` and `ProxyCommand`, the first matching
[`AddressFamily`](https://man.openbsd.org/ssh_config#AddressFamily) for each
gateway wins, including values from `Include` files and wildcard blocks. An
explicit `any` keeps a later wildcard from setting a restriction. A restricted
alias can serve as the first jump even when its standalone entry is blocked.
R-Shell cannot store this restriction on a destination itself.

Preview shows the selected restriction without querying DNS. At connection
time, DNS lookup and all matching TCP attempts share the original timeout.
If no matching address works, the connection fails. Host-key verification
continues to use the gateway hostname and port.

Preview blocks conflicting IP literals and restrictions on a gateway reached
through another hop. SSH [direct-tcpip](https://datatracker.ietf.org/doc/html/rfc4254#section-7.2)
has no address family field for the upstream server. If you move a restricted
gateway later in the chain, move it back or select **Automatic** before saving.
Backups and cloud sync preserve explicit choices using [format v7](cloud-sync.md).

The importer accepts `-W %h:%p` before or after a literal gateway, with
optional `-p`, `-l`, `-q`, `-T`, `-v` and one address family. The first
specified port and login name win, including a login in `user@gateway`.
Duplicate `-W`, conflicting families, shell substitutions, extra commands and
unrecognized options block import. Only `ProxyCommand none` disables the
command. In `ssh none -W %h:%p`, `none` is a gateway alias.

## Authentication and connection lifecycle

`authMethod: 'auto'`, `identityFiles`, `identityAgent`, `identitiesOnly`, and
ordered `jumpHosts` are shared by saved connections, the editor, and SSH/SFTP
request builders. Existing single-key and `tunnel*` fields are adapted when the
new structures are absent; startup does not rewrite connection models in bulk.

Terminals, commands, standalone SFTP, remote editing, and additional parallel
transfer sessions use the same transport and authentication routines. Each
`direct-tcpip` link retains its upstream session. Each hop authenticates and
checks its own host key. A changed-key confirmation applies only to the named
endpoint and is cleared after the attempt.

R-Shell groups files and agent keys by public identity. Ready identities
get a turn before local unlock prompts. Additional RSA signature attempts
wait until after those prompts. An accepted first factor ends the search,
including when a server requests a second factor. To restrict a large agent
to the right key, specify its public file and set `IdentitiesOnly yes`.

Each hop uses its own server's signature list. With the
[OpenSSH per-user extension](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL),
the first authentication response can narrow that list. If it excludes the
first choice, R-Shell can immediately offer the same key with a compatible
signature. A server without an advertisement retains the existing SHA-2
and legacy compatibility options. R-Shell never redials to reset an
authentication limit.

When both RSA SHA-2 signatures are available, files and managed keys prefer
`rsa-sha2-512`. Agents default to `rsa-sha2-256`, following
[AsyncSSH](https://github.com/ronf/asyncssh/blob/develop/asyncssh/agent.py)
and [Go SSH](https://github.com/golang/crypto/blob/master/ssh/common.go).
For an agent that requires SHA-512, turn on **Prefer SHA-512 for RSA agent
signatures** in the target or jump host's automatic authentication settings.
This preference stays on the device during cloud sync. A refusal retires
that signer for this key. Other allowed agents or a local file can still
sign, without asking the same agent for a second approval.

Encrypted OpenSSH and PEM keys return a structured
`auth_required` result identifying the attempt, endpoint, key path, key digest,
and reason.
The UI offers unlock, skip, and cancel. Wrong passphrases can be retried; skipping
applies only to the requested endpoint and identity.

`IdentityAgent none` turns off agent discovery. If the server rejects all
offered keys, the error lists the paths of rejected file identities, including
keys unlocked during login. Setting both `IdentityAgent none` and
`IdentityFile none` leaves no SSH identities available for automatic login.

By default, unlock replies stay in the current attempt, session, and its
transfers. Select **Remember passphrase on this device** to reuse a passphrase
across connections and restarts. R-Shell saves it after the key decrypts and the
connection succeeds. An SSH agent can still sign for the same key. R-Shell
matches the saved passphrase to the exact key file contents, so replacing or
re-encrypting the key requires a new unlock. Use **Settings → Security → Saved
SSH key passphrases** to forget a passphrase for every connection using that key.
The unlock dialog offers to remember it when local credential saving is enabled.

Cancelling or superseding an attempt closes its dialog and prevents
late replies from restarting it. The native pending slot remains reserved until
cleanup finishes, including completion of native cancellation before the same
connection ID is reused. Waiting for a busy connection map does not block
cancellation or registration of other attempts. Restore budgets include target
dialing and authentication plus each hop's dialing, authentication, and tunnel
channel setup. Hop timeouts inherit from the next hop or target, including the
application setting when no target override exists. The overall startup deadline
includes all eager routes and the PTY-ready pacing between
them; preparation has a separate bounded deadline. Automatic restore and
reconnect leave a host requiring a decision pending; the explicit Connect
action opens the unlock dialog.

R-Shell encrypts remembered passphrases with its device-local credential master
key and stores them separately from saved connections and source snapshots.
Connection exports omit remembered passphrases and strip profile credentials,
including nested jump credentials.

## Validation

```sh
pnpm test
pnpm build
pnpm lint
pnpm i18n:check
cargo test --manifest-path src-tauri/Cargo.toml --lib

# Actual backend on the host, disposable OpenSSH servers, isolated local agent
bash scripts/test-ssh-import.sh

# Actual Linux backend and native Linux agent inside Docker
# Run pnpm build first if dist/ is absent.
bash scripts/test-ssh-import.sh --linux
```

The integration script creates fixture keys and three isolated OpenSSH servers
with different users and keys. It verifies direct, single-hop, and two-hop
connections; terminal input and commands; SFTP; remote editing; parallel upload
and download; per-hop host-key refusal; encrypted keys and skipped identities;
agent identity restrictions, unavailable agents, refused signatures, and legacy
RSA algorithm fallback with private-key and public-key-only identities.
The suite rotates the correct identity through all three positions for
SHA-512-only, SHA-256-only and legacy accounts under OpenSSH's default
six-attempt limit. It also checks interactive unlock after two rejected
RSA keys and a two-hop route with different signing policies. An isolated
home and agent contain working fixture keys so the opt-out tests can
detect unexpected logins. Trust checks use temporary known-hosts files.
Containers, networks, and fixture keys are removed on exit. The Linux runner
keeps reusable Cargo cache volumes named `rshell-import-linux-target` and
`rshell-import-linux-cargo`.

Parser tests include controlled comparisons with `ssh -G` when OpenSSH is
installed. Frontend tests cover merge conflicts, idempotence, metadata and
credential preservation, corrupt storage, edit/copy behavior, cancellation,
unattended challenges, delayed native cancellation, and concurrent attempt
isolation. Diagnostic rendering is tested in English, Simplified Chinese, and
Polish; all locales have matching keys. Browser interaction checks
use mocked Tauri IPC; they do not replace native platform acceptance.

Before release, verify the packaged Windows application with the Windows
OpenSSH Agent service: configured public-only identities, `IdentitiesOnly`,
unavailable service and file fallback, encrypted-key cancellation, and concurrent
connections. A Unix-socket test or cross-compilation does not establish named-pipe
runtime behavior. Live file-backed connection groups remain a separate feature.

### Live Bitwarden desktop agent (interactive)

`scripts/test-bitwarden-agent.sh` runs the actual R-Shell backend against the
official Bitwarden desktop application's agent. It sets an empty identity-file
list, so a local private key cannot make an agent failure appear successful.
These tests are ignored by default and live outside the unattended OpenSSH
fixture suite.

Use a disposable vault and key. Enable Bitwarden's SSH agent with authorization
set to **Always**. Start a loopback OpenSSH fixture with a `target` account that
authorizes the same public key. The default fixture port is 18222; set
`RSHELL_BITWARDEN_SSH_PORT` to use another port.

```sh
export RSHELL_BITWARDEN_AGENT_SOCKET="$HOME/.bitwarden-ssh-agent.sock"

# Approve in the real Bitwarden desktop window. For the timeout case, wait
# at least 15 seconds before approving, beyond the former 10-second limit.
bash scripts/test-bitwarden-agent.sh ssh

# Standalone SFTP upload/download and byte-for-byte verification.
bash scripts/test-bitwarden-agent.sh sftp

# Click Deny in Bitwarden; authentication must fail.
bash scripts/test-bitwarden-agent.sh reject

# Leave approval pending; the connection manager cancels after 8 seconds
# and must not publish a backend connection. Dismiss the Bitwarden prompt.
bash scripts/test-bitwarden-agent.sh cancel
```

Repeat `ssh` with the vault locked to verify the unlock-then-authorize flow.
For automatic discovery, keep Bitwarden at a well-known socket location, start
a separate disposable `ssh-agent` holding an unrelated key, and run:

```sh
SSH_AUTH_SOCK=/path/to/disposable-system-agent.sock \
  bash scripts/test-bitwarden-agent.sh auto
```

The nonempty first agent must not hide the matching Bitwarden identity.

Recorded acceptance on 2026-11-07: macOS 27.2, official Bitwarden desktop
2026.10.4 (release SHA-256 and code signature verified), a disposable local
Vaultwarden 1.37.5 vault over TLS, and a Docker OpenSSH target. The desktop
client used an isolated application-data directory; approval and unlock actions
were performed through its real UI.

| Scenario | Result | Whole-case elapsed time |
| --- | --- | --- |
| Delayed approval, SSH command, PTY output, terminal SFTP round trip | Passed | 38.45 s |
| Standalone SFTP upload/download and cleanup | Passed | 11.07 s |
| Denied signing request refuses login | Passed | 7.46 s |
| Locked vault unlocks, then authorizes SSH | Passed | 12.20 s |
| Nonempty unrelated system agent falls through to Bitwarden | Passed | 9.13 s |
| Cancellation while approval is pending leaves no connection | Passed | 8.00 s |

Bitwarden retained its already-open approval dialog after cancellation; it
needed to be dismissed manually. The cancelled R-Shell attempt did not publish
a connection. This acceptance covers the native agent and backend protocol
paths, not the R-Shell React GUI, startup restoration, Bitwarden Cloud hosting,
or Windows/Linux Bitwarden installations.
