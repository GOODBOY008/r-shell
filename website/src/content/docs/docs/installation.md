---
title: "Install and update on Windows, macOS and Linux"
description: "Choose a stable R-Shell installer, verify its SHA-256, and update a direct or Homebrew installation. Find the Cloudflare mirror when GitHub is unavailable."
sidebar:
  label: "Installation and updates"
---

Choose the **stable** package for your operating system and processor on the [downloads page](/download/). The GitHub and Cloudflare links in each row serve the same installer. Compare its SHA-256 before opening it.

| Your computer | Package to choose |
| --- | --- |
| Mac with an Apple M-series chip | Apple Silicon DMG |
| Mac with an Intel processor | Intel DMG |
| Windows x64 | EXE installer, or MSI for a Windows Installer deployment |
| Linux x86_64 | DEB for Debian/Ubuntu, RPM for Fedora, or AppImage |

On macOS, **About This Mac** identifies your chip. Open the matching DMG and drag R-Shell into **Applications**. On Fedora, install the downloaded RPM with `sudo dnf install ./package.rpm`, substituting its actual filename. For an AppImage, grant the file execute permission before launching it.

## Verify the file

Compare your local SHA-256 with the checksum next to the **same release, platform and filename** on the downloads page. Run one of these commands, replacing `FILENAME` with the downloaded file path.

| Platform | Command |
| --- | --- |
| macOS | `shasum -a 256 "FILENAME"` |
| Windows PowerShell | `(Get-FileHash -Algorithm SHA256 "FILENAME").Hash` |
| Linux | `sha256sum "FILENAME"` |

## Update an installed copy

For a direct installation, choose **Check for Updates** and follow the restart prompt after installation. Starting with **v3.4.2**, the updater checks GitHub first and tries Cloudflare if the update manifest is unavailable or invalid. If a package download fails or its signature cannot be verified, the updater tries the other source once for the same version and checks the original signature again.

If you're running **v3.4.1** and cannot reach GitHub, choose the latest **stable** installer for your platform on the [downloads page](/download/), download it from Cloudflare and verify its checksum. Install it over your existing copy. See [update troubleshooting](/docs/troubleshooting/) if the download still fails.

To install the stable version with Homebrew on macOS, run the following commands.

```sh
brew tap GOODBOY008/tap
brew install --cask r-shell
```

To update that installation, run `brew upgrade --cask r-shell`.

## Current channel

The downloads page lists **current** prereleases separately. Look at the platforms available for each tag. On macOS, current builds require Apple Silicon and macOS 26 or newer. Eligible direct installations offer **Settings → Advanced → Update Channel**. To return to stable on macOS, install the latest stable DMG over your current copy.
