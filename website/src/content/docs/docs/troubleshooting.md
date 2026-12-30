---
title: "Troubleshoot SSH connections, SFTP transfers and update downloads"
description: "Find the cause of SSH timeouts, changed host keys, failed SFTP transfers and interrupted updates. Check remote desktop connectivity and monitoring data."
sidebar:
  label: "Troubleshooting"
---

Find the operation that failed below and keep the exact error message. For SSH, note whether the error appeared before login, while verifying the host key, or after the terminal opened. For SFTP and updates, the failed filename and destination help narrow down the cause.

## SSH times out or refuses the connection

Check the hostname, port and VPN route. If the host requires a jump server, check each jump host's address and credentials as well. From the same computer you can compare the result with your usual OpenSSH login, for example `ssh -p 22 user@host.example` with your own values. When a restored tab offers **Connect**, click it to respond to a password, key passphrase or host confirmation that needs your attention.

For **Host key changed**, compare the displayed fingerprint with a trusted copy from the administrator before accepting the replacement. For a private-key error, verify the chosen file and enter the passphrase for that key. See [SSH connections](/docs/ssh/).

## A transfer failed

Expand the transfer queue, select the entry for the affected host and inspect its exact paths and error. Confirm the destination exists, the account can write there and space is available. Navigate the local and remote panes to the intended directories before retrying. For an unexpected directory sync result, compare the directories again and review the direction, exclusion patterns and selected operations. See [file transfers](/docs/transfers/).

## An installer or update won't download

Direct installations starting with **v3.4.2** try Cloudflare if GitHub cannot supply a valid update. If both sources fail and your network requires an HTTP or HTTPS proxy, check **Settings → Advanced → Update Proxy**, then retry. On **v3.4.1**, which checks GitHub for updates, use the [downloads page](/download/) to get the latest stable installer from Cloudflare and verify its SHA-256. If an older build shows the Homebrew notice, use `brew upgrade --cask r-shell`. See the [installation and update guide](/docs/installation/) for the package and verification command for your platform.

A checksum mismatch means the local file differs from the published release. Discard it, download the intended file again and confirm the checksum before opening it.

## The remote desktop or dashboard stopped responding

For a LAN desktop on macOS 15 or later, check the installed app's **Local Network** permission and network route. For a dashboard, look at the per-host status and last successful sample. Test the data source with the same connection and check that the selected account can run its command. See [remote desktops](/docs/remote-desktop/) and [monitoring](/docs/monitoring/).

If the problem persists, report the application version, operating system and architecture, protocol, steps to reproduce and exact error. Remove credentials and private host details from logs or screenshots before sharing them. [R-Shell issue tracker](https://github.com/GOODBOY008/r-shell/issues)
