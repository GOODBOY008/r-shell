---
title: "在 Windows、macOS 和 Linux 上安装与更新"
description: "选择 R-Shell 稳定版安装包，核对 SHA-256，更新直接安装或 Homebrew 安装的应用，并在 GitHub 无法访问时使用 Cloudflare 镜像。"
sidebar:
  label: "安装与更新"
---

在[下载页](/zh/download/)按操作系统和处理器选择**稳定版**。同一行的 GitHub 和 Cloudflare 链接提供同一个安装包，打开前可以用旁边的 SHA-256 核对文件。

| 你的电脑 | 安装包 |
| --- | --- |
| 使用 Apple M 系列芯片的 Mac | Apple Silicon DMG |
| 使用 Intel 处理器的 Mac | Intel DMG |
| Windows x64 | EXE 安装程序，也可选用于 Windows Installer 部署的 MSI |
| Linux x86_64 | Debian/Ubuntu 选 DEB，Fedora 选 RPM，也可使用 AppImage |

在 macOS 的「关于本机」中查看芯片型号。打开对应的 DMG，将 R-Shell 拖入「应用程序」。在 Fedora 上可用 `sudo dnf install ./package.rpm` 安装，将命令里的文件名换成下载的 RPM。使用 AppImage 时，先给文件添加执行权限再启动。

## 核对安装包

在下载页找到**相同版本、平台和文件名**旁的 SHA-256，与本地计算结果逐位比较。选用下表命令，将 `FILENAME` 换成下载文件的路径。

| 平台 | 命令 |
| --- | --- |
| macOS | `shasum -a 256 "FILENAME"` |
| Windows PowerShell | `(Get-FileHash -Algorithm SHA256 "FILENAME").Hash` |
| Linux | `sha256sum "FILENAME"` |

## 更新已安装的应用

直接安装的用户可以在应用中选择「检查更新」，安装后按提示重启。从 **v3.4.2** 起，更新器优先检查 GitHub，更新清单无法获取或无效时会自动转向 Cloudflare。安装包下载中断或验签失败时，更新器会从另一来源重试同一版本，并用原签名再次验证。

如果正在使用 **v3.4.1** 且无法访问 GitHub，请在[下载页](/zh/download/)选择适合本机的最新**稳定版**，通过 Cloudflare 下载安装包，核对 SHA-256 后覆盖安装。仍然失败时，可按[更新下载排障步骤](/zh/docs/troubleshooting/)检查。

macOS 用户也可以运行以下命令，通过 Homebrew 安装稳定版。

```sh
brew tap GOODBOY008/tap
brew install --cask r-shell
```

支持应用内更新的 Homebrew 版本也可以使用「检查更新」。如果仍看到由 Homebrew 管理更新的提示，请等待首个支持该功能的稳定版同步到 Tap，然后执行一次 `brew upgrade --cask r-shell`。以后仍可用这条命令升级稳定版。

点击「下载并安装」后，可以等会话和传输结束再重启。请避免同时运行两种安装程序。如果 Homebrew 已替换应用，请重新打开 R-Shell 再检查。锁定 Cask 只会限制 Homebrew。若要固定版本，还需关闭应用内自动检查并跳过手动安装。

## Current 通道

下载页单独列出 **current** 预发布版，各标签支持的平台以该版本的下载列表为准。macOS 的 current 构建需要 Apple Silicon 和 macOS 26 或更高版本。符合条件的设备可以在「设置 → 高级 → 更新通道」中切换。应用内更新只安装更高版本。切回稳定版后，应用会等待更高的稳定版本。如需立即切回，请先退出应用，再手动安装稳定版 DMG。Homebrew 始终跟踪稳定版，可能独立安装更新的正式版本。
