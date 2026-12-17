//! RDP connection establishment: TCP → X.224 → TLS → CredSSP/NLA finalize,
//! with automatic CredSSP → TLS-only fallback.

#[cfg(target_os = "macos")]
use super::tls::tls_upgrade_native;
use super::tls::tls_upgrade_openssl;
use super::ErasedStream;
use crate::desktop_protocol::{ConnectProgress, RdpConfig};
use crate::rdp::input::InputCommand;
use anyhow::Result;
use ironrdp_connector::{
    ClientConnector, Config as IronRdpConfig, ConnectionResult, Credentials, DesktopSize,
    ServerName,
};
use std::net::SocketAddr;
use tokio::{net::TcpStream, sync::mpsc};

async fn connect_tcp(config: &RdpConfig, progress: &ConnectProgress) -> Result<TcpStream> {
    crate::desktop_tcp::connect(&config.host, config.port, progress.as_ref())
        .await
        .map_err(|error| {
            anyhow::anyhow!(
                "RDP TCP connect to {}:{} failed: {error}",
                config.host,
                config.port
            )
        })
}

/// Establish an RDP connection with NLA (CredSSP) preferred and automatic
/// fallback to TLS-only if CredSSP fails.
pub(super) async fn rdp_connect_inner(
    config: &RdpConfig,
    input_rx: mpsc::UnboundedReceiver<InputCommand>,
    progress: &ConnectProgress,
) -> Result<(
    ironrdp_tokio::TokioFramed<ErasedStream>,
    ConnectionResult,
    mpsc::UnboundedReceiver<InputCommand>,
)> {
    match rdp_connect_attempt(config, input_rx, true, true, progress).await {
        Ok(v) => Ok(v),
        // The server answered the NTLM exchange with "bad credentials" —
        // a final verdict on the supplied username/password, not a
        // transport problem. Retrying TLS-only cannot help (every real
        // Windows host enforces NLA and refuses the downgrade), and the
        // fallback's combined error buries the actual cause. Fail fast
        // with the message the user can act on.
        Err((e, _rx)) if is_logon_rejection(&e) => Err(anyhow::anyhow!(
            "RDP logon rejected by {}: the username or password is incorrect — \
             check the credentials and domain before reconnecting (server said: {})",
            config.host,
            e
        )),
        Err((e, rx)) if is_credssp_error(&e) => {
            tracing::warn!("RDP CredSSP/NLA failed ({}), retrying TLS-only", e);
            rdp_connect_attempt(config, rx, false, true, progress)
                .await
                .map_err(|(e2, _rx)| {
                    anyhow::anyhow!("RDP connect failed (NLA: {}, TLS-only: {})", e, e2)
                })
        }
        Err((e, _rx)) => Err(e),
    }
}

/// Did the server explicitly reject the credentials during CredSSP? These
/// NT status codes come back from a working NLA stack (proven against real
/// Windows) and are the user's cue to re-check username/password/domain.
fn is_logon_rejection(e: &anyhow::Error) -> bool {
    let s = format!("{:?}", e);
    // STATUS_LOGON_FAILURE / STATUS_WRONG_PASSWORD / STATUS_NO_SUCH_USER —
    // matched on the debug repr because the sspi error is nested inside the
    // ironrdp error's `kind` field, out of reach of anyhow's downcast.
    s.contains("NStatusCode(0xc000006d)")
        || s.contains("NStatusCode(0xc000006a)")
        || s.contains("NStatusCode(0xc0000064)")
}

/// Heuristic: did the connection fail due to CredSSP/NLA specifically?
/// On such failures we retry with `enable_credssp = false` (TLS-only).
fn is_credssp_error(e: &anyhow::Error) -> bool {
    let s = e.to_string().to_lowercase();
    if s.contains("credssp") || s.contains("nla") || s.contains("access denied") {
        return true;
    }
    // Windows Server 2025+ fails CredSSP with TLS alert 80 ("internal_error")
    // when the pub_key_auth hash mismatches (e.g. full cert DER passed instead
    // of the SubjectPublicKey bits) — treat as CredSSP failure, fall back to
    // TLS-only. See sspi-rs#651.
    if s.contains("alert number 80") {
        return true;
    }
    if s.contains("read frame by hint")
        && (s.contains("internal error") || s.contains("internal_error"))
    {
        return true;
    }
    false
}

/// Connect with a chosen `enable_credssp` mode. On failure, returns the error
/// paired with the `input_rx` so the caller can retry with a different mode.
async fn rdp_connect_attempt(
    config: &RdpConfig,
    input_rx: mpsc::UnboundedReceiver<InputCommand>,
    enable_credssp: bool,
    enable_tls: bool,
    progress: &ConnectProgress,
) -> Result<
    (
        ironrdp_tokio::TokioFramed<ErasedStream>,
        ConnectionResult,
        mpsc::UnboundedReceiver<InputCommand>,
    ),
    (anyhow::Error, mpsc::UnboundedReceiver<InputCommand>),
> {
    // Run the connection logic; if it fails, pair the error with `input_rx`
    // (which was not consumed by the handshake) so the caller can retry.
    let result: Result<
        (ironrdp_tokio::TokioFramed<ErasedStream>, ConnectionResult),
        anyhow::Error,
    > = rdp_connect_attempt_body(config, enable_credssp, enable_tls, progress).await;

    match result {
        Ok((framed, connection_result)) => Ok((framed, connection_result, input_rx)),
        Err(e) => Err((e, input_rx)),
    }
}

async fn rdp_connect_attempt_body(
    config: &RdpConfig,
    enable_credssp: bool,
    enable_tls: bool,
    progress: &ConnectProgress,
) -> Result<(ironrdp_tokio::TokioFramed<ErasedStream>, ConnectionResult), anyhow::Error> {
    let dest = format!("{}:{}", config.host, config.port);
    tracing::info!(
        "RDP connecting to {} (credssp={}, tls={})",
        dest,
        enable_credssp,
        enable_tls
    );

    // ── 1. TCP connect ──────────────────────────────────────────────────
    tracing::info!("RDP: attempting TCP connect to {}", dest);
    let stream = connect_tcp(config, progress).await?;
    tracing::info!("RDP: TCP connected to {}", dest);

    let client_addr = stream
        .local_addr()
        .unwrap_or_else(|_| "0.0.0.0:0".parse::<SocketAddr>().unwrap());

    // ── 2. Build ironrdp connector config ────────────────────────────────
    let mut framed = ironrdp_tokio::TokioFramed::new(stream);
    let mut connector = new_connector(config, client_addr, enable_credssp, enable_tls);

    // ── 3. connect_begin (X.224 negotiation) ────────────────────────────
    tracing::info!("RDP: starting X.224 negotiation");
    let should_upgrade = ironrdp_tokio::connect_begin(&mut framed, &mut connector)
        .await
        .map_err(|e| anyhow::anyhow!("RDP negotiation failed: {}", e))?;
    tracing::info!("RDP: X.224 negotiation complete, upgrading to TLS");

    // ── 4. TLS upgrade ──────────────────────────────────────────────────
    // Strategy: OpenSSL first, falls back to native-tls if OpenSSL fails.
    let (initial_stream, leftover_bytes) = framed.into_inner();

    tracing::info!("RDP: trying OpenSSL TLS (host={})", config.host);
    let (tls_stream, tls_cert, final_leftover, mut final_connector, final_should_upgrade): (
        ErasedStream,
        x509_cert::Certificate,
        _,
        ClientConnector,
        _,
    ) = match tls_upgrade_openssl(initial_stream, &config.host).await {
        Ok((stream, cert)) => {
            tracing::info!("RDP: TLS upgrade succeeded (OpenSSL, host={})", config.host);
            (
                Box::new(stream) as ErasedStream,
                cert,
                leftover_bytes,
                connector,
                should_upgrade,
            )
        }
        Err(e) => {
            tracing::warn!(
                "RDP OpenSSL TLS failed: {:?}, falling back to native-tls",
                e
            );
            // Reconnect TCP and redo X.224 negotiation
            tracing::info!("RDP: reconnecting TCP for native-tls fallback");
            let new_stream = connect_tcp(config, progress).await?;

            let mut new_framed = ironrdp_tokio::TokioFramed::new(new_stream);
            let mut new_connector = new_connector(config, client_addr, enable_credssp, enable_tls);
            let new_should_upgrade =
                ironrdp_tokio::connect_begin(&mut new_framed, &mut new_connector)
                    .await
                    .map_err(|e| anyhow::anyhow!("RDP re-negotiation failed: {}", e))?;

            #[cfg(target_os = "macos")]
            {
                let (stream2, leftover2) = new_framed.into_inner();
                let native_sni = "rdp.local".to_string();
                tracing::info!(
                    "RDP: trying native-tls (host={}, sni={})",
                    config.host,
                    native_sni
                );
                match tls_upgrade_native(stream2, &native_sni).await {
                    Ok((stream, cert)) => {
                        tracing::info!(
                            "RDP: TLS upgrade succeeded (native-tls, sni={})",
                            native_sni
                        );
                        let _ = leftover_bytes;
                        (
                            Box::new(stream) as ErasedStream,
                            cert,
                            leftover2,
                            new_connector,
                            new_should_upgrade,
                        )
                    }
                    Err(e2) => {
                        tracing::error!("RDP native-tls also failed: {:?}", e2);
                        return Err(anyhow::anyhow!(
                            "RDP TLS upgrade failed (OpenSSL: {}, native-tls: {})",
                            e,
                            e2
                        ));
                    }
                }
            }

            #[cfg(not(target_os = "macos"))]
            {
                let _ = new_should_upgrade;
                return Err(anyhow::anyhow!("RDP TLS upgrade failed: {}", e));
            }
        }
    };

    // ── 4b. TOFU certificate pinning ────────────────────────────────────
    // The TLS layer accepts self-signed certificates (the RDP norm), but
    // the leaf certificate is pinned on first sight and any later change
    // fails closed — a MITM presenting its own certificate cannot intercept
    // CredSSP credentials. Runs before any credential is sent.
    {
        use x509_cert::der::Encode as _;
        let cert_der = tls_cert
            .to_der()
            .map_err(|e| anyhow::anyhow!("RDP cert encode failed: {}", e))?;
        super::cert_store::verify_or_pin(&config.host, config.port, &cert_der)?;
    }

    let upgraded = ironrdp_tokio::mark_as_upgraded(final_should_upgrade, &mut final_connector);

    let mut upgraded_framed =
        ironrdp_tokio::TokioFramed::new_with_leftover(tls_stream, final_leftover);

    // ── 5. connect_finalize (TLS-only or CredSSP/NLA) ─────────────────
    tracing::info!("RDP: finalizing connection (credssp={})", enable_credssp);

    // CredSSP's pub_key_auth hashes the server certificate's SubjectPublicKey
    // BIT STRING bits, NOT the full certificate DER. Windows Server 2025
    // enforces this strictly and tears down CredSSP with TLS alert 80
    // (internal_error) otherwise — see sspi-rs#651. Same extraction as
    // ironrdp-tls's extract_tls_server_public_key.
    let server_public_key: Vec<u8> = tls_cert
        .tbs_certificate()
        .subject_public_key_info()
        .subject_public_key
        .as_bytes()
        .ok_or_else(|| anyhow::anyhow!("TLS cert public key is not byte-aligned"))?
        .to_vec();

    // Use SPNEGO/Negotiate (Kerberos fallback to NTLM) instead of raw NTLM.
    // Some Windows servers reject raw NTLM CredSSP but accept Negotiate.
    let kerberos_config = if enable_credssp {
        Some(
            ironrdp_connector::credssp::KerberosConfig::new_with_kdc_url(None, config.host.clone())
                .map_err(|e| anyhow::anyhow!("KerberosConfig error: {}", e))?,
        )
    } else {
        None
    };

    let server_name: ServerName = (&dest).into();
    let connection_result = match ironrdp_tokio::connect_finalize(
        upgraded,
        final_connector,
        &mut upgraded_framed,
        &mut ironrdp_tokio::reqwest::ReqwestNetworkClient::new(),
        server_name,
        server_public_key,
        kerberos_config,
    )
    .await
    {
        Ok(ironrdp_connector::ConnectionOutcome::Connected(result)) => {
            tracing::info!("RDP: connection finalized successfully");
            result
        }
        Ok(other) => {
            // ConnectionOutcome::ServerRedirection: we do not follow server-
            // initiated redirects; failing closed keeps the tab's error honest.
            tracing::error!("RDP: server requested an unsupported connection outcome: {other:?}");
            return Err(anyhow::anyhow!(
                "RDP server requested connection redirection, which is not supported"
            ));
        }
        Err(e) => {
            tracing::error!("RDP connection finalization failed: {:?}", e);
            return Err(anyhow::anyhow!(
                "RDP connection finalization failed: {:?}",
                e
            ));
        }
    };

    // Log leftover buffer state after connect_finalize
    {
        let (_, buf) = upgraded_framed.get_inner();
        if !buf.is_empty() {
            tracing::warn!(
                "RDP: unexpected leftover after connect_finalize: {} bytes",
                buf.len()
            );
        }
    }

    Ok((upgraded_framed, connection_result))
}

// ---------------------------------------------------------------------------
// Connector configuration helpers
// ---------------------------------------------------------------------------

fn build_ironrdp_config(cfg: &RdpConfig, enable_credssp: bool, enable_tls: bool) -> IronRdpConfig {
    use ironrdp_pdu::gcc::{ConnectionType, KeyboardType, RdpVersion};
    use ironrdp_pdu::rdp::capability_sets::MajorPlatformType;
    use ironrdp_pdu::rdp::capability_sets::RailSupportLevel;
    use ironrdp_pdu::rdp::client_info::PerformanceFlags;

    // An empty domain string must behave like no domain at all: the UI
    // always sends the field, and `Some("")` qualifies the username for
    // NTLM, so Windows answers LOGON_FAILURE for a user that would
    // otherwise resolve against the local SAM.
    let domain = cfg.domain.clone().filter(|d| !d.is_empty());
    tracing::info!(
        "RDP auth identity: user={:?} pass_len={} domain={:?} size={}x{}",
        cfg.username,
        cfg.password.len(),
        cfg.domain,
        cfg.width,
        cfg.height
    );

    IronRdpConfig {
        desktop_size: DesktopSize {
            width: cfg.width,
            height: cfg.height,
        },
        monitor_layout: None,
        desktop_scale_factor: cfg.desktop_scale_factor.clamp(100, 500),
        desktop_physical_size: None,
        desktop_orientation: None,
        // Match Display Control's mapping on subsequent resizes. Windows
        // accepts only 100/140/180 here, independently of desktop text scale.
        device_scale_factor: Some(
            ironrdp_displaycontrol::pdu::DeviceScaleFactor::from_desktop_scale_factor(
                cfg.desktop_scale_factor.clamp(100, 500),
            )
            .value(),
        ),
        monitor_extended_layout: None,
        relative_mouse_input: false,
        rdp_version: RdpVersion::V5_PLUS,
        enable_tls,
        enable_credssp,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword {
            username: cfg.username.clone(),
            password: cfg.password.clone(),
        },
        domain,
        // Use rdesktop's compatibility build. xrdp 0.9.x treats builds <= 419
        // as unable to resize and skips reactivation when the X desktop changes.
        client_build: 2600,
        client_name: "r-shell".to_string(),
        keyboard_type: KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0x0409,
        connection_type: ConnectionType::Autodetect,
        ime_file_name: String::new(),
        bitmap: None,
        dig_product_id: String::new(),
        client_dir: String::new(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: RailSupportLevel::empty(),
        // We render via the session's bitmap stream (softbuffer/canvas); the
        // EGFX dynamic channel is not implemented in our viewer.
        support_dyn_vc_gfx_protocol: false,
        platform: MajorPlatformType::UNSPECIFIED,
        hardware_id: None,
        request_data: None,
        autologon: false,
        enable_audio_capture: false,
        audio_playback_mode: Some(if cfg.audio.is_some() {
            ironrdp_connector::AudioPlaybackMode::Client
        } else {
            ironrdp_connector::AudioPlaybackMode::Disabled
        }),
        #[expect(deprecated, reason = "IronRDP 0.13 still requires this field")]
        enable_audio_playback: false,
        performance_flags: PerformanceFlags::default(),
        license_cache: None,
        timezone_info: Default::default(),
        compression_type: None,
        enable_server_pointer: true,
        pointer_software_rendering: false,
        multitransport_flags: None,
    }
}

/// Build fresh channels on every attempt, including TLS and NLA fallback.
fn new_connector(
    config: &RdpConfig,
    client_addr: SocketAddr,
    enable_credssp: bool,
    enable_tls: bool,
) -> ClientConnector {
    use ironrdp_displaycontrol::client::DisplayControlClient;
    use ironrdp_dvc::DrdynvcClient;

    let mut connector = ClientConnector::new(
        build_ironrdp_config(config, enable_credssp, enable_tls),
        client_addr,
    );
    let mut dynamic = DrdynvcClient::new()
        .with_dynamic_channel(DisplayControlClient::new(|_caps| Ok(Vec::new())));
    if let Some(audio) = &config.audio {
        let (legacy, reliable, lossy) = audio.channels();
        connector.attach_static_channel(legacy);
        dynamic = dynamic
            .with_max_transport_message_size(super::audio::MAX_AUDIO_MESSAGE)
            .with_dynamic_channel(reliable)
            .with_dynamic_channel(lossy);
    }
    connector.attach_static_channel(dynamic);
    if config.clipboard_enabled {
        connector.attach_static_channel(super::clipboard::channel());
        // Bound fragmented messages before reassembly. Native backends
        // accept up to 100 MiB of format data plus the CLIPRDR header.
        connector
            .static_channels
            .set_max_message_size(100 * 1024 * 1024 + 8);
    }
    connector
}

#[cfg(test)]
mod audio_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertises_a_resize_capable_client_build_to_xrdp() {
        assert!(mock_config().client_build > 419);
    }

    #[test]
    fn connection_device_scale_matches_dynamic_display_control() {
        use ironrdp_displaycontrol::pdu::DisplayControlMonitorLayout;
        for (scale, expected) in [
            (100, 100),
            (139, 100),
            (140, 140),
            (150, 140),
            (179, 140),
            (180, 180),
            (200, 180),
            (500, 180),
        ] {
            let cfg = RdpConfig {
                host: "unused.test".into(),
                port: 3389,
                username: "test".into(),
                password: String::new(),
                domain: None,
                width: 720,
                height: 1280,
                desktop_scale_factor: scale,
                clipboard_enabled: false,
                audio: None,
            };
            let config = build_ironrdp_config(&cfg, true, true);
            let layout = DisplayControlMonitorLayout::new_single_primary_monitor(
                720,
                1280,
                Some(scale),
                None,
            )
            .unwrap();
            assert_eq!(config.device_scale_factor, Some(expected));
            assert_eq!(
                layout.monitors()[0].device_scale_factor().unwrap().value(),
                expected
            );
            assert_eq!(
                layout.monitors()[0].orientation(),
                Some(ironrdp_displaycontrol::pdu::MonitorOrientation::Portrait)
            );
            assert_eq!(
                config.desktop_physical_size, None,
                "do not fabricate physical monitor dimensions"
            );
            assert!(config.bitmap.is_none());
            assert!(
                !config.support_dyn_vc_gfx_protocol,
                "no EGFX advertisement without a handler"
            );
        }
    }

    fn share_control_bytes(
        share_id: u32,
        pdu: ironrdp_pdu::rdp::headers::ShareControlPdu,
    ) -> Vec<u8> {
        use ironrdp_core::encode_vec;
        use ironrdp_pdu::rdp::headers::ShareControlHeader;
        encode_vec(&ShareControlHeader {
            pdu_source: 1002,
            share_id,
            share_control_pdu: pdu,
        })
        .unwrap()
    }

    fn server_indication(payload: Vec<u8>) -> Vec<u8> {
        server_indication_on(1003, payload)
    }

    fn server_indication_on(channel_id: u16, payload: Vec<u8>) -> Vec<u8> {
        use ironrdp_core::encode_vec;
        use ironrdp_pdu::{mcs::SendDataIndication, x224::X224};
        encode_vec(&X224(SendDataIndication {
            initiator_id: 1002,
            channel_id,
            user_data: payload.into(),
        }))
        .unwrap()
    }

    const MESSAGE_CHANNEL: u16 = 1004;
    // Reliable UDP Bandwidth Measure Start from Devolutions/IronRDP#1629.
    const RDS_PROBE: [u8; 10] = [0, 0x10, 0, 0, 6, 0, 0, 0, 0x14, 0];

    fn pending_license_upgrade() -> ClientConnector {
        use ironrdp_connector::{ClientConnectorState, LicenseExchangeState, Sequence};

        let mut connector = ClientConnector::new(mock_config(), "127.0.0.1:3389".parse().unwrap());
        // Let IronRDP construct its normal licensing sequence and cache, then
        // resume at the point just after the platform challenge response.
        connector.state = ClientConnectorState::ConnectTimeAutoDetection {
            io_channel_id: 1003,
            user_channel_id: 1001,
        };
        connector
            .step_no_input(&mut ironrdp_core::WriteBuf::new())
            .unwrap();
        connector.message_channel_id = Some(MESSAGE_CHANNEL);
        let ClientConnectorState::LicensingExchange {
            license_exchange, ..
        } = &mut connector.state
        else {
            panic!("expected licensing exchange");
        };
        license_exchange.state = LicenseExchangeState::UpgradeLicense {
            encryption_data: Default::default(),
        };
        connector
    }

    #[test]
    fn rds_autodetect_probes_preserve_the_pending_license_upgrade() {
        use ironrdp_connector::{ClientConnectorState, LicenseExchangeState, Sequence, Written};
        use ironrdp_core::{decode, encode_vec, WriteBuf};
        use ironrdp_pdu::rdp::autodetect::{
            AutoDetectReqPdu, AutoDetectRequest, AutoDetectResponse, AutoDetectRspPdu,
        };
        use ironrdp_pdu::rdp::server_license::{LicensePdu, LicensingErrorMessage};
        use ironrdp_pdu::{mcs::SendDataRequest, x224::X224};

        let mut connector = pending_license_upgrade();
        let mut output = WriteBuf::new();
        // This request needs no reply, but it used to fail LicenseHeader::decode.
        let start = server_indication_on(MESSAGE_CHANNEL, RDS_PROBE.to_vec());
        assert_eq!(
            connector.step(&start, None, &mut output).unwrap(),
            Written::Nothing
        );

        let rtt = AutoDetectReqPdu::new(AutoDetectRequest::rtt_connect_time(42));
        let request = server_indication_on(MESSAGE_CHANNEL, encode_vec(&rtt).unwrap());
        connector.step(&request, None, &mut output).unwrap();
        let X224(reply) = decode::<X224<SendDataRequest<'_>>>(output.filled()).unwrap();
        assert_eq!(reply.channel_id, MESSAGE_CHANNEL);
        assert_eq!(
            decode::<AutoDetectRspPdu>(&reply.user_data)
                .unwrap()
                .response,
            AutoDetectResponse::RttResponse {
                sequence_number: 42
            }
        );
        assert!(matches!(
            &connector.state,
            ClientConnectorState::LicensingExchange { license_exchange, .. }
                if matches!(license_exchange.state, LicenseExchangeState::UpgradeLicense { .. })
        ));

        output.clear();
        let valid =
            LicensePdu::LicensingErrorMessage(LicensingErrorMessage::new_valid_client().unwrap());
        let license = server_indication(encode_vec(&valid).unwrap());
        connector.step(&license, None, &mut output).unwrap();
        assert!(matches!(
            connector.state,
            ClientConnectorState::MultitransportBootstrapping { .. }
        ));
    }

    #[test]
    fn rds_probe_on_the_io_channel_is_still_an_invalid_license() {
        use ironrdp_connector::Sequence;

        let mut connector = pending_license_upgrade();
        let invalid = server_indication(RDS_PROBE.to_vec());
        let error = connector
            .step(&invalid, None, &mut ironrdp_core::WriteBuf::new())
            .unwrap_err();
        assert!(matches!(
            error.kind(),
            ironrdp_connector::ConnectorErrorKind::Decode(_)
        ));
    }

    fn share_data_bytes(share_id: u32, pdu: ironrdp_pdu::rdp::headers::ShareDataPdu) -> Vec<u8> {
        use ironrdp_pdu::rdp::{client_info::CompressionType, headers::*};
        share_control_bytes(
            share_id,
            ShareControlPdu::Data(ShareDataHeader {
                share_data_pdu: pdu,
                stream_priority: StreamPriority::Medium,
                compression_flags: CompressionFlags::empty(),
                compression_type: CompressionType::K8,
            }),
        )
    }

    #[tokio::test(start_paused = true)]
    async fn server_logon_pdus_reach_the_viewer_and_survive_reattach() {
        use crate::desktop_protocol::DesktopEvent;
        use crate::rdp::{
            diagnostics::SessionInfo,
            session::{rdp_session_loop, RenderMode, SessionState},
            SessionSignal,
        };
        use ironrdp_pdu::rdp::{headers::ShareDataPdu, session_info::*};
        use tokio::io::AsyncWriteExt;
        use tokio_util::sync::CancellationToken;

        fn packet(info_data: InfoData) -> Vec<u8> {
            let info_type = match &info_data {
                InfoData::LogonInfoV1(_) => InfoType::Logon,
                InfoData::LogonInfoV2(_) => InfoType::LogonLong,
                InfoData::PlainNotify => InfoType::PlainNotify,
                InfoData::LogonExtended(_) => InfoType::LogonExtended,
            };
            server_indication(share_data_bytes(
                1,
                ShareDataPdu::SaveSessionInfo(SaveSessionInfoPdu {
                    info_type,
                    info_data,
                }),
            ))
        }

        async fn wait_info(
            rx: &mut crate::desktop_frames::DesktopEventReceiver,
            predicate: impl Fn(&SessionInfo) -> bool,
        ) -> SessionInfo {
            tokio::time::timeout(std::time::Duration::from_secs(1), async {
                loop {
                    match rx.recv().await.expect("session stopped") {
                        DesktopEvent::SessionInfo(info) if predicate(&info) => return info,
                        _ => {}
                    }
                }
            })
            .await
            .expect("server logon notification was lost")
        }

        let (client, mut server) = tokio::io::duplex(4096);
        let (_input_tx, input_rx) = mpsc::unbounded_channel();
        let (signal_tx, signal_rx) = mpsc::unbounded_channel();
        let (event_tx, mut event_rx) = crate::desktop_frames::desktop_event_channel();
        let cancel = CancellationToken::new();
        let state = SessionState {
            connection_id: "test".into(),
            framed: ironrdp_tokio::TokioFramed::new(Box::new(client) as ErasedStream),
            connection_result: mock_connection_result(mock_config()),
            input_rx,
            enable_server_pointer: true,
            desktop_scale_factor: 100,
        };
        let session = rdp_session_loop(
            state,
            RenderMode::Channel(event_tx),
            signal_rx,
            cancel.clone(),
            std::sync::Arc::new(std::sync::Mutex::new((640, 480))),
        );
        let scenario = async {
            server
                .write_all(&packet(InfoData::LogonExtended(LogonInfoExtended {
                    present_fields_flags: LogonExFlags::LOGON_ERRORS,
                    auto_reconnect: None,
                    errors_info: Some(LogonErrorsInfo {
                        error_type: LogonErrorNotificationType::NtStatus(0xc000_0234),
                        error_data: LogonErrorNotificationData::ErrorCode(
                            LogonErrorNotificationDataErrorCode::FailedOther,
                        ),
                    }),
                })))
                .await
                .unwrap();
            let error = wait_info(&mut event_rx, |info| info.notification.is_some()).await;
            assert!(!error.logon_complete);
            assert_eq!(error.notification.unwrap().code, 0xc000_0234);
            server
                .write_all(&packet(InfoData::LogonInfoV1(LogonInfoVersion1 {
                    logon_info: LogonInfo {
                        domain_name: "private-domain".into(),
                        user_name: "private-user".into(),
                        session_id: 7,
                    },
                })))
                .await
                .unwrap();
            let logged_on = wait_info(&mut event_rx, |info| info.logon_complete).await;
            assert_eq!(logged_on.session_id, Some(7));
            assert!(logged_on.notification.is_none());
            assert!(!serde_json::to_string(&logged_on)
                .unwrap()
                .contains("private-"));
            let (reattach_tx, mut reattach_rx) = crate::desktop_frames::desktop_event_channel();
            signal_tx
                .send(SessionSignal::FrameLoop(reattach_tx, cancel.clone()))
                .unwrap();
            assert_eq!(wait_info(&mut reattach_rx, |_| true).await, logged_on);
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(session, scenario);
        result.unwrap();
    }

    #[tokio::test]
    async fn vrdp_font_map_with_header_only_length_is_one_packet() {
        use ironrdp_pdu::rdp::headers::ShareDataPdu;
        use tokio::io::AsyncWriteExt;

        let mut payload = share_data_bytes(7, ShareDataPdu::FontMap(Default::default()));
        assert_eq!(payload.len(), 26);
        payload[..2].copy_from_slice(&18u16.to_le_bytes());
        let font_map = server_indication(payload);

        let (client, mut server) = tokio::io::duplex(128);
        let mut framed = ironrdp_tokio::TokioFramed::new(Box::new(client) as ErasedStream);
        server.write_all(&font_map).await.unwrap();
        let mut queued = Vec::new().into_iter();
        let (_, received) = crate::rdp::session::read_session_pdu(&mut framed, &mut queued, 1003)
            .await
            .unwrap();
        assert_eq!(received.as_ref(), font_map);
        assert_eq!(queued.len(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn xrdp_repaints_before_font_map_during_resize() {
        use crate::desktop_protocol::DesktopEvent;
        use crate::rdp::input::{encode_slow_path_input_pdus, map_input};
        use crate::rdp::session::{rdp_session_loop, RenderMode, SessionState};
        use ironrdp_core::encode_vec;
        use ironrdp_pdu::geometry::InclusiveRectangle;
        use ironrdp_pdu::rdp::{capability_sets::*, headers::*};
        use ironrdp_pdu::{
            bitmap::{BitmapData, BitmapUpdateData, Compression},
            fast_path,
        };
        use ironrdp_tokio::FramedWrite as _;
        use tokio_util::sync::CancellationToken;

        fn bitmap(x: u16) -> Vec<u8> {
            encode_vec(&BitmapUpdateData {
                rectangles: vec![BitmapData {
                    rectangle: InclusiveRectangle {
                        left: x,
                        top: 0,
                        right: x,
                        bottom: 0,
                    },
                    width: 1,
                    height: 1,
                    bits_per_pixel: 24,
                    compression_flags: Compression::empty(),
                    compressed_data_header: None,
                    bitmap_data: &[3, 2, 1, 0], // BGR pixel and scanline padding
                }],
            })
            .unwrap()
        }

        let (client, server) = tokio::io::duplex(4096);
        let mut server = ironrdp_tokio::TokioFramed::new(server);
        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let (_signal_tx, signal_rx) = mpsc::unbounded_channel();
        let (event_tx, mut event_rx) = crate::desktop_frames::desktop_event_channel();
        let cancel = CancellationToken::new();
        let state = SessionState {
            connection_id: "test".into(),
            framed: ironrdp_tokio::TokioFramed::new(Box::new(client) as ErasedStream),
            connection_result: mock_connection_result(mock_config()),
            input_rx,
            enable_server_pointer: true,
            desktop_scale_factor: 100,
        };
        let session = rdp_session_loop(
            state,
            RenderMode::Channel(event_tx),
            signal_rx,
            cancel.clone(),
            std::sync::Arc::new(std::sync::Mutex::new((640, 480))),
        );
        let scenario = async {
            let new_share = 7;
            server
                .write_all(&server_indication(share_control_bytes(
                    1,
                    ShareControlPdu::ServerDeactivateAll(ServerDeactivateAll),
                )))
                .await
                .unwrap();
            let demand = ShareControlPdu::ServerDemandActive(ServerDemandActive {
                pdu: DemandActive {
                    source_descriptor: "xrdp".into(),
                    capability_sets: vec![
                        CapabilitySet::General(General {
                            refresh_rect_support: true,
                            ..General::default()
                        }),
                        CapabilitySet::Bitmap(Bitmap {
                            pref_bits_per_pix: 24,
                            desktop_width: 800,
                            desktop_height: 600,
                            desktop_resize_flag: true,
                            drawing_flags: BitmapDrawingFlags::empty(),
                        }),
                    ],
                },
            });
            server
                .write_all(&server_indication(share_control_bytes(new_share, demand)))
                .await
                .unwrap();
            // Confirm Active, Synchronize, Cooperate, Request Control and Font List.
            for _ in 0..5 {
                server.read_pdu().await.unwrap();
            }
            // Both pixels are outside the previous 640-pixel-wide desktop.
            let fast = encode_vec(&fast_path::FastPathUpdatePdu {
                fragmentation: fast_path::Fragmentation::Single,
                update_code: fast_path::UpdateCode::Bitmap,
                compression_flags: None,
                compression_type: None,
                data: &bitmap(651),
            })
            .unwrap();
            let header =
                fast_path::FastPathHeader::new(fast_path::EncryptionFlags::empty(), fast.len());
            server
                .write_all(&encode_vec(&header).unwrap())
                .await
                .unwrap();
            server.write_all(&fast).await.unwrap();
            // IronRDP decodes server Update PDUs but does not implement their encoder.
            let update = bitmap(650);
            let mut payload = Vec::from((18 + update.len() as u16).to_le_bytes());
            payload.extend([0x17, 0, 0xea, 3]); // Share Data, source 1002
            payload.extend(new_share.to_le_bytes());
            payload.extend([0, 2]); // pad, medium stream priority
            payload.extend((update.len() as u16).to_le_bytes());
            payload.extend([2, 0, 0, 0]); // Update, uncompressed
            payload.extend(update);
            // A single MCS indication can contain both a bitmap and FontMap.
            payload.extend(share_data_bytes(
                new_share,
                ShareDataPdu::FontMap(Default::default()),
            ));
            server.write_all(&server_indication(payload)).await.unwrap();

            let mut resized = false;
            let mut pixels = [false; 2];
            while pixels != [true; 2] {
                match event_rx.recv().await.expect("session ended during resize") {
                    DesktopEvent::Resized {
                        width: 800,
                        height: 600,
                    } => resized = true,
                    DesktopEvent::Frame(frame) => {
                        assert!(resized, "pixels must follow the desktop size change");
                        for (i, pixel) in pixels.iter_mut().enumerate() {
                            if let Some(x) = (650 + i).checked_sub(usize::from(frame.x)) {
                                if frame.y == 0 && x < usize::from(frame.width) {
                                    assert_eq!(frame.rgba_data[x * 4..x * 4 + 4], [1, 2, 3, 255]);
                                    *pixel = true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }

            // A static Xorg desktop can stay black until the client requests a repaint.
            let mut expected_redraw = ironrdp_core::WriteBuf::new();
            encode_share_data(
                1001,
                1003,
                new_share,
                ShareDataPdu::RefreshRectangle(
                    ironrdp_pdu::rdp::refresh_rectangle::RefreshRectanglePdu {
                        areas_to_refresh: vec![InclusiveRectangle {
                            left: 0,
                            top: 0,
                            right: 799,
                            bottom: 599,
                        }],
                    },
                ),
                &mut expected_redraw,
            )
            .unwrap();
            let (_, redraw) = server.read_pdu().await.unwrap();
            assert_eq!(&redraw[..], expected_redraw.filled());

            let key = InputCommand::Key {
                scancode: 0x1e,
                down: true,
            };
            let expected =
                encode_slow_path_input_pdus(1001, 1003, new_share, &map_input(&key)).concat();
            input_tx.send(key).unwrap();
            let (_, actual) = server.read_pdu().await.unwrap();
            assert_eq!(&actual[..], expected);
            cancel.cancel();
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            tokio::join!(session, scenario)
        })
        .await
        .expect("resize or input stalled");
        result.unwrap();
    }

    fn mock_rdp_config(clipboard_enabled: bool) -> RdpConfig {
        RdpConfig {
            host: "unused.test".into(),
            port: 3389,
            username: "test".into(),
            password: String::new(),
            domain: None,
            width: 640,
            height: 480,
            desktop_scale_factor: 100,
            clipboard_enabled,
            audio: None,
        }
    }

    fn mock_config() -> IronRdpConfig {
        build_ironrdp_config(&mock_rdp_config(false), true, true)
    }

    fn mock_connection_result(config: IronRdpConfig) -> ConnectionResult {
        use ironrdp_connector::connection_activation::ConnectionActivationFactory;
        ConnectionResult {
            selected_protocol: ironrdp_pdu::nego::SecurityProtocol::HYBRID,
            kerberos_authenticated: false,
            server_rdp_version: ironrdp_pdu::gcc::RdpVersion::V5_PLUS,
            io_channel_id: 1003,
            user_channel_id: 1001,
            message_channel_id: None,
            share_id: 1,
            static_channels: Default::default(),
            desktop_size: config.desktop_size,
            input_flags: ironrdp_pdu::rdp::capability_sets::InputFlags::empty(),
            enable_server_pointer: true,
            pointer_software_rendering: false,
            refresh_rect_support: false,
            suppress_output_support: false,
            window_support_level: None,
            rail_support_level: None,
            drawing_orders_color_depth: None,
            monitor_layout: None,
            network_characteristics: None,
            activation_factory: ConnectionActivationFactory::new(config, 1003, 1001),
            compression_type: None,
        }
    }

    #[test]
    fn playback_and_clipboard_are_independent_on_both_auth_paths() {
        use crate::rdp::audio::StaticAudio;
        use ironrdp_cliprdr::CliprdrClient;
        use ironrdp_displaycontrol::client::DisplayControlClient;
        use ironrdp_dvc::DrdynvcClient;
        use ironrdp_rdpsnd::client::{DVC_CHANNEL_NAME, LOSSY_DVC_CHANNEL_NAME};

        let addr = "127.0.0.1:1234".parse().unwrap();
        for credssp in [true, false] {
            for (clipboard, audio) in [(false, false), (true, false), (false, true), (true, true)] {
                let mut config = mock_rdp_config(clipboard);
                config.audio = audio.then(Default::default);
                let mut client = new_connector(&config, addr, credssp, true);
                let mode = if audio {
                    ironrdp_connector::AudioPlaybackMode::Client
                } else {
                    ironrdp_connector::AudioPlaybackMode::Disabled
                };
                assert_eq!(client.config.audio_playback_mode(), mode);
                assert!(!client.config.enable_audio_capture);
                let dynamic = client
                    .get_static_channel_processor::<DrdynvcClient>()
                    .unwrap();
                assert!(dynamic.has_registered_dvc::<DisplayControlClient>());
                assert_eq!(dynamic.has_channel_name(DVC_CHANNEL_NAME), audio);
                assert_eq!(dynamic.has_channel_name(LOSSY_DVC_CHANNEL_NAME), audio);
                assert_eq!(
                    client
                        .get_static_channel_processor::<StaticAudio>()
                        .is_some(),
                    audio
                );
                assert_eq!(
                    client
                        .get_static_channel_processor::<CliprdrClient>()
                        .is_some(),
                    clipboard
                );
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn clipboard_negotiates_and_renders_unicode_only_on_request() {
        use crate::rdp::input::{encode_slow_path_input_pdus, map_input};
        use crate::rdp::session::{rdp_session_loop, RenderMode, SessionState};
        use ironrdp_cliprdr::{pdu::*, CliprdrClient};
        use ironrdp_core::{decode, decode_cursor, encode_vec, ReadCursor};
        use ironrdp_pdu::mcs::{SendDataIndication, SendDataRequest};
        use ironrdp_pdu::rdp::vc::{ChannelControlFlags as Flags, ChannelPduHeader};
        use ironrdp_pdu::x224::X224;
        use ironrdp_tokio::{FramedWrite as _, TokioFramed};
        use tokio::io::DuplexStream;
        use tokio_util::sync::CancellationToken;

        const CLIPRDR: u16 = 1005;
        fn packet(pdu: ClipboardPdu<'_>) -> Vec<u8> {
            let data = encode_vec(&pdu).unwrap();
            let mut payload = encode_vec(&ChannelPduHeader {
                length: data.len() as u32,
                flags: Flags::FLAG_FIRST | Flags::FLAG_LAST | Flags::FLAG_SHOW_PROTOCOL,
            })
            .unwrap();
            payload.extend(data);
            encode_vec(&X224(SendDataIndication {
                initiator_id: 1002,
                channel_id: CLIPRDR,
                user_data: payload.into(),
            }))
            .unwrap()
        }

        async fn receive(server: &mut TokioFramed<DuplexStream>) -> Vec<u8> {
            let mut bytes = Vec::new();
            loop {
                let (_, frame) = server.read_pdu().await.unwrap();
                let X224(request) = decode::<X224<SendDataRequest<'_>>>(&frame).unwrap();
                assert_eq!(request.channel_id, CLIPRDR);
                let mut cursor = ReadCursor::new(&request.user_data);
                let header = decode_cursor::<ChannelPduHeader>(&mut cursor).unwrap();
                assert_eq!(header.flags.contains(Flags::FLAG_FIRST), bytes.is_empty());
                bytes.extend_from_slice(cursor.remaining());
                if header.flags.contains(Flags::FLAG_LAST) {
                    assert_eq!(header.length as usize, bytes.len());
                    return bytes;
                }
            }
        }

        let addr = "127.0.0.1:1234".parse().unwrap();
        let connector = new_connector(&mock_rdp_config(true), addr, true, true);
        let mut connection_result = mock_connection_result(connector.config);
        connection_result.static_channels = connector.static_channels;
        connection_result
            .static_channels
            .attach_channel_id(std::any::TypeId::of::<CliprdrClient>(), CLIPRDR);
        let (client, server) = tokio::io::duplex(4096);
        let mut server = TokioFramed::new(server);
        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let (_signal_tx, signal_rx) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let session = rdp_session_loop(
            SessionState {
                connection_id: "test".into(),
                framed: TokioFramed::new(Box::new(client) as ErasedStream),
                connection_result,
                input_rx,
                enable_server_pointer: true,
                desktop_scale_factor: 100,
            },
            RenderMode::Noop,
            signal_rx,
            cancel.clone(),
            std::sync::Arc::new(std::sync::Mutex::new((640, 480))),
        );
        let scenario = async {
            // A policy-disabled server can leave the channel silent indefinitely.
            // Do not send any clipboard data or hold up ordinary keyboard input.
            input_tx
                .send(InputCommand::Clipboard("private".into()))
                .unwrap();
            let key = InputCommand::Key {
                scancode: 0x1e,
                down: true,
            };
            let expected = encode_slow_path_input_pdus(1001, 1003, 1, &map_input(&key)).concat();
            input_tx.send(key).unwrap();
            assert_eq!(&server.read_pdu().await.unwrap().1[..], expected);

            let caps = ClipboardPdu::Capabilities(Capabilities::new(
                ClipboardProtocolVersion::V2,
                ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES,
            ));
            server.write_all(&packet(caps.clone())).await.unwrap();
            server
                .write_all(&packet(ClipboardPdu::MonitorReady))
                .await
                .unwrap();
            assert_eq!(receive(&mut server).await, encode_vec(&caps).unwrap());
            assert!(matches!(
                decode::<ClipboardPdu<'_>>(&receive(&mut server).await).unwrap(),
                ClipboardPdu::TemporaryDirectory(_)
            ));
            let empty = ClipboardPdu::FormatList(FormatList::new_unicode(&[], true).unwrap());
            assert_eq!(receive(&mut server).await, encode_vec(&empty).unwrap());

            // Await the reply to a server offer so the client has processed the
            // initial acknowledgement before we enqueue input on a separate channel.
            let ok = ClipboardPdu::FormatListResponse(FormatListResponse::Ok);
            server.write_all(&packet(ok.clone())).await.unwrap();
            server.write_all(&packet(empty.clone())).await.unwrap();
            assert_eq!(receive(&mut server).await, encode_vec(&ok).unwrap());

            // Span multiple static-channel chunks and include a surrogate pair.
            let text = "文🌍\nline\r\n".repeat(200);
            input_tx.send(InputCommand::Clipboard(text)).unwrap();
            let format = ClipboardFormatId::CF_UNICODETEXT;
            let offer = ClipboardPdu::FormatList(
                FormatList::new_unicode(&[ClipboardFormat::new(format)], true).unwrap(),
            );
            assert_eq!(receive(&mut server).await, encode_vec(&offer).unwrap());
            server.write_all(&packet(ok.clone())).await.unwrap();
            let request = ClipboardPdu::FormatDataRequest(FormatDataRequest { format });
            server.write_all(&packet(request.clone())).await.unwrap();
            let response = ClipboardPdu::FormatDataResponse(
                FormatDataResponse::new_unicode_string(&"文🌍\r\nline\r\n".repeat(200)),
            );
            assert_eq!(receive(&mut server).await, encode_vec(&response).unwrap());

            // A new remote copy revokes the previous offer.
            server.write_all(&packet(empty)).await.unwrap();
            assert_eq!(receive(&mut server).await, encode_vec(&ok).unwrap());
            server.write_all(&packet(request)).await.unwrap();
            let denied = ClipboardPdu::FormatDataResponse(FormatDataResponse::new_error());
            assert_eq!(receive(&mut server).await, encode_vec(&denied).unwrap());
            cancel.cancel();
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(1), async {
            tokio::join!(session, scenario)
        })
        .await
        .expect("CLIPRDR negotiation or delayed rendering stalled");
        result.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn idle_session_does_not_inject_keys_and_preserves_user_shift() {
        use crate::rdp::input::{encode_slow_path_input_pdus, map_input};
        use crate::rdp::session::{rdp_session_loop, RenderMode, SessionState};
        use tokio::io::{AsyncReadExt, DuplexStream};
        use tokio_util::sync::CancellationToken;

        let connection_result = mock_connection_result(mock_config());
        let (client, mut server) = tokio::io::duplex(4096);
        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let (_signal_tx, signal_rx) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let state = SessionState {
            connection_id: "test".into(),
            framed: ironrdp_tokio::TokioFramed::new(Box::new(client) as ErasedStream),
            connection_result,
            input_rx,
            enable_server_pointer: true,
            desktop_scale_factor: 100,
        };

        async fn assert_quiet(server: &mut DuplexStream) {
            let mut byte = [0];
            // More than five former 10-second keep-alive intervals. No
            // synthetic keyboard or pointer input may reach the remote host.
            assert!(
                tokio::time::timeout(std::time::Duration::from_secs(60), server.read(&mut byte),)
                    .await
                    .is_err(),
                "idle session sent unsolicited input or disconnected"
            );
        }

        let session = rdp_session_loop(
            state,
            RenderMode::Noop,
            signal_rx,
            cancel.clone(),
            std::sync::Arc::new(std::sync::Mutex::new((640, 480))),
        );
        let scenario = async {
            assert_quiet(&mut server).await;
            for down in [true, false] {
                let cmd = InputCommand::Key {
                    scancode: 0x2a,
                    down,
                };
                let expected =
                    encode_slow_path_input_pdus(1001, 1003, 1, &map_input(&cmd)).concat();
                input_tx.send(cmd).unwrap();
                let mut actual = vec![0; expected.len()];
                tokio::time::timeout(
                    std::time::Duration::from_secs(1),
                    server.read_exact(&mut actual),
                )
                .await
                .expect("user key was not forwarded")
                .unwrap();
                assert_eq!(actual, expected);
                // Also protect a user-held Shift from an automatic release.
                assert_quiet(&mut server).await;
            }
            cancel.cancel();
        };
        let (result, ()) = tokio::join!(session, scenario);
        result.unwrap();
    }

    /// Unit test: CredSSP error heuristic recognizes TLS alert 80.
    #[test]
    fn credssp_heuristic_detects_alert_80() {
        let e = anyhow::anyhow!("tlsv1 alert internal error (SSL alert number 80)");
        assert!(is_credssp_error(&e));

        let e2 = anyhow::anyhow!("read frame by hint: internal_error");
        assert!(is_credssp_error(&e2));

        let e3 = anyhow::anyhow!("CredSSP negotiation failed");
        assert!(is_credssp_error(&e3));

        let e4 = anyhow::anyhow!("TCP connection timeout");
        assert!(!is_credssp_error(&e4));
    }
}
