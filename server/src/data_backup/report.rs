use super::node::{Entry, Kind, Manifest, display_bytes};
use super::*;
use base64::Engine as _;
use std::collections::BTreeSet;

pub(super) const PAGE_SIZE: usize = 200;

#[derive(Default, Serialize)]
pub(super) struct Summary {
    left_entries: usize,
    right_entries: usize,
    equal: usize,
    changed: usize,
    only_left: usize,
    only_right: usize,
    unsupported: usize,
    pages: usize,
}

#[derive(Serialize)]
pub(super) struct Difference {
    path: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    left: Option<EntryView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    right: Option<EntryView>,
}

#[derive(Serialize)]
struct EntryView {
    kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
}

impl From<&Entry> for EntryView {
    fn from(entry: &Entry) -> Self {
        Self {
            kind: entry.kind,
            size: matches!(entry.kind, Kind::File | Kind::Symlink).then_some(entry.size),
            sha256: entry.digest.clone(),
            target: entry.link.as_ref().and_then(|target| {
                base64::engine::general_purpose::STANDARD
                    .decode(target)
                    .ok()
                    .map(|decoded| display_bytes(&decoded))
            }),
        }
    }
}

pub(super) struct Report {
    pub summary: Summary,
    pub differences: Vec<Difference>,
}

pub(super) fn compare(left: &Manifest, right: &Manifest, checksums: bool) -> Report {
    let mut summary = Summary {
        left_entries: left.len(),
        right_entries: right.len(),
        ..Summary::default()
    };
    let mut differences = Vec::new();
    let paths: BTreeSet<_> = left.keys().chain(right.keys()).collect();
    for path in paths {
        let before = left.get(path);
        let after = right.get(path);
        let status = match (before, after) {
            (Some(a), _) | (_, Some(a)) if a.kind == Kind::Special => {
                summary.unsupported += 1;
                "unsupported"
            }
            (Some(a), Some(b)) if a.same_content(b, checksums) => {
                summary.equal += 1;
                continue;
            }
            (Some(a), Some(b)) => {
                summary.changed += 1;
                if a.kind == b.kind {
                    "different"
                } else {
                    "type_mismatch"
                }
            }
            (Some(_), None) => {
                summary.only_left += 1;
                "only_left"
            }
            (None, Some(_)) => {
                summary.only_right += 1;
                "only_right"
            }
            (None, None) => continue,
        };
        differences.push(Difference {
            path: display_bytes(path),
            status,
            left: before.map(EntryView::from),
            right: after.map(EntryView::from),
        });
    }
    summary.pages = differences.len().div_ceil(PAGE_SIZE);
    Report {
        summary,
        differences,
    }
}
