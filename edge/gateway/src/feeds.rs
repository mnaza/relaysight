//! One dial per camera, however many people are watching it live.
//!
//! Every live session used to open its own RTSP session, so five viewers of
//! one camera were five streams on a recorder that has been measured losing
//! every camera under three extra (docs/LIVE.md). A feed is one dial, fanned
//! out to every live session of that camera, and hung up when the last of them
//! leaves. Recording and the probe still dial on their own.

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

/// The live feeds of one gateway, keyed by what is dialled.
#[derive(Clone, Default)]
pub struct LiveFeeds {
    feeds: Arc<Mutex<HashMap<String, Arc<Slot>>>>,
}

/// One camera's feed, or the dial that is about to become it. The lock is held
/// across the dial, which is how a viewer arriving mid-dial waits for it
/// rather than dialling again, and across the hang-up, so nobody joins a feed
/// that is ending.
#[derive(Default)]
struct Slot {
    feed: tokio::sync::Mutex<Option<Feed>>,
}

struct Feed {
    frames: broadcast::Sender<Frame>,
    parameters: Arc<Mutex<Option<VideoParameters>>>,
}

impl Feed {
    fn viewer(&self, camera: &str) -> FeedSource {
        FeedSource {
            frames: self.frames.subscribe(),
            parameters: Arc::clone(&self.parameters),
            camera: camera.to_owned(),
        }
    }
}

impl LiveFeeds {
    /// Frames from this camera, framed for a browser: the feed already running,
    /// or a new dial when nobody is watching it.
    pub async fn subscribe(
        &self,
        url: &str,
        username: Option<&str>,
        password: Option<&str>,
    ) -> anyhow::Result<Box<dyn FrameSource>> {
        // The credentials are part of what is dialled; the password is not
        // kept, the address and login are enough to tell two dials apart.
        let key = format!("{}\n{url}", username.unwrap_or(""));
        // Fails closed: a URL that cannot be redacted is logged as nothing.
        let camera = crate::rtsp::redacted_endpoint(url).unwrap_or_default();
        let slot = Arc::clone(
            self.feeds
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .entry(key)
                .or_default(),
        );
        let mut feed = slot.feed.lock().await;
        if let Some(running) = feed.as_ref() {
            info!(camera = %camera, viewers = running.frames.receiver_count() + 1, "joining a live feed already dialled");
            return Ok(Box::new(running.viewer(&camera)));
        }
        let source = RtspSource::open(url, username, password, Framing::AnnexB).await?;
        let running = Feed {
            frames: broadcast::channel(FEED_BUFFER).0,
            parameters: Arc::new(Mutex::new(source.parameters())),
        };
        let viewer = running.viewer(&camera);
        let frames = running.frames.clone();
        let parameters = Arc::clone(&running.parameters);
        *feed = Some(running);
        drop(feed);
        info!(camera = %camera, "dialled the camera for live view");
        tokio::spawn(carry(source, frames, parameters, slot, camera));
        Ok(Box::new(viewer))
    }
}

/// Reads the camera and hands every frame to whoever is watching, until the
/// camera stops or nobody is.
async fn carry(
    mut source: impl FrameSource,
    frames: broadcast::Sender<Frame>,
    parameters: Arc<Mutex<Option<VideoParameters>>>,
    slot: Arc<Slot>,
    camera: String,
) {
    let _backstop = ClearOnExit {
        slot: Arc::clone(&slot),
        frames: frames.downgrade(),
    };
    let mut idle = tokio::time::interval(IDLE_CHECK);
    let why = loop {
        tokio::select! {
            frame = source.next_frame() => match frame {
                Ok(Some(frame)) => {
                    if frame.new_parameters {
                        *parameters.lock().unwrap_or_else(|p| p.into_inner()) = source.parameters();
                    }
                    // An error means nobody is subscribed; the check below is
                    // the one that decides, under the lock.
                    let _ = frames.send(frame);
                    if frames.receiver_count() == 0 && hang_up_if_unwatched(&slot, &frames).await {
                        break "the last viewer left";
                    }
                }
                Ok(None) => break "the camera ended the stream",
                Err(error) => {
                    warn!(camera = %camera, %error, "live feed lost the camera");
                    break "the camera stopped answering";
                }
            },
            _ = idle.tick() => {
                if frames.receiver_count() == 0 && hang_up_if_unwatched(&slot, &frames).await {
                    break "the last viewer left";
                }
            }
        }
    };
    // However it ended, nobody may join this feed from here on: the next
    // viewer dials afresh. Dropping the sender ends every viewer still on it.
    let mut feed = slot.feed.lock().await;
    if feed
        .as_ref()
        .is_some_and(|f| f.frames.same_channel(&frames))
    {
        *feed = None;
    }
    drop(feed);
    info!(camera = %camera, why, "hung up the live feed");
}

/// The cleanup at the end of `carry`, for the exit that skips it: a panic in
/// the RTSP stack. The slot's own copy of the sender is the last thing keeping
/// the channel open, so without this every viewer would wait on it for good
/// and every later viewer of the camera would join it.
struct ClearOnExit {
    slot: Arc<Slot>,
    frames: broadcast::WeakSender<Frame>,
}

impl Drop for ClearOnExit {
    fn drop(&mut self) {
        let slot = Arc::clone(&self.slot);
        let frames = self.frames.clone();
        // A lock that cannot be awaited in a destructor, so it is taken in a
        // task. A slot already cleared, or holding a newer feed, is left as is.
        tokio::spawn(async move {
            let mut feed = slot.feed.lock().await;
            let ours = match (feed.as_ref(), frames.upgrade()) {
                (Some(running), Some(frames)) => running.frames.same_channel(&frames),
                _ => false,
            };
            if ours {
                *feed = None;
            }
        });
    }
}

/// Under the slot's lock, so a viewer cannot join between the count and the
/// hang-up.
async fn hang_up_if_unwatched(slot: &Slot, frames: &broadcast::Sender<Frame>) -> bool {
    let mut feed = slot.feed.lock().await;
    if frames.receiver_count() > 0 {
        return false;
    }
    *feed = None;
    true
}

/// One live session's view of a feed.
struct FeedSource {
    frames: broadcast::Receiver<Frame>,
    parameters: Arc<Mutex<Option<VideoParameters>>>,
    camera: String,
}

#[async_trait::async_trait]
impl FrameSource for FeedSource {
    async fn next_frame(&mut self) -> anyhow::Result<Option<Frame>> {
        loop {
            match self.frames.recv().await {
                Ok(frame) => return Ok(Some(frame)),
                // This viewer fell behind the camera. Skipping ahead beats
                // ending the session, and the next key frame repairs it.
                Err(broadcast::error::RecvError::Lagged(frames)) => {
                    warn!(camera = %self.camera, frames, "a live viewer fell behind the feed");
                }
                Err(broadcast::error::RecvError::Closed) => return Ok(None),
            }
        }
    }

    fn parameters(&self) -> Option<VideoParameters> {
        self.parameters
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::LiveFeeds;
    use crate::fake_camera::FakeCamera;
    use crate::frames::FrameSource as _;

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
        let feeds = LiveFeeds::default();
        let mut first = feeds.subscribe(&camera.url, None, None).await.unwrap();
        let mut second = feeds.subscribe(&camera.url, None, None).await.unwrap();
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
        let feeds = LiveFeeds::default();
        let (first, second) = tokio::join!(
            feeds.subscribe(&camera.url, None, None),
            feeds.subscribe(&camera.url, None, None),
        );
        let (mut first, mut second) = (first.unwrap(), second.unwrap());
        assert!(first.next_frame().await.unwrap().is_some());
        assert!(second.next_frame().await.unwrap().is_some());
        assert_eq!(camera.plays(), 1, "two viewers at once were two dials");
    }

    #[tokio::test]
    async fn the_camera_is_hung_up_when_the_last_viewer_leaves() {
        let camera = FakeCamera::start_endless().await.unwrap();
        let feeds = LiveFeeds::default();
        let mut first = feeds.subscribe(&camera.url, None, None).await.unwrap();
        let mut second = feeds.subscribe(&camera.url, None, None).await.unwrap();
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
        let mut again = feeds.subscribe(&camera.url, None, None).await.unwrap();
        assert!(again.next_frame().await.unwrap().is_some());
        assert_eq!(camera.plays(), 2);
    }

    #[tokio::test]
    async fn a_camera_that_ends_its_stream_ends_every_viewer() {
        let camera = FakeCamera::start(false).await.unwrap();
        let feeds = LiveFeeds::default();
        let mut first = feeds.subscribe(&camera.url, None, None).await.unwrap();
        let mut second = feeds.subscribe(&camera.url, None, None).await.unwrap();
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
        let mut viewer = feed.viewer("cam");
        let frames = feed.frames.clone();
        let parameters = std::sync::Arc::clone(&feed.parameters);
        *slot.feed.lock().await = Some(feed);
        let _ = tokio::spawn(super::carry(
            Panics,
            frames,
            parameters,
            std::sync::Arc::clone(&slot),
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

    #[tokio::test]
    async fn different_cameras_are_different_dials() {
        let one = FakeCamera::start_endless().await.unwrap();
        let other = FakeCamera::start_endless().await.unwrap();
        let feeds = LiveFeeds::default();
        let mut a = feeds.subscribe(&one.url, None, None).await.unwrap();
        let mut b = feeds.subscribe(&other.url, None, None).await.unwrap();
        assert!(a.next_frame().await.unwrap().is_some());
        assert!(b.next_frame().await.unwrap().is_some());
        assert_eq!((one.plays(), other.plays()), (1, 1));
    }
}
