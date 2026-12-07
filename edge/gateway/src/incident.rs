//! Keeping the minutes around a camera going quiet.
//!
//! The gateway is the thing that notices: it is dialling the camera, so it
//! knows before the cloud does. What an investigation wants is not the outage
//! — that is a line in a log — but the video from just before it, which is
//! exactly what a ring buffer has and nothing else does.
//!
//! The pre-roll can be kept the moment the camera goes quiet, because that
//! video already exists. The post-roll cannot: it has not happened yet, so it
//! is remembered and kept once it has.
//! See docs/superpowers/specs/2026-09-23-recording-policies-design.md.

use std::collections::HashMap;

use chrono::{DateTime, Duration, Utc};
use vms_domain::{HealthStatus, KeepRule};

/// How late a camera's going quiet may be noticed and still be anchored at
/// its last video. The probe interval, a DESCRIBE timeout and backoff add up
/// to under a minute here; a ring whose newest video is older than this was
/// not recording when the camera went quiet, and holds some other minute.
const DETECTION_LAG_LIMIT: Duration = Duration::minutes(5);

/// How long the minutes after a camera came back wait for its recorder to
/// resume before they are handed over regardless. The recorder backs off to
/// five minutes between dials; past this, it is not coming.
const RESUME_LIMIT: Duration = Duration::minutes(10);

/// A window of a camera's ring to upload, and when it can be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Keep {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    /// The earliest moment the ring will have all of it.
    pub ready_at: DateTime<Utc>,
}

/// What this gateway has seen each camera doing, and what it still owes.
#[derive(Default)]
pub struct Incidents {
    seen: HashMap<String, HealthStatus>,
    owed: Vec<(String, Keep)>,
    after: Vec<After>,
}

/// Minutes owed after a camera came back. Not a window yet: it starts where
/// the recorder resumed, which can be minutes after the probe saw the camera
/// answer.
struct After {
    camera_id: String,
    back: DateTime<Utc>,
    length: Duration,
    /// When the camera went quiet again, if it did before this was handed
    /// over. Video starting after that belongs to a later comeback.
    quiet_again: Option<DateTime<Utc>>,
}

impl Incidents {
    pub fn new() -> Self {
        Self::default()
    }

    /// Take note of how a camera looks now, and say what should be kept
    /// because of it. Anything that cannot be kept yet is remembered.
    ///
    /// `last_video` is where the camera's ring ends. It is asked only when
    /// the camera has just gone quiet, because the pre-roll is the minute
    /// before the video stopped, not before the probe noticed: on a real NVR
    /// that was 44 seconds later, and the outage took them out of the
    /// minute.
    pub fn observe(
        &mut self,
        camera_id: &str,
        status: &HealthStatus,
        rules: &[KeepRule],
        now: DateTime<Utc>,
        last_video: impl FnOnce() -> Option<DateTime<Utc>>,
    ) {
        let previous = self.seen.insert(camera_id.to_owned(), status.clone());
        let Some(previous) = previous else {
            // First sight of this camera. A gateway that has just started has
            // no ring to speak of and no idea whether this is new, so the
            // honest thing is to learn the state and keep nothing.
            return;
        };
        if went_quiet(&previous, status) {
            for after in &mut self.after {
                if after.camera_id == camera_id && after.quiet_again.is_none() {
                    after.quiet_again = Some(now);
                }
            }
        }
        let quiet_at = if went_quiet(&previous, status) {
            last_video()
                .filter(|end| *end <= now && now - *end <= DETECTION_LAG_LIMIT)
                .unwrap_or(now)
        } else {
            now
        };
        for rule in rules {
            let KeepRule::OnIncident {
                pre_roll_seconds,
                post_roll_seconds,
            } = rule
            else {
                continue;
            };
            let pre = Duration::seconds(i64::from(*pre_roll_seconds));
            let post = Duration::seconds(i64::from(*post_roll_seconds));

            if went_quiet(&previous, status) && pre > Duration::zero() {
                // Already on disk: the only wait is for the segment being
                // written when the camera stopped.
                self.owed.push((
                    camera_id.to_owned(),
                    Keep {
                        from: quiet_at - pre,
                        to: quiet_at,
                        ready_at: now,
                    },
                ));
            }
            if came_back(&previous, status) && post > Duration::zero() {
                self.after.push(After {
                    camera_id: camera_id.to_owned(),
                    back: now,
                    length: post,
                    quiet_again: None,
                });
            }
        }
    }

    /// A keep somebody else decided on — an analysis result, for instance.
    /// It waits in the same queue, because the question is the same one: has
    /// the ring got all of it yet.
    pub fn remember(&mut self, camera_id: &str, keep: Keep) {
        self.owed.push((camera_id.to_owned(), keep));
    }

    /// The windows whose video the ring should now have. They are handed over
    /// once; what the caller does with them is the caller's business.
    ///
    /// `video_since` says where a camera's first video ending after a given
    /// moment starts, which is where its recorder resumed. It is asked only
    /// once the minutes after a comeback could be whole.
    pub fn due(
        &mut self,
        now: DateTime<Utc>,
        video_since: impl Fn(&str, DateTime<Utc>) -> Option<DateTime<Utc>>,
    ) -> Vec<(String, Keep)> {
        let mut due = Vec::new();
        self.after.retain(|after| {
            let (back, length) = (after.back, after.length);
            if back + length > now {
                return true;
            }
            let resumed = video_since(&after.camera_id, back)
                .filter(|resumed| after.quiet_again.is_none_or(|quiet| *resumed < quiet));
            let from = match resumed {
                Some(resumed) => resumed.max(back),
                // Never resumed before the camera went quiet again: nothing
                // will, so it is handed over now and fails where a keep fails.
                None if after.quiet_again.is_some() => back,
                // Never resumed: handed over as it stands, to fail where a
                // keep fails, rather than be carried for ever.
                None if now >= back + length + RESUME_LIMIT => back,
                None => return true,
            };
            // Resumed, but the whole minute is not on disk yet.
            if from + length > now {
                return true;
            }
            due.push((
                after.camera_id.clone(),
                Keep {
                    from,
                    to: from + length,
                    ready_at: from + length,
                },
            ));
            false
        });
        self.owed.retain(|(camera_id, keep)| {
            if keep.ready_at <= now {
                due.push((camera_id.clone(), keep.clone()));
                false
            } else {
                true
            }
        });
        due
    }

    /// A camera nobody reports any more is not worth remembering.
    pub fn forget_missing(&mut self, present: &std::collections::HashSet<String>) {
        self.seen.retain(|camera_id, _| present.contains(camera_id));
        self.owed
            .retain(|(camera_id, _)| present.contains(camera_id));
        self.after
            .retain(|after| present.contains(&after.camera_id));
    }
}

/// Offline is the only status worth cutting video for. Warning means the
/// camera is answering badly, which is a different conversation.
fn went_quiet(previous: &HealthStatus, now: &HealthStatus) -> bool {
    *previous != HealthStatus::Offline && *now == HealthStatus::Offline
}

fn came_back(previous: &HealthStatus, now: &HealthStatus) -> bool {
    *previous == HealthStatus::Offline && *now != HealthStatus::Offline
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule() -> KeepRule {
        KeepRule::OnIncident {
            pre_roll_seconds: 60,
            post_roll_seconds: 30,
        }
    }

    fn no_video() -> Option<DateTime<Utc>> {
        None
    }

    fn no_video_since(_: &str, _: DateTime<Utc>) -> Option<DateTime<Utc>> {
        None
    }

    fn at(seconds: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000 + seconds, 0).expect("a timestamp")
    }

    #[test]
    fn the_minutes_before_a_camera_went_quiet_are_kept() {
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        assert!(
            incidents.due(at(0), no_video_since).is_empty(),
            "nothing has happened yet"
        );

        incidents.observe(
            "cam-1",
            &HealthStatus::Offline,
            &[rule()],
            at(100),
            no_video,
        );
        let due = incidents.due(at(100), no_video_since);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].0, "cam-1");
        assert_eq!(due[0].1.from, at(40), "a minute before the silence");
        assert_eq!(due[0].1.to, at(100));
        assert!(
            incidents.due(at(100), no_video_since).is_empty(),
            "handed over once"
        );
    }

    #[test]
    fn the_pre_roll_ends_where_the_video_did_not_where_the_probe_noticed() {
        // The real NVR on 2026-12-06: video stopped at 10:42:35, the probe
        // gave up on it 44 seconds later, and a minute counted back from the
        // probe kept 19 seconds, because the rest of that minute was the
        // outage itself. The minute wanted is the one before the video
        // stopped.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(100), || {
            Some(at(56))
        });
        let due = incidents.due(at(100), no_video_since);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].1.from, at(-4), "a minute before the last frame");
        assert_eq!(due[0].1.to, at(56));
    }

    #[test]
    fn a_detection_slower_than_the_pre_roll_still_keeps_the_pre_roll() {
        // Counted from the probe, a camera noticed more than a minute late
        // would have had nothing kept at all.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(200), || {
            Some(at(110))
        });
        let due = incidents.due(at(200), no_video_since);
        assert_eq!((due[0].1.from, due[0].1.to), (at(50), at(110)));
    }

    #[test]
    fn video_that_stopped_long_before_is_not_this_incident() {
        // A ring whose newest video is an hour old was not recording when
        // the camera went quiet, so what it holds is not the minute before;
        // keeping it would file an unrelated minute under this incident.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(3600), || {
            Some(at(10))
        });
        let due = incidents.due(at(3600), no_video_since);
        assert_eq!((due[0].1.from, due[0].1.to), (at(3540), at(3600)));
    }

    #[test]
    fn the_ring_is_only_read_when_a_camera_goes_quiet() {
        // Every recorded camera is observed every pass; reading its ring
        // directory each time to answer a question nobody asked is waste.
        let mut incidents = Incidents::new();
        let mut asked = 0;
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), || {
            asked += 1;
            None
        });
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(10), || {
            asked += 1;
            None
        });
        assert_eq!(asked, 0);
    }

    #[test]
    fn what_happens_after_it_comes_back_waits_until_it_has_happened() {
        // The recorder was back before the probe noticed, which is the usual
        // order: the minute after is counted from the probe.
        let resumed_at_195 = |_: &str, _: DateTime<Utc>| Some(at(195));
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );

        assert!(
            incidents.due(at(200), resumed_at_195).is_empty(),
            "the ring cannot hand over video from the future"
        );
        assert!(
            incidents.due(at(220), resumed_at_195).is_empty(),
            "still not all of it"
        );
        let due = incidents.due(at(230), resumed_at_195);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].1.from, at(200));
        assert_eq!(due[0].1.to, at(230));
    }

    #[test]
    fn the_minute_after_starts_where_recording_resumed_not_where_the_probe_saw_it() {
        // The real NVR on 2026-12-06: the probe saw the camera answer at
        // 17:45:52, the recorder was in its backoff and dialled at 17:49:26,
        // and a minute counted from the probe found nothing recorded in it.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(10), no_video);
        incidents.due(at(10), no_video_since);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );

        let resumed = |camera: &str, since: DateTime<Utc>| {
            assert_eq!((camera, since), ("cam-1", at(200)));
            Some(at(414))
        };
        assert!(
            incidents.due(at(230), resumed).is_empty(),
            "nothing recorded yet, and nothing kept"
        );
        assert!(
            incidents.due(at(430), resumed).is_empty(),
            "not all of it yet"
        );
        let due = incidents.due(at(444), resumed);
        assert_eq!(due.len(), 1);
        assert_eq!((due[0].1.from, due[0].1.to), (at(414), at(444)));
    }

    #[test]
    fn a_recorder_that_never_resumes_hands_the_minute_over_in_the_end() {
        // Handed over, it fails loudly where keeps fail, which is better
        // than being remembered for ever.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );
        assert!(incidents.due(at(500), no_video_since).is_empty());
        let due = incidents.due(at(230 + 600), no_video_since);
        assert_eq!(due.len(), 1);
        assert_eq!((due[0].1.from, due[0].1.to), (at(200), at(230)));
    }

    #[test]
    fn the_ring_is_not_read_before_the_minute_after_could_be_whole() {
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );
        let read = std::cell::Cell::new(0);
        incidents.due(at(220), |_: &str, _: DateTime<Utc>| {
            read.set(read.get() + 1);
            None
        });
        assert_eq!(read.get(), 0);
    }

    #[test]
    fn video_after_the_camera_went_quiet_again_belongs_to_the_next_comeback() {
        // Back at 200, quiet again at 250 before the recorder ever dialled,
        // back at 400, recorded from 410. Both comebacks would find the same
        // first video and keep the same minute twice.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );
        incidents.observe(
            "cam-1",
            &HealthStatus::Offline,
            &[rule()],
            at(250),
            no_video,
        );
        // Handed over the moment it is quiet again, beside the minute before
        // that outage.
        let first: Vec<_> = incidents
            .due(at(250), no_video_since)
            .iter()
            .map(|(_, keep)| (keep.from, keep.to))
            .collect();
        assert!(
            first.contains(&(at(200), at(230))),
            "the first comeback never recorded, and says so: {first:?}"
        );
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(400),
            no_video,
        );

        let resumed = |_: &str, _: DateTime<Utc>| Some(at(410));
        let due = incidents.due(at(440), resumed);
        let windows: Vec<_> = due.iter().map(|(_, keep)| (keep.from, keep.to)).collect();
        assert_eq!(
            windows
                .iter()
                .filter(|window| **window == (at(410), at(440)))
                .count(),
            1,
            "the minute after 410 kept once: {windows:?}"
        );
    }

    #[test]
    fn a_camera_taken_off_the_roster_owes_no_minute_after() {
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        incidents.observe(
            "cam-1",
            &HealthStatus::Healthy,
            &[rule()],
            at(200),
            no_video,
        );
        incidents.forget_missing(&std::collections::HashSet::new());
        assert!(incidents.due(at(5000), no_video_since).is_empty());
    }

    #[test]
    fn a_camera_that_stays_broken_is_not_cut_again_every_pass() {
        // Backoff reports an offline camera every interval. One incident is
        // one incident, however many times it is reported.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(10), no_video);
        assert_eq!(incidents.due(at(10), no_video_since).len(), 1);
        for pass in 1..10 {
            incidents.observe(
                "cam-1",
                &HealthStatus::Offline,
                &[rule()],
                at(10 + pass * 10),
                no_video,
            );
            assert!(
                incidents.due(at(10 + pass * 10), no_video_since).is_empty(),
                "pass {pass}"
            );
        }
    }

    #[test]
    fn a_camera_answering_badly_is_not_an_incident() {
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Warning, &[rule()], at(10), no_video);
        assert!(
            incidents.due(at(10), no_video_since).is_empty(),
            "packet loss is not a camera going dark"
        );
    }

    #[test]
    fn the_first_sight_of_a_camera_keeps_nothing() {
        // A gateway that has just started sees every camera for the first
        // time, and has no ring behind it to cut anything out of anyway.
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(0), no_video);
        assert!(incidents.due(at(0), no_video_since).is_empty());
    }

    #[test]
    fn a_policy_without_an_incident_rule_keeps_nothing() {
        let mut incidents = Incidents::new();
        let schedule = KeepRule::Schedule {
            days: 0,
            from_minute: 0,
            to_minute: 60,
        };
        let rules = std::slice::from_ref(&schedule);
        incidents.observe("cam-1", &HealthStatus::Healthy, rules, at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, rules, at(10), no_video);
        assert!(incidents.due(at(10), no_video_since).is_empty());
    }

    #[test]
    fn a_camera_taken_off_the_roster_is_forgotten() {
        let mut incidents = Incidents::new();
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(0), no_video);
        incidents.observe("cam-1", &HealthStatus::Offline, &[rule()], at(10), no_video);
        incidents.forget_missing(&std::collections::HashSet::new());
        assert!(
            incidents.due(at(10), no_video_since).is_empty(),
            "a camera that is gone owes nothing"
        );
        // And it is not remembered as offline either: if it comes back it is
        // a new camera as far as this is concerned.
        incidents.observe("cam-1", &HealthStatus::Healthy, &[rule()], at(20), no_video);
        assert!(incidents.due(at(20), no_video_since).is_empty());
    }
}
