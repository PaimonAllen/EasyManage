//! Native collector selection. Shared orchestration depends only on the contract.
//! Only implemented and verified platforms are registered here.

pub(crate) mod common;
mod contract;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub(crate) use windows::{NativeCollector, diagnostics, paths};

pub(crate) use contract::PlatformCollector;
#[cfg(target_os = "linux")]
pub(crate) use linux::NativeCollector;
#[cfg(target_os = "linux")]
pub(crate) use linux::paths;

fn fast_sample_is_fresh(
    elapsed: std::time::Duration,
    policy: &easymanage_protocol::CollectionPolicy,
) -> bool {
    let cadence = policy.live_seconds.min(policy.report_seconds);
    elapsed < std::time::Duration::from_millis(cadence * 1000 - 250)
}

/// Keep orchestration dependent on the contract, not Linux's inherent methods.
#[cfg(any(target_os = "linux", target_os = "windows"))]
pub(crate) async fn initialize(
    state_database: &std::path::Path,
    store: &crate::store::Store,
) -> anyhow::Result<NativeCollector> {
    <NativeCollector as PlatformCollector>::initialize(state_database, store).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn overlapping_ticks_reuse_samples_until_the_shorter_lane_is_due() {
        let mut policy = easymanage_protocol::CollectionPolicy::default();
        assert!(fast_sample_is_fresh(Duration::from_millis(749), &policy));
        assert!(!fast_sample_is_fresh(Duration::from_millis(750), &policy));
        policy.live_seconds = 60;
        policy.report_seconds = 5;
        assert!(!fast_sample_is_fresh(Duration::from_secs(5), &policy));
    }
}
