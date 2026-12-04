# Disk benchmark engines

EasyManage uses CrystalDiskMark 8.0.5's four default profiles from CDiskMarkDlg::IsDefaultMode and its best-of-rounds rule in DiskBench.cpp. The Windows worker runs the DiskSpd executable from the official standard edition. The Linux worker runs Microsoft's DiskSpd for Linux with kernel asynchronous I/O. Both measure one worker thread per direction, use aligned unbuffered I/O, and report decimal MB/s. The panel uses two-second samples and initially selects one round and a 64 MiB data file. The measurement duration, preparation and low scheduling priority affect comparisons with desktop defaults.

| Component | Pinned source |
| --- | --- |
| CrystalDiskMark 8.0.5 and presets | [hiyohiyo/CrystalDiskMark, 8eb3bc1](https://github.com/hiyohiyo/CrystalDiskMark/tree/8eb3bc1e155ffbd4cf8633a27c6b751303517cbd) |
| Windows engine | [Official 8.0.5 distribution](https://sourceforge.net/projects/crystaldiskmark/files/8.0.5/) and [author's DiskSpd source](https://github.com/hiyohiyo/diskspd/tree/b6fbca202a4576a5e8ad8dee560c131dd9aeacdd) |
| Linux engine | [microsoft/diskspd-for-linux, aa21cf9](https://github.com/microsoft/diskspd-for-linux/tree/aa21cf9c42f9bbed415e34854ade32114fe6667e) |

The adjacent MIT notices accompany the upstream components. The Linux build uses the distribution's libaio and static C/C++ runtimes. The local patch skips system-wide raw-device inventory used for descriptive output. The actual I/O loop and counters are upstream code. The Windows package contains only the three native engine architectures and notices. Character illustrations and themes are outside the integration.

## Prepare the controller

On a Linux build host with Git, patch, Python 3, g++, static C++ libraries and the libaio development package, run the following as the controller owner. The build pins the source commits and verifies the SHA-256 of the upstream Windows archive before extracting engines. It also compares profiles extracted from the source to the controller's checked-in copy.

~~~sh
python3 deploy/third-party/prepare-disk-benchmark.py \
    --output "$HOME/.easymanage/lib/disk-benchmark"
~~~

For an existing official archive, pass --archive. To use libaio from an extracted development package, pass --libaio-prefix pointing to its usr directory. For Linux ARM64 nodes, run the same build on ARM64 and copy linux-arm64.gz to the controller's engine directory. Windows x86, x64 and ARM64 engines are extracted on either build architecture. EASYMANAGE_BENCHMARK_ROOT can select another absolute directory owned by the service account with mode 0700. Keep the generated notices alongside the engines. Managed nodes receive the engine over their verified SSH channel when a user starts a test.

## Data lifetime

Only a local writable mounted filesystem reported by the selected node is eligible. The worker rechecks the live mount or fixed drive and requires space for the file plus 2 GiB. The configured size limits temporary capacity. A timed sample can rewrite that space repeatedly.

Linux allocates an anonymous O_TMPFILE on the verified mount. DiskSpd inherits a descriptor to that file and receives a parent-death signal if the adapter dies. Windows creates a new protected per-run directory and holds its data file open against replacement while DiskSpd runs. The worker removes the data and executable before confirming release. A separate guard retries after worker termination, and Windows registers the exact per-run paths for deletion at boot before any data is allocated. An empty access-controlled parent directory can remain on a Windows volume. The web panel distinguishes a confirmed release from a lost connection. Results stay in controller memory until a new run for that node or a controller restart.
