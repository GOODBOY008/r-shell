//! Audio output stays on the RDP session, independent of the current renderer.

use std::borrow::Cow;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use ironrdp_dvc::{DvcClientProcessor, DvcMessage, DvcProcessor};
use ironrdp_pdu::{gcc::ChannelName, PduResult};
use ironrdp_rdpsnd::client::{Rdpsnd, RdpsndClientHandler, RdpsndDvc, RdpsndDvcState};
use ironrdp_rdpsnd::pdu::{AudioFormat, PitchPdu, QualityMode, VolumePdu};
use ironrdp_rdpsnd_native::cpal::RdpsndBackend;
use ironrdp_svc::{SvcClientProcessor, SvcMessage, SvcProcessor};

// MS-RDPEA uses 16-bit body lengths. Allow room for headers and legacy
// WaveInfo + Wave pairs, even if the clipboard permits much bigger messages.
pub(super) const MAX_AUDIO_MESSAGE: usize = 128 * 1024;

/// One local mute switch per connection, shared by every transport it offers.
#[derive(Clone, Debug, Default)]
pub struct Playback {
    legacy: Arc<Stream<RdpsndBackend>>,
    dynamic: Arc<Stream<RdpsndBackend>>,
}

impl Playback {
    pub fn muted(&self) -> bool {
        self.legacy.muted.load(Ordering::Relaxed)
    }

    pub fn set_muted(&self, muted: bool) {
        self.legacy.set_muted(muted);
        self.dynamic.set_muted(muted);
    }

    pub(super) fn channels(&self) -> (StaticAudio, DynamicAudio, DynamicAudio) {
        // Only a wave starts a stream. The two dynamic channels share one
        // format table and decoder, independent of the static fallback.
        let start = Instant::now();
        let legacy = Rdpsnd::new(self.legacy.handler())
            .with_quality_mode(QualityMode::Dynamic)
            .with_clock(Box::new(move || start.elapsed()));
        let playback = RdpsndDvcState::new(self.dynamic.handler())
            .with_quality_mode(QualityMode::Dynamic)
            .with_clock(Box::new(move || start.elapsed()));
        (
            StaticAudio(legacy),
            DynamicAudio(playback.channel()),
            DynamicAudio(playback.lossy_channel()),
        )
    }
}

/// Bound fragmented sound packets before IronRDP retains or decodes them.
#[derive(Debug)]
pub(super) struct StaticAudio(Rdpsnd);
ironrdp_core::impl_as_any!(StaticAudio);
impl SvcClientProcessor for StaticAudio {}

impl SvcProcessor for StaticAudio {
    fn channel_name(&self) -> ChannelName {
        self.0.channel_name()
    }

    fn max_message_size(&self) -> Option<usize> {
        Some(MAX_AUDIO_MESSAGE)
    }

    fn process(&mut self, payload: &[u8]) -> PduResult<Vec<SvcMessage>> {
        self.0.process(payload)
    }
}

#[derive(Debug)]
pub(super) struct DynamicAudio(RdpsndDvc);
ironrdp_core::impl_as_any!(DynamicAudio);
impl DvcClientProcessor for DynamicAudio {}

impl DvcProcessor for DynamicAudio {
    fn channel_name(&self) -> &str {
        self.0.channel_name()
    }

    fn max_message_size(&self) -> Option<usize> {
        Some(MAX_AUDIO_MESSAGE)
    }

    fn start(&mut self, id: u32) -> PduResult<Vec<DvcMessage>> {
        self.0.start(id)
    }

    fn process(&mut self, id: u32, payload: &[u8]) -> PduResult<Vec<DvcMessage>> {
        self.0.process(id, payload)
    }

    fn close(&mut self, id: u32) {
        self.0.close(id);
    }
}

#[derive(Debug, Default)]
struct Stream<T> {
    muted: AtomicBool,
    device: Mutex<T>,
}

impl<T: RdpsndClientHandler + 'static> Stream<T> {
    fn device(&self) -> MutexGuard<'_, T> {
        self.device.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn handler(self: &Arc<Self>) -> Box<dyn RdpsndClientHandler> {
        Box::new(Output {
            formats: self.device().get_formats().to_vec(),
            stream: self.clone(),
        })
    }

    fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        if muted {
            // Flush even if the server pauses and no more waves arrive.
            self.device().close();
        }
    }
}

#[derive(Debug)]
struct Output<T> {
    // The handler API borrows the fallback list beyond the device lock.
    formats: Vec<AudioFormat>,
    stream: Arc<Stream<T>>,
}

impl<T: RdpsndClientHandler + 'static> RdpsndClientHandler for Output<T> {
    fn get_formats(&self) -> &[AudioFormat] {
        &self.formats
    }

    fn choose_formats(&self, offered: &[AudioFormat]) -> Vec<AudioFormat> {
        self.stream.device().choose_formats(offered)
    }

    fn wave(&mut self, format: &AudioFormat, timestamp: u32, data: Cow<'_, [u8]>) {
        let mut device = self.stream.device();
        // Check under the same lock as close so an in-flight wave cannot
        // reopen the stream after mute. IronRDP still confirms each block.
        if !self.stream.muted.load(Ordering::Relaxed) {
            device.wave(format, timestamp, data);
        }
    }

    fn playback_latency(&self) -> Duration {
        self.stream.device().playback_latency()
    }

    // Don't advertise volume or pitch control. In particular, on Windows
    // changing the WASAPI application volume also changes other sessions.
    fn set_volume(&mut self, _: VolumePdu) {}
    fn set_pitch(&mut self, _: PitchPdu) {}

    fn close(&mut self) {
        self.stream.device().close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Default)]
    struct Buffer(Vec<u8>);

    impl RdpsndClientHandler for Buffer {
        fn get_formats(&self) -> &[AudioFormat] {
            &[]
        }

        fn wave(&mut self, _: &AudioFormat, _: u32, data: Cow<'_, [u8]>) {
            self.0.extend_from_slice(&data);
        }

        fn set_volume(&mut self, _: VolumePdu) {}
        fn set_pitch(&mut self, _: PitchPdu) {}

        fn close(&mut self) {
            self.0.clear();
        }
    }

    #[test]
    fn mute_flushes_the_queue_and_unmute_only_plays_new_samples() {
        let stream = Arc::new(Stream::<Buffer>::default());
        let mut output = stream.handler();
        let native = RdpsndBackend::new();
        let format = &native.get_formats()[0];
        output.wave(format, 0, Cow::Borrowed(&[1, 2]));
        assert_eq!(stream.device().0, [1, 2]);
        stream.set_muted(true);
        assert!(stream.device().0.is_empty());
        output.wave(format, 1, Cow::Borrowed(&[3, 4]));
        assert!(stream.device().0.is_empty());
        stream.set_muted(false);
        output.wave(format, 2, Cow::Borrowed(&[5, 6]));
        assert_eq!(stream.device().0, [5, 6]);
    }
}
