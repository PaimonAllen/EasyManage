use super::node::{BLOCK, Entry, Kind, Manifest, Node, valid_digest};
use super::report::{Report, compare};
use super::*;
use std::collections::BTreeMap;

pub(super) enum Outcome {
    Compared(Report),
    Synced(Vec<String>),
    Discarded(Vec<String>),
}

pub(super) struct Work {
    pub id: Uuid,
    pub mode: Mode,
    pub left: Option<Endpoint>,
    pub right: Endpoint,
    pub controls: Arc<Controls>,
}

impl Work {
    pub(super) fn run(self) -> JobResult<Outcome> {
        for attempt in 1..=3 {
            self.controls.check()?;
            self.controls.progress.replace(Progress {
                attempt,
                ..Progress::default()
            });
            match self.run_attempt() {
                Err(error) if error.retry && attempt < 3 && !self.controls.cancelled() => {
                    self.controls.progress.edit(|p| p.phase = "reconnecting");
                    for _ in 0..(attempt * 10) {
                        self.controls.check()?;
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                result => return result,
            }
        }
        unreachable!()
    }

    fn run_attempt(&self) -> JobResult<Outcome> {
        let Some(source) = &self.left else {
            let mut right = Node::open(&self.right, &self.controls.right, "右侧")?;
            right.request(&json!({"op":"begin", "job": self.id.simple().to_string()}))?;
            self.controls.progress.edit(|p| p.phase = "snapshots");
            let result = right.request(&json!({"op":"finish"}))?;
            right.finish();
            return Ok(Outcome::Discarded(result.snapshots));
        };
        let mut left = Node::open(source, &self.controls.left, "左侧")?;
        let mut right = Node::open(&self.right, &self.controls.right, "右侧")?;
        let same_host =
            left.same_host(&right) || source.target.node_id == self.right.target.node_id;
        if self.mode.is_sync() && same_host && roots_overlap(source, &self.right, &left, &right) {
            return Err(overlap());
        }

        self.controls.progress.edit(|p| {
            p.phase = if self.mode == Mode::Quick {
                "scanning"
            } else {
                "hashing"
            }
        });
        let checksums = self.mode != Mode::Quick;
        let (source_files, target_files) = both(&mut left, &mut right, checksums, &self.controls)?;
        let result = if self.mode.is_sync() {
            if same_host
                && (includes_root(&source_files, &right) || includes_root(&target_files, &left))
            {
                return Err(overlap());
            }
            right.request(&json!({"op":"begin", "job": self.id.simple().to_string()}))?;
            Outcome::Synced(sync(
                &mut left,
                &mut right,
                &source_files,
                &target_files,
                self.mode,
                &self.controls,
            )?)
        } else {
            if self.mode == Mode::Compare {
                self.controls.progress.edit(|p| p.phase = "rechecking");
                let (source_now, target_now) = both(&mut left, &mut right, false, &self.controls)?;
                check_version(&source_files, &source_now, left.side)?;
                check_version(&target_files, &target_now, right.side)?;
            }
            self.controls.progress.edit(|p| p.phase = "saving");
            Outcome::Compared(compare(&source_files, &target_files, checksums))
        };
        left.finish();
        right.finish();
        Ok(result)
    }
}

fn overlap() -> JobError {
    JobError::new("同一节点上的源目录和目标目录不得相同或互相包含")
}

fn roots_overlap(source: &Endpoint, target: &Endpoint, left: &Node, right: &Node) -> bool {
    let source_path = FsPath::new(&source.path);
    let target_path = FsPath::new(&target.path);
    source_path.starts_with(target_path)
        || target_path.starts_with(source_path)
        || left
            .ancestors
            .last()
            .is_some_and(|root| right.ancestors.contains(root))
        || right
            .ancestors
            .last()
            .is_some_and(|root| left.ancestors.contains(root))
}

fn includes_root(files: &Manifest, node: &Node) -> bool {
    node.ancestors.last().is_some_and(|root| {
        files
            .values()
            .any(|entry| entry.kind == Kind::Directory && entry.inode() == root)
    })
}

fn both(
    left: &mut Node,
    right: &mut Node,
    checksums: bool,
    controls: &Controls,
) -> JobResult<(Manifest, Manifest)> {
    std::thread::scope(|scope| {
        let scan_left =
            scope.spawn(|| left.manifest(checksums, controls, &controls.progress, true));
        let scan_right = right.manifest(checksums, controls, &controls.progress, false);
        let scan_left = scan_left
            .join()
            .map_err(|_| JobError::new("左侧目录扫描中断"))?;
        Ok((scan_left?, scan_right?))
    })
}

fn check_version(before: &Manifest, after: &Manifest, side: &str) -> JobResult<()> {
    if before.len() != after.len()
        || before
            .iter()
            .zip(after)
            .any(|((p, a), (q, b))| p != q || a.stamp != b.stamp || a.link != b.link)
    {
        return Err(JobError::new(format!(
            "{side}目录在任务期间发生变化，请检查后重试"
        )));
    }
    Ok(())
}

fn needs_install(source: &Entry, target: Option<&Entry>) -> bool {
    target.is_none_or(|old| !source.same_content(old, true))
}

fn sync(
    left: &mut Node,
    right: &mut Node,
    source: &Manifest,
    target: &Manifest,
    mode: Mode,
    controls: &Controls,
) -> JobResult<Vec<String>> {
    if source
        .values()
        .chain(target.values())
        .any(|item| item.kind == Kind::Special)
    {
        return Err(JobError::new(
            "目录中含套接字、设备或其他特殊文件，请缩小目录范围后重试",
        ));
    }
    let files = source.iter().filter(|(path, item)| {
        item.kind == Kind::File && (mode == Mode::Mirror || needs_install(item, target.get(*path)))
    });
    let archives = target.iter().rev().filter(|(path, item)| {
        source
            .get(*path)
            .is_none_or(|left| !left.same_content(item, true))
    });
    let installs = source
        .iter()
        .filter(|(path, item)| needs_install(item, target.get(*path)));
    controls.progress.edit(|p| {
        p.phase = "transferring";
        p.files = files.clone().count();
        p.total_bytes = files
            .clone()
            .map(|(_, item)| item.size)
            .fold(0u64, u64::saturating_add);
        p.unchanged_files = source
            .values()
            .filter(|item| item.kind == Kind::File)
            .count()
            - p.files;
        p.apply_entries = archives.clone().count() + installs.clone().count();
    });

    let mut buffer = vec![0; usize::try_from(BLOCK).expect("bounded block size")];
    for (path, entry) in files {
        let reusable = target
            .get(path)
            .filter(|old| mode == Mode::Incremental && old.kind == Kind::File);
        copy_file(left, right, entry, reusable, &mut buffer, controls)?;
    }

    controls.progress.edit(|p| p.phase = "rechecking");
    let (source_now, target_now) = both(left, right, false, controls)?;
    check_version(source, &source_now, left.side)?;
    check_version(target, &target_now, right.side)?;
    drop((source_now, target_now));

    controls.progress.edit(|p| p.phase = "applying");
    let mut aliases = BTreeMap::<&str, String>::new();
    for (_, item) in archives {
        controls.check()?;
        let stamp = aliases.get(item.inode()).unwrap_or(&item.stamp);
        let reply = right.request(&json!({
            "op": "archive", "path": item.path, "kind": item.kind, "stamp": stamp,
        }))?;
        if let Some(updated) = reply.stamp {
            aliases.insert(item.inode(), updated);
        }
        controls.progress.edit(|p| p.applied_entries += 1);
    }
    let mut installed = BTreeMap::<&[u8], String>::new();
    for (path, item) in installs {
        controls.check()?;
        let reply = right.request(&json!({
            "op": "install", "path": item.path, "kind": item.kind, "mode": item.mode,
            "mtime": item.mtime, "link": item.link,
        }))?;
        installed.insert(
            path,
            reply.stamp.ok_or_else(|| JobError::protocol(right.side))?,
        );
        controls.progress.edit(|p| p.applied_entries += 1);
    }

    controls.progress.edit(|p| p.phase = "verifying");
    let (source_now, target_now) = both(left, right, false, controls)?;
    check_version(source, &source_now, left.side)?;
    check_destination(
        source,
        target,
        &target_now,
        &installed,
        &aliases,
        right,
        controls,
    )?;
    controls.check()?;
    controls.progress.edit(|p| p.phase = "snapshots");
    let done = right.request(&json!({"op": "finish"}))?;
    Ok(done.snapshots)
}

fn copy_file(
    left: &mut Node,
    right: &mut Node,
    entry: &Entry,
    reusable: Option<&Entry>,
    buffer: &mut [u8],
    controls: &Controls,
) -> JobResult<()> {
    controls.check()?;
    left.request(&json!({"op":"source", "path":entry.path, "stamp":entry.stamp}))?;
    right.request(
        &json!({"op":"prepare", "path":entry.path, "old_stamp":reusable.map(|old| &old.stamp)}),
    )?;
    let mut offset = 0;
    while offset < entry.size {
        controls.check()?;
        let length = (entry.size - offset).min(BLOCK);
        let chunk = &mut buffer[..usize::try_from(length).expect("bounded block size")];
        let response = left.request(&json!({"op":"chunk", "offset":offset, "length":length}))?;
        let digest = response
            .digest
            .as_deref()
            .filter(|sha| valid_digest(sha))
            .ok_or_else(|| JobError::protocol(left.side))?;
        let mut receipt = right.negotiate(offset, chunk.len(), digest)?;
        if receipt.need {
            left.pull(chunk)?;
            receipt = right.push(chunk)?;
        }
        if !receipt.ok || !matches!(receipt.used.as_deref(), Some("sent" | "reused" | "resumed")) {
            return Err(JobError::protocol(right.side));
        }
        controls.progress.edit(|p| match receipt.used.as_deref() {
            Some("sent") => p.sent_bytes = p.sent_bytes.saturating_add(length),
            Some("reused") => p.reused_bytes = p.reused_bytes.saturating_add(length),
            Some("resumed") => p.resumed_bytes = p.resumed_bytes.saturating_add(length),
            _ => {}
        });
        offset += length;
    }
    left.request(&json!({"op":"source_done", "stamp":entry.stamp}))?;
    right.request(&json!({"op":"seal", "size":entry.size, "digest":entry.digest}))?;
    controls.progress.edit(|p| p.processed_files += 1);
    Ok(())
}

fn check_destination(
    source: &Manifest,
    previous: &Manifest,
    actual: &Manifest,
    installed: &BTreeMap<&[u8], String>,
    aliases: &BTreeMap<&str, String>,
    right: &mut Node,
    controls: &Controls,
) -> JobResult<()> {
    let changed = || JobError::new("目标目录在应用变更时被修改，已归档的数据和断点仍可恢复");
    if source.len() != actual.len() {
        return Err(changed());
    }
    for (path, expected) in source {
        controls.check()?;
        let entry = actual
            .get(path)
            .filter(|entry| expected.same_content(entry, false))
            .ok_or_else(changed)?;
        if expected.kind == Kind::Directory {
            continue;
        }
        let stamp = if let Some(installed) = installed.get(path.as_slice()) {
            installed
        } else {
            let before = previous.get(path).ok_or_else(changed)?;
            if aliases.contains_key(before.inode()) && expected.kind == Kind::File {
                right.request(&json!({"op":"verify", "path":expected.path, "stamp":entry.stamp, "digest":expected.digest}))?;
                continue;
            }
            aliases.get(before.inode()).unwrap_or(&before.stamp)
        };
        if &entry.stamp != stamp {
            return Err(changed());
        }
    }
    Ok(())
}
