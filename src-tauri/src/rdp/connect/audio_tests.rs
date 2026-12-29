use super::new_connector;
use crate::desktop_protocol::DesktopConnectRequest;
use crate::rdp::audio::{DynamicAudio, StaticAudio};
use ironrdp_core::{decode, encode_vec};
use ironrdp_dvc::pdu::{CreateRequestPdu, DrdynvcServerPdu};
use ironrdp_dvc::{DrdynvcClient, DvcProcessor};
use ironrdp_rdpsnd::client::{DVC_CHANNEL_NAME, LOSSY_DVC_CHANNEL_NAME};
use ironrdp_rdpsnd::pdu::{
    AudioFormat, AudioFormatFlags, ClientAudioOutputPdu as Client, QualityMode,
    ServerAudioFormatPdu, ServerAudioOutputPdu as Server, TrainingConfirmPdu, TrainingPdu, Version,
    Wave2Pdu, WaveConfirmPdu, WaveFormat,
};
use ironrdp_svc::SvcProcessor;

fn check_playback(mut exchange: impl FnMut(Server<'_>) -> Vec<Client>) {
    let pcm = AudioFormat {
        format: WaveFormat::PCM,
        n_channels: 2,
        n_samples_per_sec: 48_000,
        n_avg_bytes_per_sec: 192_000,
        n_block_align: 4,
        bits_per_sample: 16,
        data: None,
    };
    let replies = exchange(Server::AudioFormat(ServerAudioFormatPdu {
        version: Version::V8,
        // Only advertise supported formats, and index waves against the
        // filtered client list even when the server prefers another codec.
        formats: vec![
            AudioFormat {
                format: WaveFormat::OPUS,
                ..pcm.clone()
            },
            pcm.clone(),
        ],
    }));
    let [Client::AudioFormat(formats), Client::QualityMode(quality)] = replies.as_slice() else {
        panic!("unexpected format negotiation: {replies:?}");
    };
    assert_eq!(formats.formats, [pcm]);
    assert_eq!(formats.flags, AudioFormatFlags::ALIVE);
    assert_eq!(formats.dgram_port, 0);
    assert_eq!(quality.quality_mode, QualityMode::Dynamic);

    let training = TrainingPdu {
        timestamp: 23,
        data: vec![0; 32],
    };
    let confirmation = TrainingConfirmPdu {
        timestamp: training.timestamp,
        pack_size: training.pack_size() as u16,
    };
    assert_eq!(
        exchange(Server::Training(training)),
        [Client::TrainingConfirm(confirmation)]
    );
    let replies = exchange(Server::Wave2(Wave2Pdu {
        timestamp: 33,
        format_no: 0,
        block_no: 7,
        audio_timestamp: 0,
        data: vec![0; 16].into(),
    }));
    // Confirmation timestamps include variable processing latency.
    assert!(matches!(
        replies.as_slice(),
        [Client::WaveConfirm(WaveConfirmPdu { block_no: 7, .. })]
    ));
    assert!(exchange(Server::Close).is_empty());
}

#[test]
fn muted_playback_negotiates_and_confirms_on_static_and_dynamic_channels() {
    let request: DesktopConnectRequest = serde_json::from_value(serde_json::json!({
        "protocol": "rdp", "host": "unused.test", "port": 3389, "audio_enabled": true,
    }))
    .unwrap();
    let config = request.to_rdp_config();
    let mut connector = new_connector(&config, "127.0.0.1:1234".parse().unwrap(), true, true);
    // Change the shared switch after constructing both transports, before any samples.
    config.audio.as_ref().unwrap().set_muted(true);
    let legacy = connector
        .get_static_channel_processor_mut::<StaticAudio>()
        .unwrap();
    check_playback(|pdu| {
        legacy
            .process(&encode_vec(&pdu).unwrap())
            .unwrap()
            .into_iter()
            .map(|msg| decode(&msg.encode_unframed_pdu().unwrap()).unwrap())
            .collect()
    });

    let dynamic = connector
        .get_static_channel_processor_mut::<DrdynvcClient>()
        .unwrap();
    for (id, name) in [(1, DVC_CHANNEL_NAME), (2, LOSSY_DVC_CHANNEL_NAME)] {
        let create = DrdynvcServerPdu::Create(CreateRequestPdu::new(id, name.into()));
        dynamic.process(&encode_vec(&create).unwrap()).unwrap();
        let channel = dynamic.get_dvc_by_channel_id::<DynamicAudio>(id).unwrap();
        assert_eq!(channel.processor().channel_name(), name);
    }
    // Windows negotiates and expects confirmations on the reliable channel.
    let mut reliable = dynamic
        .get_dvc_by_channel_id_mut::<DynamicAudio>(1)
        .unwrap();
    check_playback(|pdu| {
        reliable
            .processor_mut()
            .process(1, &encode_vec(&pdu).unwrap())
            .unwrap()
            .into_iter()
            .map(|msg| decode(&encode_vec(msg.as_ref()).unwrap()).unwrap())
            .collect()
    });
}
