//! The controller relays bounded blocks between separately authenticated nodes.
use super::*;

use base64::Engine as _;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};

const SCRIPT: &str = include_str!("../../../deploy/linux/operations/data-backup.py");
const MAX_HEADER: u64 = 2 * 1024 * 1024;
const MAX_ENTRIES: usize = 1_000_000;
const MAX_PATH_BYTES: usize = 128 * 1024 * 1024;
pub(super) const BLOCK: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Directory,
    File,
    Symlink,
    Special,
}

#[derive(Debug, Deserialize)]
pub(super) struct Entry {
    pub path: String,
    pub kind: Kind,
    pub stamp: String,
    pub size: u64,
    pub mode: u32,
    pub mtime: String,
    pub digest: Option<String>,
    pub link: Option<String>,
}

impl Entry {
    pub(super) fn inode(&self) -> &str {
        let mut fields = self.stamp.match_indices(':');
        fields
            .nth(1)
            .map_or(&self.stamp, |(index, _)| &self.stamp[..index])
    }

    pub(super) fn same_content(&self, other: &Self, checksums: bool) -> bool {
        self.kind == other.kind
            && self.size == other.size
            && self.link == other.link
            && (!checksums || self.digest == other.digest)
            && self.kind != Kind::Special
    }
}

pub(super) type Manifest = BTreeMap<Vec<u8>, Entry>;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Reply {
    pub ok: bool,
    pub need: bool,
    pub pulse: bool,
    scanned_bytes: Option<u64>,
    pub used: Option<String>,
    pub stamp: Option<String>,
    pub digest: Option<String>,
    pub snapshots: Vec<String>,
    ancestors: Vec<String>,
    machine: String,
    error: Option<String>,
    rows: Vec<Entry>,
}

pub(super) struct Node {
    io: BufReader<crate::network::MeasuredChannel>,
    session: ssh_transport::SessionLease,
    pub side: &'static str,
    host_key: Vec<u8>,
    pub ancestors: Vec<String>,
    machine: String,
}

impl Node {
    pub(super) fn open(
        endpoint: &Endpoint,
        cancel: &Cancellation,
        side: &'static str,
    ) -> JobResult<Self> {
        let session = ssh_transport::backup(&endpoint.target, &endpoint.auth, cancel)
            .map_err(|error| JobError::ssh(side, &error))?;
        session.set_timeout(90_000);
        let host_key = session
            .host_key()
            .map_or_else(Vec::new, |(key, _)| key.to_vec());
        let mut channel =
            crate::network::ssh_channel(&session).map_err(|_| JobError::connection(side))?;
        channel
            .handle_extended_data(ExtendedData::Ignore)
            .map_err(|_| JobError::connection(side))?;
        let loader = format!(
            "import sys; exec(compile(sys.stdin.buffer.read({}), '<easymanage-backup>', 'exec'))",
            SCRIPT.len()
        );
        channel
            .exec(&format!(
                "exec /usr/bin/nice -n 15 /usr/bin/ionice -c 3 /usr/bin/python3 -I -B -u -c {}",
                shell_quote(&loader)
            ))
            .map_err(|_| JobError::connection(side))?;
        channel
            .write_all(SCRIPT.as_bytes())
            .map_err(|_| JobError::connection(side))?;
        let mut node = Self {
            io: BufReader::with_capacity(64 * 1024, channel),
            session,
            side,
            host_key,
            ancestors: Vec::new(),
            machine: String::new(),
        };
        let info = node.request(&json!({"op": "hello", "root": endpoint.path}))?;
        if info.ancestors.is_empty() {
            return Err(JobError::protocol(side));
        }
        node.ancestors = info.ancestors;
        node.machine = info.machine;
        Ok(node)
    }

    pub(super) fn same_host(&self, other: &Self) -> bool {
        (!self.machine.is_empty() && self.machine == other.machine)
            || (!self.host_key.is_empty() && self.host_key == other.host_key)
    }

    fn send(&mut self, command: &serde_json::Value) -> JobResult<()> {
        serde_json::to_writer(self.io.get_mut(), command)
            .map_err(|_| JobError::connection(self.side))?;
        self.io
            .get_mut()
            .write_all(b"\n")
            .map_err(|_| JobError::connection(self.side))
    }

    fn next(&mut self) -> JobResult<Reply> {
        let mut line = Vec::new();
        let count = (&mut self.io)
            .take(MAX_HEADER)
            .read_until(b'\n', &mut line)
            .map_err(|_| JobError::connection(self.side))?;
        if count == 0 {
            return Err(JobError::connection(self.side));
        }
        if line.last() != Some(&b'\n') {
            return Err(JobError::protocol(self.side));
        }
        let reply: Reply =
            serde_json::from_slice(&line).map_err(|_| JobError::protocol(self.side))?;
        if let Some(message) = reply.error {
            return Err(JobError::new(format!("{}：{message}", self.side)));
        }
        Ok(reply)
    }

    fn answer(&mut self) -> JobResult<Reply> {
        loop {
            let reply = self.next()?;
            if !reply.pulse {
                return Ok(reply);
            }
        }
    }

    pub(super) fn request(&mut self, command: &serde_json::Value) -> JobResult<Reply> {
        self.send(command)?;
        let reply = self.answer()?;
        if !reply.ok {
            return Err(JobError::protocol(self.side));
        }
        Ok(reply)
    }

    pub(super) fn manifest(
        &mut self,
        checksums: bool,
        controls: &Controls,
        progress: &TaskProgress,
        left: bool,
    ) -> JobResult<Manifest> {
        self.send(&json!({"op": "manifest", "checksums": checksums}))?;
        let mut entries = Manifest::new();
        let mut bytes = 0;
        loop {
            controls.check()?;
            let batch = self.next()?;
            if let Some(bytes) = batch.scanned_bytes {
                progress.edit(|value| {
                    if left {
                        value.left_checked_bytes = bytes;
                    } else {
                        value.right_checked_bytes = bytes;
                    }
                });
            }
            if batch.ok {
                return Ok(entries);
            }
            for entry in batch.rows {
                let path = base64::engine::general_purpose::STANDARD
                    .decode(&entry.path)
                    .map_err(|_| JobError::protocol(self.side))?;
                bytes += path.len() + entry.path.len() + entry.link.as_ref().map_or(0, String::len);
                if entries.len() == MAX_ENTRIES || bytes > MAX_PATH_BYTES {
                    return Err(JobError::new(format!(
                        "{}目录清单超过任务资源上限",
                        self.side
                    )));
                }
                if checksums
                    && entry.kind == Kind::File
                    && !entry
                        .digest
                        .as_ref()
                        .is_some_and(|digest| valid_digest(digest))
                {
                    return Err(JobError::protocol(self.side));
                }
                if entries.insert(path, entry).is_some() {
                    return Err(JobError::protocol(self.side));
                }
            }
            progress.edit(|value| {
                if left {
                    value.left_entries = entries.len();
                } else {
                    value.right_entries = entries.len();
                }
            });
        }
    }

    pub(super) fn pull(&mut self, block: &mut [u8]) -> JobResult<()> {
        self.send(&json!({"op": "payload"}))?;
        self.io
            .read_exact(block)
            .map_err(|_| JobError::connection(self.side))
    }

    pub(super) fn negotiate(
        &mut self,
        offset: u64,
        length: usize,
        digest: &str,
    ) -> JobResult<Reply> {
        self.send(&json!({"op": "block", "offset": offset, "length": length, "digest": digest}))?;
        self.answer()
    }

    pub(super) fn push(&mut self, block: &[u8]) -> JobResult<Reply> {
        self.io
            .get_mut()
            .write_all(block)
            .map_err(|_| JobError::connection(self.side))?;
        self.answer()
    }

    pub(super) fn finish(&mut self) {
        self.session.set_timeout(2_000);
        if self.request(&json!({"op": "quit"})).is_ok() {
            self.io.get_mut().confirm_completion();
        }
    }
}

pub(super) fn valid_digest(digest: &str) -> bool {
    digest.len() == 64
        && digest
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(super) fn display_bytes(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) if text.chars().all(|character| !character.is_control()) => text.to_owned(),
        Ok(text) => text.escape_debug().to_string(),
        Err(_) => bytes.escape_ascii().to_string(),
    }
}
