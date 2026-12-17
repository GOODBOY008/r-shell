use super::*;
use ironrdp_cliprdr::pdu::{
    Capabilities, ClipboardPdu, ClipboardProtocolVersion, FileContentsFlags, FormatListResponse,
};
use ironrdp_core::{decode, encode_vec};
use ironrdp_svc::{SvcMessage, SvcProcessor};

fn ready(flags: Flags) -> CliprdrClient {
    let mut client = with_capabilities(flags);
    for pdu in [
        ClipboardPdu::Capabilities(Capabilities::new(
            ClipboardProtocolVersion::V2,
            flags | Flags::USE_LONG_FORMAT_NAMES,
        )),
        ClipboardPdu::MonitorReady,
        ClipboardPdu::FormatListResponse(FormatListResponse::Ok),
    ] {
        client.process(&encode_vec(&pdu).unwrap()).unwrap();
    }
    assert!(client.is_ready());
    client
}

fn send(client: &mut CliprdrClient, message: ClipboardMessage) -> Vec<u8> {
    let batch: Vec<SvcMessage> = submit(client, message).unwrap().into();
    assert_eq!(batch.len(), 1);
    batch[0].encode_unframed_pdu().unwrap()
}

#[test]
fn negotiated_files_preserve_subdirectories_and_request_ranges() {
    let mut client = ready(Flags::STREAM_FILECLIP_ENABLED);
    let file = FileDescriptor::new("log.txt")
        .with_file_size(1024)
        .with_relative_path("logs");
    let offer = send(
        &mut client,
        ClipboardMessage::SendInitiateFileCopy(vec![file]),
    );
    let ClipboardPdu::FormatList(list) = decode(&offer).unwrap() else {
        panic!("missing file offer")
    };
    let format = list
        .get_formats(true)
        .unwrap()
        .into_iter()
        .find(|f| f.name() == Some(&ClipboardFormatName::FILE_LIST))
        .unwrap()
        .id();
    let request = ClipboardPdu::FormatDataRequest(FormatDataRequest { format });
    let response = client.process(&encode_vec(&request).unwrap()).unwrap()[0]
        .encode_unframed_pdu()
        .unwrap();
    let ClipboardPdu::FormatDataResponse(data) = decode(&response).unwrap() else {
        panic!("missing file list")
    };
    let files = data.to_file_list().unwrap().files;
    // FileGroupDescriptorW packs the relative path into cFileName. IronRDP
    // separates and sanitizes it during client.process below.
    assert_eq!(files[0].name, r"logs\log.txt");
    assert_eq!(files[0].file_size, Some(1024));

    // Feed the offer back as a remote copy. Rendering the descriptors is
    // separate from requesting file bytes.
    client.process(&offer).unwrap();
    assert_eq!(
        send(&mut client, ClipboardMessage::SendInitiatePaste(format)),
        encode_vec(&request).unwrap()
    );
    client.process(&response).unwrap();
    let range = || {
        ClipboardMessage::SendFileContentsRequest(FileContentsRequest {
            stream_id: 1,
            index: 0,
            position: 512,
            requested_size: 5,
            flags: FileContentsFlags::RANGE,
            data_id: None,
        })
    };
    let wire_id = |bytes: &[u8]| {
        let ClipboardPdu::FileContentsRequest(req) = decode(bytes).unwrap() else {
            panic!("missing file request")
        };
        assert_eq!((req.index, req.position, req.requested_size), (0, 512, 5));
        req.stream_id
    };
    let first = wire_id(&send(&mut client, range()));
    let second = wire_id(&send(&mut client, range()));
    assert_ne!(first, second);
    let reply = send(
        &mut client,
        ClipboardMessage::SendFileContentsResponse(FileContentsResponse::new_data_response(
            first,
            b"hello".to_vec(),
        )),
    );
    client.process(&reply).unwrap();
    let backend = client.downcast_backend::<Backend>().unwrap();
    assert!(!backend.streams.contains_key(&first));
    assert_eq!(backend.streams.get(&second), Some(&1));
}

#[test]
fn file_policy_does_not_disable_text_or_image_offers() {
    let mut client = ready(Flags::empty());
    let file = FileDescriptor::new("script.ps1").with_file_size(10);
    assert!(submit(
        &mut client,
        ClipboardMessage::SendInitiateFileCopy(vec![file])
    )
    .is_err());
    let formats = vec![
        ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT),
        ClipboardFormat::new(ClipboardFormatId::CF_DIB),
    ];
    let mut local = formats.clone();
    local.push(
        ClipboardFormat::new(ClipboardFormatId::new(0xc001)).with_name(ClipboardFormatName::HTML),
    );
    local.push(ClipboardFormat::new(ClipboardFormatId::CF_HDROP));
    let offer = send(&mut client, ClipboardMessage::SendInitiateCopy(local));
    let ClipboardPdu::FormatList(list) = decode(&offer).unwrap() else {
        panic!("missing offer")
    };
    assert_eq!(list.get_formats(true).unwrap(), formats);
}

#[test]
fn stale_format_replies_cannot_reach_a_new_owner() {
    let mut client = ready(Flags::empty());
    let request = || ClipboardMessage::SendInitiatePaste(ClipboardFormatId::CF_UNICODETEXT);
    send(&mut client, request());
    client.downcast_backend_mut::<Backend>().unwrap().generation += 1;
    send(&mut client, request());
    let backend = client.downcast_backend_mut::<Backend>().unwrap();
    backend.native = Some(Box::new(ironrdp_cliprdr_native::StubCliprdrBackend::new()));
    assert!(backend.recipient().is_none());
    assert!(backend.recipient().is_some());
    assert!(backend.recipient().is_none());
}
