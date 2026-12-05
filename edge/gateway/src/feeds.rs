//! One dial per camera, however many people are watching or recording it.
//!
//! Every live session used to open its own RTSP session, and the recorder
//! another, so a camera recorded and watched by five people was six streams on
//! a recorder that has been measured losing every camera under three extra
//! (docs/LIVE.md). A feed is one dial, fanned out to everybody who wants that
//! stream, and hung up when the last of them leaves.
//!
//! The dial asks for what the recorder stores — four-byte lengths, parameter
//! sets out of band — and a live viewer converts each frame to Annex B with the
//! parameter sets in front of every key frame, which is what a pushed stream
//! has always had done to it. The probe still dials on its own: it counts lost
//! RTP packets, which a feed of access units cannot tell it.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use tokio::sync::broadcast;
use tracing::{info, warn};

use crate::frames::{Frame, FrameSource, Framing, RtspSource, VideoParameters};

/// How many frames a viewer may fall behind before it skips ahead: a few
/// seconds at a camera's frame rate.
const FEED_BUFFER: usize = 256;

/// How often a feed with no frames arriving checks whether anybody is still
/// watching, so a stalled camera is not kept dialled for nobody.
const IDLE_CHECK: Duration = Duration::from_secs(1);

/// The feeds of one gateway, keyed by what is dialled.
#[derive(Clone, Default)]
pub struct Feeds {
    feeds: Arc<Mutex<HashMap<String, Arc<Slot>>>>,
}

/// One camera's feed, or the dial that is about to become it. The lock is held
/// across the dial, which is how a viewer arriving mid-dial waits for it
/// rather than dialling again, and across the hang-up, so nobody joins a feed
/// that is ending.
#[derive(Default)]
struct Slot {
    feed: Arc<tokio::sync::Mutex<Option<Feed>>>,
}

struct Feed {
    frames: broadcast::Sender<Carried>,
    /// The camera's latest description, for a subscriber's first frame.
    parameters: Arc<Mutex<Option<VideoParameters>>>,
}

/// A frame and the description that was current when it was sent. A
/// subscriber still working through frames from before the camera described
/// itself again converts them with the sets they were encoded against.
type Carried = (Frame, Option<Arc<Described>>);

/// A camera's description, with what a viewer needs from it worked out once
/// when it changes rather than on every frame.
#[derive(Debug)]
struct Described {
    parameters: VideoParameters,
    sets: Vec<Vec<u8>>,
    length_size: usize,
}

impl Described {
    fn new(parameters: VideoParameters) -> Arc<Self> {
        Arc::new(Self {
            sets: crate::rtmp::flv::parameter_sets(&parameters.extra_data).unwrap_or_default(),
            length_size: crate::rtmp::flv::nalu_length_size(&parameters.extra_data),
            parameters,
        })
    }
}

impl Feed {
    fn viewer(&self, camera: &str, framing: Framing) -> FeedSource {
        FeedSource {
            frames: self.frames.subscribe(),
            current: self
                .parameters
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
                .map(Described::new),
            camera: camera.to_owned(),
            framing,
        }
    }
}

impl Feeds {
    /// How many cameras the map holds, dialled or being dialled.
    #[cfg(test)]
    fn len(&self) -> usize {
        self.feeds.lock().unwrap_or_else(|p| p.into_inner()).len()
    }

    /// Frames from this camera in the framing asked for: the feed already
    /// running, or a new dial when nobody has one open.
    pub async fn subscribe(
        &self,
        url: &str,
        username: Option<&str>,
        password: Option<&str>,
        framing: Framing,
    ) -> anyhow::Result<Box<dyn FrameSource>> {
        // The credentials are part of what is dialled; the password is not
        // kept, the address and login are enough to tell two dials apart.
        let key = format!("{}\n{url}", username.unwrap_or(""));
        // Fails closed: a URL that cannot be redacted is logged as nothing.
        let camera = crate::rtsp::redacted_endpoint(url).unwrap_or_default();
        let (slot, mut feed) = loop {
            let slot = Arc::clone(self.lock().entry(key.clone()).or_default());
            let feed = Arc::clone(&slot.feed).lock_owned().await;
            // A slot is taken out of the map under its own lock, once nobody is
            // on it. One taken out while this waited for that lock is dead:
            // dialling into it would be a second dial beside the next slot.
            if self
                .lock()
                .get(&key)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                break (slot, feed);
            }
        };
        if let Some(running) = feed.as_ref() {
            info!(camera = %camera, subscribers = running.frames.receiver_count() + 1, ?framing, "joining a feed already dialled");
            return Ok(Box::new(running.viewer(&camera, framing)));
        }
        let source = match RtspSource::open(url, username, password, Framing::Avcc).await {
            Ok(source) => source,
            Err(error) => {
                self.forget(&key, &slot);
                return Err(error);
            }
        };
        let running = Feed {
            frames: broadcast::channel(FEED_BUFFER).0,
            parameters: Arc::new(Mutex::new(source.parameters())),
        };
        let viewer = running.viewer(&camera, framing);
        let frames = running.frames.clone();
        let parameters = Arc::clone(&running.parameters);
        *feed = Some(running);
        drop(feed);
        info!(camera = %camera, ?framing, "dialled the camera");
        let place = Place {
            feeds: self.clone(),
            key,
            slot,
        };
        tokio::spawn(carry(source, frames, parameters, place, camera));
        Ok(Box::new(viewer))
    }

    /// Take a slot out of the map, if it is still the one there. Called with
    /// the slot's lock held and nothing in it.
    fn forget(&self, key: &str, slot: &Arc<Slot>) {
        let mut feeds = self.lock();
        if feeds
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            feeds.remove(key);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Slot>>> {
        self.feeds
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Where a feed lives, so it can take itself out when it ends.
#[derive(Clone)]
struct Place {
    feeds: Feeds,
    key: String,
    slot: Arc<Slot>,
}

impl Place {
    /// Under the slot's lock: end the feed if it is still this one, and take
    /// the slot out of the map.
    async fn clear(&self, frames: Option<&broadcast::Sender<Carried>>) {
        let mut feed = self.slot.feed.lock().await;
        if let (Some(running), Some(frames)) = (feed.as_ref(), frames)
            && running.frames.same_channel(frames)
        {
            *feed = None;
        }
        if feed.is_none() {
            self.feeds.forget(&self.key, &self.slot);
        }
    }
}

/// Reads the camera and hands every frame to whoever is subscribed, until the
/// camera stops or nobody is.
async fn carry(
    mut source: impl FrameSource,
    frames: broadcast::Sender<Carried>,
    parameters: Arc<Mutex<Option<VideoParameters>>>,
    place: Place,
    camera: String,
) {
    let _backstop = ClearOnExit {
        place: place.clone(),
        frames: frames.downgrade(),
    };
    let slot = &place.slot;
    let mut current = parameters
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
        .map(Described::new);
    let mut idle = tokio::time::interval(IDLE_CHECK);
    let why = loop {
        tokio::select! {
            frame = source.next_frame() => match frame {
                Ok(Some(frame)) => {
                    if frame.new_parameters {
                        let described = source.parameters();
                        current = described.clone().map(Described::new);
                        *parameters.lock().unwrap_or_else(|p| p.into_inner()) = described;
                    }
                    // An error means nobody is subscribed; the check below is
                    // the one that decides, under the lock.
                    let _ = frames.send((frame, current.clone()));
                    if frames.receiver_count() == 0 && hang_up_if_unwatched(slot, &frames).await {
                        break "the last subscriber left";
                    }
                }
                Ok(None) => break "the camera ended the stream",
                Err(error) => {
                    warn!(camera = %camera, %error, "a feed lost the camera");
                    break "the camera stopped answering";
                }
            },
            _ = idle.tick() => {
                if frames.receiver_count() == 0 && hang_up_if_unwatched(slot, &frames).await {
                    break "the last subscriber left";
                }
            }
        }
    };
    // However it ended, nobody may join this feed from here on: the next
    // subscriber dials afresh. Dropping the sender ends everybody still on it.
    place.clear(Some(&frames)).await;
    info!(camera = %camera, why, "hung up the feed");
}

/// The cleanup at the end of `carry`, for the exit that skips it: a panic in
/// the RTSP stack. The slot's own copy of the sender is the last thing keeping
/// the channel open, so without this every subscriber would wait on it for
/// good and every later one would join it.
struct ClearOnExit {
    place: Place,
    frames: broadcast::WeakSender<Carried>,
}

impl Drop for ClearOnExit {
    fn drop(&mut self) {
        let place = self.place.clone();
        let frames = self.frames.clone();
        // A lock that cannot be awaited in a destructor, so it is taken in a
        // task. A slot already cleared, or holding a newer feed, is left as is.
        tokio::spawn(async move { place.clear(frames.upgrade().as_ref()).await });
    }
}

/// Under the slot's lock, so a viewer cannot join between the count and the
/// hang-up.
async fn hang_up_if_unwatched(slot: &Slot, frames: &broadcast::Sender<Carried>) -> bool {
    let mut feed = slot.feed.lock().await;
    if frames.receiver_count() > 0 {
        return false;
    }
    *feed = None;
    true
}

/// One subscriber's view of a feed.
struct FeedSource {
    frames: broadcast::Receiver<Carried>,
    /// The description of the last frame handed out.
    current: Option<Arc<Described>>,
    camera: String,
    framing: Framing,
}

impl FeedSource {
    /// The feed carries AVCC. A browser needs Annex B with SPS and PPS in
    /// front of every key frame, or it receives the stream and decodes none
    /// of it, so those are taken from the parameters the camera described.
    fn framed(&self, frame: Frame) -> Frame {
        if self.framing == Framing::Avcc {
            return frame;
        }
        let (sets, length_size) = match self.current.as_deref() {
            Some(described) => (described.sets.as_slice(), described.length_size),
            // Nothing has described the stream yet. Convert the framing
            // anyway: a decoder handed start codes can wait for the sets.
            None => (&[][..], 4),
        };
        Frame {
            data: crate::rtmp::flv::to_annex_b(&frame.data, length_size, sets, frame.keyframe)
                .into(),
            ..frame
        }
    }
}

#[async_trait::async_trait]
impl FrameSource for FeedSource {
    async fn next_frame(&mut self) -> anyhow::Result<Option<Frame>> {
        loop {
            match self.frames.recv().await {
                Ok((frame, described)) => {
                    // None only before the camera has described itself at
                    // all; a frame that re-describes it always carries Some.
                    if described.is_some() {
                        self.current = described;
                    }
                    return Ok(Some(self.framed(frame)));
                }
                // This subscriber fell behind the camera. Skipping ahead beats
                // ending the session or the recording, and the next key frame
                // repairs it.
                Err(broadcast::error::RecvError::Lagged(frames)) => {
                    warn!(camera = %self.camera, frames, framing = ?self.framing, "a subscriber fell behind the feed");
                }
                Err(broadcast::error::RecvError::Closed) => return Ok(None),
            }
        }
    }

    fn parameters(&self) -> Option<VideoParameters> {
        self.current
            .as_ref()
            .map(|described| described.parameters.clone())
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::Feeds;
    use crate::fake_camera::FakeCamera;
    use crate::frames::{FrameSource as _, Framing};

    async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !done() {
            assert!(tokio::time::Instant::now() < deadline, "{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn two_viewers_of_one_camera_are_one_dial() {
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let mut first = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        let mut second = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        assert!(first.next_frame().await.unwrap().is_some());
        assert!(second.next_frame().await.unwrap().is_some());
        assert_eq!(
            camera.plays(),
            1,
            "the second viewer dialled the camera again"
        );
    }

    #[tokio::test]
    async fn viewers_arriving_during_the_dial_wait_for_it_instead_of_dialling() {
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let (first, second) = tokio::join!(
            feeds.subscribe(&camera.url, None, None, Framing::AnnexB),
            feeds.subscribe(&camera.url, None, None, Framing::AnnexB),
        );
        let (mut first, mut second) = (first.unwrap(), second.unwrap());
        assert!(first.next_frame().await.unwrap().is_some());
        assert!(second.next_frame().await.unwrap().is_some());
        assert_eq!(camera.plays(), 1, "two viewers at once were two dials");
    }

    #[tokio::test]
    async fn the_camera_is_hung_up_when_the_last_viewer_leaves() {
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let mut first = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        let mut second = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        assert!(first.next_frame().await.unwrap().is_some());
        drop(first);

        // One viewer left: the other is still watching, over the same dial.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(second.next_frame().await.unwrap().is_some());
        assert_eq!(camera.streaming(), 1);

        drop(second);
        eventually(
            "nobody is watching and the camera is still streaming",
            || camera.streaming() == 0,
        )
        .await;

        // The next viewer gets a dial of their own, not a dead feed.
        let mut again = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        assert!(again.next_frame().await.unwrap().is_some());
        assert_eq!(camera.plays(), 2);
    }

    #[tokio::test]
    async fn a_camera_that_ends_its_stream_ends_every_viewer() {
        let camera = FakeCamera::start(false).await.unwrap();
        let feeds = Feeds::default();
        let mut first = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        let mut second = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        for viewer in [&mut first, &mut second] {
            let ended = tokio::time::timeout(Duration::from_secs(10), async {
                while viewer.next_frame().await.unwrap().is_some() {}
            })
            .await;
            assert!(
                ended.is_ok(),
                "a viewer kept waiting on a camera that had stopped"
            );
        }
    }

    /// A source that dies the way a bug in the RTSP stack would.
    struct Panics;

    #[async_trait::async_trait]
    impl crate::frames::FrameSource for Panics {
        async fn next_frame(&mut self) -> anyhow::Result<Option<crate::frames::Frame>> {
            panic!("the camera's stream blew up");
        }
        fn parameters(&self) -> Option<crate::frames::VideoParameters> {
            None
        }
    }

    #[tokio::test]
    async fn a_feed_that_panics_ends_its_viewers_and_is_not_joined_again() {
        // Nothing else would ever close this channel: viewers would wait on
        // it for good, and every later viewer of the camera would join it.
        let slot = std::sync::Arc::new(super::Slot::default());
        let feed = super::Feed {
            frames: tokio::sync::broadcast::channel(super::FEED_BUFFER).0,
            parameters: Default::default(),
        };
        let mut viewer = feed.viewer("cam", super::Framing::AnnexB);
        let frames = feed.frames.clone();
        let parameters = std::sync::Arc::clone(&feed.parameters);
        *slot.feed.lock().await = Some(feed);
        let _ = tokio::spawn(super::carry(
            Panics,
            frames,
            parameters,
            super::Place {
                feeds: super::Feeds::default(),
                key: "cam".into(),
                slot: std::sync::Arc::clone(&slot),
            },
            "cam".into(),
        ))
        .await;

        let ended = tokio::time::timeout(Duration::from_secs(2), viewer.next_frame()).await;
        assert!(
            matches!(ended, Ok(Ok(None))),
            "a viewer of a feed that panicked was left waiting"
        );
        assert!(
            slot.feed.lock().await.is_none(),
            "the next viewer would join a feed nobody is carrying"
        );
    }

    /// A camera whose description changes between two key frames.
    struct Redescribes {
        script: std::collections::VecDeque<(crate::frames::Frame, crate::frames::VideoParameters)>,
        current: Option<crate::frames::VideoParameters>,
    }

    #[async_trait::async_trait]
    impl crate::frames::FrameSource for Redescribes {
        async fn next_frame(&mut self) -> anyhow::Result<Option<crate::frames::Frame>> {
            Ok(self.script.pop_front().map(|(frame, parameters)| {
                self.current = Some(parameters);
                frame
            }))
        }
        fn parameters(&self) -> Option<crate::frames::VideoParameters> {
            self.current.clone()
        }
    }

    fn described(sps: &[u8], pps: &[u8]) -> crate::frames::VideoParameters {
        let mut avcc = vec![1, sps[1], sps[2], sps[3], 0xff, 0xe1];
        avcc.extend_from_slice(&(sps.len() as u16).to_be_bytes());
        avcc.extend_from_slice(sps);
        avcc.push(1);
        avcc.extend_from_slice(&(pps.len() as u16).to_be_bytes());
        avcc.extend_from_slice(pps);
        crate::frames::VideoParameters {
            rfc6381_codec: format!("avc1.{:02x}{:02x}{:02x}", sps[1], sps[2], sps[3]),
            pixel_dimensions: (320, 240),
            extra_data: avcc,
            frame_rate: None,
        }
    }

    #[tokio::test]
    async fn a_frame_read_late_is_framed_with_the_parameters_it_was_sent_with() {
        // Deferred from utyf's review: the feed kept one copy of the
        // parameters, replaced when the camera described itself again, and a
        // subscriber still working through frames sent before that converted
        // them with the new sets — and a recorder asking for parameters got
        // the new ones for an old key frame.
        let old = described(&[0x67, 0x42, 0xe0, 0x1e], &[0x68, 0xce, 0x3c, 0x80]);
        let new = described(&[0x67, 0x64, 0x00, 0x28], &[0x68, 0xee, 0x3c, 0xb0]);
        let key = |index: u8, new_parameters: bool| crate::frames::Frame {
            data: bytes::Bytes::from(vec![0, 0, 0, 2, 0x65, index]),
            timestamp: i64::from(index) * 3_000,
            clock_rate: 90_000,
            keyframe: true,
            new_parameters,
        };
        let slot = std::sync::Arc::new(super::Slot::default());
        let feed = super::Feed {
            frames: tokio::sync::broadcast::channel(super::FEED_BUFFER).0,
            parameters: std::sync::Arc::new(std::sync::Mutex::new(Some(old.clone()))),
        };
        let mut viewer = feed.viewer("cam", super::Framing::AnnexB);
        let mut recorder = feed.viewer("cam", super::Framing::Avcc);
        let frames = feed.frames.clone();
        let parameters = std::sync::Arc::clone(&feed.parameters);
        *slot.feed.lock().await = Some(feed);
        // Both frames are sent before either subscriber reads one.
        super::carry(
            Redescribes {
                script: [(key(0, false), old.clone()), (key(1, true), new.clone())].into(),
                current: Some(old.clone()),
            },
            frames,
            parameters,
            super::Place {
                feeds: super::Feeds::default(),
                key: "cam".into(),
                slot: std::sync::Arc::clone(&slot),
            },
            "cam".into(),
        )
        .await;

        let first = viewer.next_frame().await.unwrap().unwrap();
        assert!(
            first.data.starts_with(&[0, 0, 0, 1, 0x67, 0x42]),
            "the first key frame went out with the newer SPS: {:02x?}",
            &first.data[..8]
        );
        let second = viewer.next_frame().await.unwrap().unwrap();
        assert!(second.data.starts_with(&[0, 0, 0, 1, 0x67, 0x64]));

        recorder.next_frame().await.unwrap().unwrap();
        assert_eq!(
            recorder.parameters(),
            Some(old),
            "the recorder's first key frame"
        );
        recorder.next_frame().await.unwrap().unwrap();
        assert_eq!(recorder.parameters(), Some(new));
    }

    /// The NAL unit types in an Annex B frame, in order.
    fn annex_b_types(data: &[u8]) -> Vec<u8> {
        let mut types = Vec::new();
        let mut at = 0;
        while at + 4 < data.len() {
            if data[at..at + 4] == [0, 0, 0, 1] {
                types.push(data[at + 4] & 0x1f);
                at += 4;
            } else {
                at += 1;
            }
        }
        types
    }

    /// The NAL unit types in an AVCC frame, or `None` if the lengths do not
    /// add up to the frame.
    fn avcc_types(data: &[u8]) -> Option<Vec<u8>> {
        let mut types = Vec::new();
        let mut at = 0;
        while at < data.len() {
            let length = u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?) as usize;
            at += 4;
            types.push(*data.get(at)? & 0x1f);
            at += length;
        }
        (at == data.len()).then_some(types)
    }

    async fn first_key_frame(source: &mut dyn crate::frames::FrameSource) -> crate::frames::Frame {
        loop {
            let frame = source.next_frame().await.unwrap().expect("the feed ended");
            if frame.keyframe {
                return frame;
            }
        }
    }

    #[tokio::test]
    async fn a_recorder_and_a_live_viewer_of_one_camera_are_one_dial() {
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let mut recorder = feeds
            .subscribe(&camera.url, None, None, Framing::Avcc)
            .await
            .unwrap();
        let mut viewer = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();

        // Each gets the framing it asked for, off the one dial.
        let stored = first_key_frame(recorder.as_mut()).await;
        let watched = first_key_frame(viewer.as_mut()).await;
        assert!(
            avcc_types(&stored.data).is_some_and(|types| types.contains(&5)),
            "the recorder was not handed length-prefixed NAL units"
        );
        assert!(
            annex_b_types(&watched.data).contains(&5),
            "the viewer was not handed start codes"
        );
        assert!(recorder.parameters().is_some());
        assert_eq!(camera.plays(), 1, "recording and watching were two dials");
    }

    #[tokio::test]
    async fn a_viewer_of_a_shared_dial_gets_parameter_sets_on_every_key_frame() {
        // The camera puts them in the SDP only, so anything in band in front
        // of a key frame was put there by the gateway. Without them a browser
        // receives the stream and decodes none of it.
        let camera = FakeCamera::start_with(false, crate::fake_camera::ParameterSets::SdpOnly)
            .await
            .unwrap();
        let feeds = Feeds::default();
        let mut _recorder = feeds
            .subscribe(&camera.url, None, None, Framing::Avcc)
            .await
            .unwrap();
        let mut viewer = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        let key = first_key_frame(viewer.as_mut()).await;
        let types = annex_b_types(&key.data);
        assert_eq!(
            &types[..2],
            &[7, 8],
            "a key frame without SPS and PPS in front: {types:?}"
        );
        assert_eq!(camera.plays(), 1);
    }

    #[tokio::test]
    async fn a_camera_nobody_watches_leaves_nothing_behind() {
        // A gateway runs for months; every camera ever watched or recorded
        // must not stay in the map once nobody is.
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let mut viewer = feeds
            .subscribe(&camera.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        assert!(viewer.next_frame().await.unwrap().is_some());
        drop(viewer);
        eventually("the camera was not hung up", || camera.streaming() == 0).await;
        eventually("the hung-up camera is still in the map", || {
            feeds.len() == 0
        })
        .await;
    }

    #[tokio::test]
    async fn different_cameras_are_different_dials() {
        let one = FakeCamera::start_endless().await.unwrap();
        let other = FakeCamera::start_endless().await.unwrap();
        let feeds = Feeds::default();
        let mut a = feeds
            .subscribe(&one.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        let mut b = feeds
            .subscribe(&other.url, None, None, Framing::AnnexB)
            .await
            .unwrap();
        assert!(a.next_frame().await.unwrap().is_some());
        assert!(b.next_frame().await.unwrap().is_some());
        assert_eq!((one.plays(), other.plays()), (1, 1));
    }
}
