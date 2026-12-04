//! Shared collection intervals and bounded probes used by the native backends.

use chrono::{DateTime, Utc};
use std::time::Duration;

pub(crate) const HARDWARE_REFRESH_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

pub(crate) fn hardware_refresh_delay(at: DateTime<Utc>, now: DateTime<Utc>) -> Duration {
    (now - at).to_std().map_or(Duration::ZERO, |age| {
        HARDWARE_REFRESH_INTERVAL.saturating_sub(age)
    })
}

pub(crate) mod command;
pub(crate) mod gpu;

pub(crate) mod overlay_networks;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hardware_cache_expires_at_twenty_four_hours() {
        let now = Utc::now();
        let day = chrono::Duration::hours(24);
        let tick = chrono::Duration::milliseconds(1);
        assert_eq!(
            hardware_refresh_delay(now - day + tick, now),
            Duration::from_millis(1)
        );
        assert_eq!(hardware_refresh_delay(now - day, now), Duration::ZERO);
        assert_eq!(hardware_refresh_delay(now + tick, now), Duration::ZERO);
    }
}
