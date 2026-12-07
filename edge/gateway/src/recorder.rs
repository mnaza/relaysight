//! Who is being recorded right now, and keeping that in step with the
//! policies the control plane hands out.
//!
//! A camera set to record continuously gets a task of its own: open the
//! source, feed the ring buffer, and when that ends — a camera rebooting, a
//! publisher leaving — wait and open it again. A camera taken off continuous
//! recording has its task stopped, and one that disappears from the roster
//! does too.
//! See docs/superpowers/specs/2026-09-23-recording-policies-design.md.

use std::{collections::HashMap, sync::Arc, time::Duration};

use tokio::sync::Notify;
use tracing::{info, warn};

use crate::{CameraSource, Config, frames::FrameSource, ringbuffer::Ring};

/// The first wait before opening a source again after it ended or failed.
/// Long enough not to hammer a camera that is rebooting, short enough that a
/// blink costs a few seconds of ring rather than minutes. Each failure after
/// that doubles it, up to the probe's own ceiling (`backoff::DEFAULT_CAP`).
const REOPEN_DELAY: Duration = Duration::from_secs(5);

/// How long a source has to stay open to count as having answered.
const STEADY: Duration = Duration::from_secs(30);

/// When to try a source again, and whether that is worth a line in the
/// journal. A camera gone for hours used to be dialled every thirteen seconds
/// and logged every time, on a device that has no headroom to spare.
#[derive(Default)]
struct Reopen {
    /// Failures since the source last opened.
    failures: u32,
    /// The last one logged, so a repeat stays quiet and a change does not.
    last_error: Option<String>,
    /// Whether opening again after these failures has been logged already. A
    /// camera that answers and hangs up straight away opens every time.
    announced: bool,
}

impl Reopen {
    /// The source did not open, or ended. How long to wait, and whether to log
    /// it: the first failure and any failure that differs from the last.
    fn failed(&mut self, error: &str) -> (Duration, bool) {
        self.failures = self.failures.saturating_add(1);
        let news = self.last_error.as_deref() != Some(error);
        if news {
            self.last_error = Some(error.to_owned());
        }
        let wait =
            crate::backoff::delay_for(REOPEN_DELAY, crate::backoff::DEFAULT_CAP, self.failures);
        (wait, news)
    }

    /// A source that opened has ended, after `lasted`. How long to wait before
    /// opening it again, and whether that is news.
    ///
    /// Only a session that stayed up for `STEADY` starts the count again. One
    /// that ended as soon as it opened is a failure like any other: a camera
    /// that accepts the dial and hangs up at once would otherwise be dialled
    /// every five seconds for as long as it kept doing it.
    fn ended(&mut self, lasted: Duration, error: &str) -> (Duration, bool) {
        if lasted >= STEADY {
            *self = Self::default();
        }
        self.failed(error)
    }

    /// The source opened. How many failures it took, when there were any.
    /// Said once per run of failures: the count carries on until the session
    /// has lasted, so a camera that keeps hanging up is not announced as back
    /// every time it answers.
    fn opened(&mut self) -> Option<u32> {
        if self.failures == 0 || self.announced {
            return None;
        }
        self.announced = true;
        Some(self.failures)
    }
}

struct Running {
    /// What the task was started for. A source whose address or credentials
    /// changed needs a new task, not the old one.
    source: CameraSource,
    stop: Arc<Notify>,
    handle: tokio::task::JoinHandle<()>,
}

/// The set of cameras this gateway is recording continuously.
#[derive(Default)]
pub struct Recorders {
    running: HashMap<String, Running>,
}

impl Recorders {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub fn recording(&self) -> usize {
        self.running.len()
    }

    #[cfg(test)]
    pub fn is_recording(&self, camera_id: &str) -> bool {
        self.running.contains_key(camera_id)
    }

    /// Start, stop and restart tasks until what is running is what was asked
    /// for. Called on every pass, so it has to be cheap when nothing changed.
    pub fn reconcile(&mut self, wanted: &[(String, CameraSource)], config: &Config) {
        let wanted: HashMap<&String, &CameraSource> =
            wanted.iter().map(|(id, source)| (id, source)).collect();

        self.running.retain(|camera_id, running| {
            let keep = match wanted.get(camera_id) {
                // A camera that moved address is a different thing to record.
                Some(source) => {
                    same_source(&running.source, source) && !running.handle.is_finished()
                }
                None => false,
            };
            if !keep {
                running.stop.notify_waiters();
                running.handle.abort();
                info!(camera_id, "stopped recording continuously");
            }
            keep
        });

        for (camera_id, source) in wanted {
            if self.running.contains_key(camera_id) {
                continue;
            }
            match self.start(camera_id.clone(), source.clone(), config) {
                Ok(running) => {
                    self.running.insert(camera_id.clone(), running);
                    info!(camera_id, "recording continuously");
                }
                Err(error) => warn!(camera_id, %error, "could not start recording"),
            }
        }
    }

    /// Stop everything, for a gateway shutting down.
    fn stop_all(&mut self) {
        for (_, running) in self.running.drain() {
            running.stop.notify_waiters();
            running.handle.abort();
        }
    }

    fn start(
        &self,
        camera_id: String,
        source: CameraSource,
        config: &Config,
    ) -> anyhow::Result<Running> {
        let ring = Ring::open(
            &config.recording_dir(),
            &camera_id,
            config.recording_budget_bytes,
        )?;
        let stop = Arc::new(Notify::new());
        let waiting = Arc::clone(&stop);
        let ingest = config.ingest.clone();
        let feeds = config.feeds.clone();
        let task_source = source.clone();
        let task_camera = camera_id.clone();
        let handle = tokio::spawn(async move {
            let mut reopen = Reopen::default();
            loop {
                let wait = match open(&task_source, &ingest, &feeds).await {
                    Ok(mut frames) => {
                        let opened_at = tokio::time::Instant::now();
                        if let Some(attempts) = reopen.opened() {
                            info!(camera_id = %task_camera, attempts, "recording again");
                        }
                        let ended = ring.record(frames.as_mut(), &waiting).await;
                        // How much video this camera can still be asked for,
                        // which is the number an operator wants in the journal
                        // when a clip comes back shorter than they expected.
                        if let Ok(Some((from, to))) = ring.span() {
                            info!(
                                camera_id = %task_camera,
                                seconds = (to - from).num_seconds(),
                                "the ring holds this much"
                            );
                        }
                        // A camera that ended and will not answer backs off, and
                        // so does one that answers and hangs up straight away.
                        let why = match &ended {
                            Ok(()) => "the source ended".to_owned(),
                            Err(error) => error.to_string(),
                        };
                        let (wait, news) = reopen.ended(opened_at.elapsed(), &why);
                        if let (Err(error), true) = (&ended, news) {
                            warn!(
                                camera_id = %task_camera,
                                %error,
                                retrying_in_seconds = wait.as_secs(),
                                "continuous recording ended"
                            );
                        }
                        wait
                    }
                    Err(error) => {
                        let (wait, news) = reopen.failed(&error.to_string());
                        if news {
                            warn!(
                                camera_id = %task_camera,
                                %error,
                                retrying_in_seconds = wait.as_secs(),
                                "could not open a source to record; \
                                 retrying with a longer wait each time, quietly until it changes"
                            );
                        }
                        wait
                    }
                };
                // Either the source ended or it never opened. Wait, unless we
                // are being stopped, in which case leave now.
                tokio::select! {
                    _ = waiting.notified() => break,
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        });
        Ok(Running {
            source,
            stop,
            handle,
        })
    }
}

impl Drop for Recorders {
    /// A gateway that stops reconciling stops recording: leaving tasks writing
    /// into a ring nobody is pruning is how a disk fills.
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// Two sources are the same thing to record when they are the same stream with
/// the same way in.
fn same_source(one: &CameraSource, other: &CameraSource) -> bool {
    one.rtsp_uri == other.rtsp_uri
        && one.push_key == other.push_key
        && one.username == other.username
        && one.password == other.password
}

async fn open(
    source: &CameraSource,
    ingest: &crate::ingest::Ingest,
    feeds: &crate::feeds::Feeds,
) -> anyhow::Result<Box<dyn FrameSource>> {
    match &source.push_key {
        // Already arriving: nothing to dial, and nothing to wait for but a
        // publisher.
        Some(key) => Ok(Box::new(ingest.subscribe(key).ok_or_else(|| {
            anyhow::anyhow!("nothing is publishing to stream key {key}")
        })?)),
        // The same dial anyone watching this stream live is on, or a new one
        // they will join.
        None => {
            feeds
                .subscribe(
                    &source.rtsp_uri,
                    source.username.as_deref(),
                    source.password.as_deref(),
                    // The recorder's framing: four-byte lengths, parameters
                    // out of band, which is what fMP4 stores.
                    crate::frames::Framing::Avcc,
                )
                .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(address: &str) -> CameraSource {
        CameraSource {
            rtsp_uri: address.to_owned(),
            push_key: None,
            live_rtsp_uri: address.to_owned(),
            snapshot_uri: None,
            username: None,
            password: None,
        }
    }

    fn config(dir: &std::path::Path) -> Config {
        let mut config = crate::tests::config("http://127.0.0.1:1");
        config.recording_dir = Some(dir.to_path_buf());
        config
    }

    #[tokio::test]
    async fn what_is_running_follows_what_was_asked_for() {
        let dir = tempfile::tempdir().unwrap();
        let config = config(dir.path());
        let mut recorders = Recorders::new();

        // Nothing asked for, nothing running.
        recorders.reconcile(&[], &config);
        assert_eq!(recorders.recording(), 0);

        // Two cameras on continuous: two tasks, and the ring directories to
        // go with them.
        recorders.reconcile(
            &[
                ("cam-1".into(), source("rtsp://10.0.0.1/stream")),
                ("cam-2".into(), source("rtsp://10.0.0.2/stream")),
            ],
            &config,
        );
        assert_eq!(recorders.recording(), 2);
        assert!(recorders.is_recording("cam-1"));
        assert!(dir.path().join("cam-1").is_dir());

        // One taken off: its task goes, the other is left alone.
        recorders.reconcile(
            &[("cam-2".into(), source("rtsp://10.0.0.2/stream"))],
            &config,
        );
        assert_eq!(recorders.recording(), 1);
        assert!(!recorders.is_recording("cam-1"));
        assert!(recorders.is_recording("cam-2"));

        recorders.stop_all();
        assert_eq!(recorders.recording(), 0);
    }

    async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !done() {
            assert!(tokio::time::Instant::now() < deadline, "{what}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn a_camera_recorded_and_watched_is_dialled_once() {
        // The recorder this was measured on loses every camera under three
        // extra streams (docs/LIVE.md); recording one camera and watching it
        // used to be two.
        let camera = crate::fake_camera::FakeCamera::start_endless()
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let config = config(dir.path());
        let mut recorders = Recorders::new();
        recorders.reconcile(&[("cam-1".into(), source(&camera.url))], &config);
        eventually("the recorder never dialled", || camera.streaming() == 1).await;

        let mut viewer = config
            .feeds
            .subscribe(&camera.url, None, None, crate::frames::Framing::AnnexB)
            .await
            .unwrap();
        assert!(viewer.next_frame().await.unwrap().is_some());
        assert_eq!(
            camera.plays(),
            1,
            "watching a recorded camera dialled it again"
        );

        // Both gone: nothing keeps the camera dialled.
        recorders.stop_all();
        drop(viewer);
        eventually("the camera is still dialled for nobody", || {
            camera.streaming() == 0
        })
        .await;
    }

    #[tokio::test]
    async fn a_camera_that_moved_is_recorded_from_its_new_address() {
        let dir = tempfile::tempdir().unwrap();
        let config = config(dir.path());
        let mut recorders = Recorders::new();
        recorders.reconcile(
            &[("cam-1".into(), source("rtsp://10.0.0.1/stream"))],
            &config,
        );
        let first = recorders.running["cam-1"].source.rtsp_uri.clone();

        recorders.reconcile(
            &[("cam-1".into(), source("rtsp://10.0.0.9/stream"))],
            &config,
        );
        let second = recorders.running["cam-1"].source.rtsp_uri.clone();
        assert_ne!(first, second, "the old task was dialling the old address");
        assert_eq!(recorders.recording(), 1);
        recorders.stop_all();
    }

    #[test]
    fn a_camera_that_keeps_failing_is_dialled_less_and_less_often() {
        // A soak on 2026-12-05 had an NVR drop off the network for hours, and
        // the recorder dialled it every thirteen seconds the whole time.
        let mut reopen = Reopen::default();
        let waits: Vec<u64> = (0..9)
            .map(|_| reopen.failed("RTSP DESCRIBE timeout").0.as_secs())
            .collect();
        assert_eq!(waits, [5, 10, 20, 40, 80, 160, 300, 300, 300]);
    }

    #[test]
    fn an_outage_is_logged_when_it_starts_and_when_it_ends() {
        let mut reopen = Reopen::default();
        assert!(
            reopen.failed("RTSP DESCRIBE timeout").1,
            "the first failure"
        );
        assert!(!reopen.failed("RTSP DESCRIBE timeout").1, "the same again");
        assert!(
            reopen.failed("connection refused").1,
            "a different failure is news"
        );
        assert_eq!(reopen.opened(), Some(3), "how long it was gone");
        assert_eq!(reopen.opened(), None, "an open after an open is not news");
    }

    #[test]
    fn a_camera_that_answers_starts_again_from_the_shortest_wait() {
        let mut reopen = Reopen::default();
        for _ in 0..6 {
            reopen.failed("RTSP DESCRIBE timeout");
        }
        reopen.opened();
        assert_eq!(reopen.ended(STEADY, "receive RTSP media").0, REOPEN_DELAY);
    }

    #[test]
    fn a_camera_that_hangs_up_as_soon_as_it_answers_is_dialled_less_and_less_often() {
        // A camera that accepts the dial and ends the stream at once used to
        // count as one that answered, so the wait went back to five seconds
        // every time and the backoff never began.
        let mut reopen = Reopen::default();
        let waits: Vec<u64> = (0..9)
            .map(|_| {
                reopen.opened();
                reopen
                    .ended(Duration::from_millis(200), "the source ended")
                    .0
                    .as_secs()
            })
            .collect();
        assert_eq!(waits, [5, 10, 20, 40, 80, 160, 300, 300, 300]);
    }

    #[test]
    fn a_camera_that_keeps_hanging_up_is_logged_once() {
        let mut reopen = Reopen::default();
        reopen.failed("RTSP DESCRIBE timeout");
        assert_eq!(reopen.opened(), Some(1), "it answered");
        assert!(
            reopen
                .ended(Duration::from_millis(200), "the source ended")
                .1
        );
        assert_eq!(reopen.opened(), None, "answering again is not news");
        assert!(
            !reopen
                .ended(Duration::from_millis(200), "the source ended")
                .1,
            "nor is hanging up again"
        );
    }

    #[test]
    fn a_session_that_lasted_starts_the_count_again() {
        let mut reopen = Reopen::default();
        for _ in 0..6 {
            reopen.opened();
            reopen.ended(Duration::from_millis(200), "the source ended");
        }
        reopen.opened();
        assert_eq!(reopen.ended(STEADY, "the source ended").0, REOPEN_DELAY);
    }

    #[tokio::test]
    async fn a_camera_id_that_could_name_a_directory_is_refused_rather_than_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let config = config(dir.path());
        let mut recorders = Recorders::new();
        recorders.reconcile(
            &[("../escape".into(), source("rtsp://10.0.0.1/s"))],
            &config,
        );
        assert_eq!(recorders.recording(), 0, "nothing started");
    }
}
