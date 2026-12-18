# RDP audio playback

Enable **Play remote audio on this device** in the connection's RDP settings and reconnect. The setting defaults to off and syncs with the saved profile. R-Shell plays remote sound through your system's default output. It never requests microphone redirection.

A saved audio preference, including an explicit off value, requires [cloud sync format v4](cloud-sync.md). Update all devices before approving the upgrade.

Use the speaker button in the desktop toolbar to mute or unmute one session. If the desktop is in a separate window, the button stays in the original tab. Switching tabs or returning from the separate window preserves playback and mute. A new connection starts with the saved preference.

## If the session is silent

1. If the speaker button is missing, check the connection setting, save it and reconnect. This feature applies to RDP only.
2. Check the session's mute button, your local output device and the volume of the remote application.
3. Check that the server permits audio playback redirection. On Windows, look for **Remote Audio** in the remote session's sound output settings. Server policy can disable redirection even when the client requests it.
4. The server and client need a common format. R-Shell accepts PCM, G.711, IMA ADPCM, Microsoft ADPCM and GSM 6.10. AAC and Opus are disabled.

## Implementation and verification

The RDP worker offers the static RDPSND channel and the two dynamic audio playback channels. The dynamic pair share one format list and decoder. IronRDP negotiates the format and reports playback latency to the server. CPAL handles local output. Audio samples stay in Rust, so replacing the canvas or detaching the desktop window leaves the stream running.

Muting closes the output stream and discards queued audio. The client continues to acknowledge incoming blocks so unmuting can resume on the next block. The remote host has no control over the local application mixer.

Run `cargo test --lib rdp::` from `src-tauri` for channel negotiation, acknowledgement and mute tests. To check actual sound, play a continuous tone on the remote desktop, mute and unmute it, then switch between the tab and a separate window. With two sessions playing, verify that muting one leaves the other audible.
