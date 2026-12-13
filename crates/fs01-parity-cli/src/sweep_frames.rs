use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use fs01_physics::sweep::{
    self, build_empty_sweep_result, encode_final_result_frame, parse_sweep_request_json,
    BatchingBinarySink, CancellationToken, SweepError, SweepGrid, SweepRequest, SweepRunStatus,
};
use serde::Serialize;

const STDOUT_BUFFER_BYTES: usize = 64 * 1024;
static ACTIVE_STDIN_WATCHERS: AtomicUsize = AtomicUsize::new(0);

#[must_use]
pub fn active_stdin_watchers() -> usize {
    ACTIVE_STDIN_WATCHERS.load(Ordering::Acquire)
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct FrameCliError {
    pub code: String,
    pub message: String,
}

impl FrameCliError {
    pub fn sweep_invalid(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_SWEEP_INVALID"),
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_INTERNAL"),
            message: message.into(),
        }
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_IO"),
            message: message.into(),
        }
    }

    #[must_use]
    pub fn to_json_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| {
            String::from("{\"code\":\"E_INTERNAL\",\"message\":\"failed to serialize error\"}")
        })
    }
}

impl From<SweepError> for FrameCliError {
    fn from(err: SweepError) -> Self {
        let code = if err.code.is_empty() {
            String::from("E_SWEEP_INVALID")
        } else {
            err.code
        };
        Self {
            code,
            message: err.message,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct SweepCliOptions {
    pub threads: Option<usize>,
    pub ack_ready: bool,
}

pub fn parse_cli_options(args: &[String]) -> Result<SweepCliOptions, FrameCliError> {
    let mut options = SweepCliOptions::default();
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--ack-ready" {
            options.ack_ready = true;
            index += 1;
            continue;
        }
        let value_str = if let Some(inline) = arg.strip_prefix("--threads=") {
            if inline.is_empty() {
                return Err(FrameCliError::sweep_invalid(
                    "run-sweep-frames: --threads requires a positive integer",
                ));
            }
            index += 1;
            inline
        } else if arg == "--threads" {
            if index + 1 >= args.len() {
                return Err(FrameCliError::sweep_invalid(
                    "run-sweep-frames: --threads requires a positive integer",
                ));
            }
            let val = args[index + 1].as_str();
            index += 2;
            val
        } else {
            return Err(FrameCliError::sweep_invalid(format!(
                "run-sweep-frames: invalid argument {arg}"
            )));
        };
        let parsed = value_str.parse::<usize>().map_err(|_| {
            FrameCliError::sweep_invalid("run-sweep-frames: --threads requires a positive integer")
        })?;
        if parsed == 0 {
            return Err(FrameCliError::sweep_invalid(
                "run-sweep-frames: --threads requires a positive integer",
            ));
        }
        options.threads = Some(parsed);
    }
    Ok(options)
}

pub fn parse_threads(args: &[String]) -> Result<Option<usize>, FrameCliError> {
    Ok(parse_cli_options(args)?.threads)
}

struct FrameStreamState<W: Write> {
    writer: BufWriter<W>,
    broken_pipe: bool,
    io_error: Option<String>,
}

struct FrameStreamWriter<W: Write> {
    state: Mutex<FrameStreamState<W>>,
    cancel_token: CancellationToken,
}

impl<W: Write> FrameStreamWriter<W> {
    fn new(writer: W, cancel_token: CancellationToken) -> Self {
        Self {
            state: Mutex::new(FrameStreamState {
                writer: BufWriter::with_capacity(STDOUT_BUFFER_BYTES, writer),
                broken_pipe: false,
                io_error: None,
            }),
            cancel_token,
        }
    }

    fn write_ready_ack(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.broken_pipe || guard.io_error.is_some() {
            return;
        }
        let write_result = guard
            .writer
            .write_all(&0_u32.to_le_bytes())
            .and_then(|()| guard.writer.flush());
        if let Err(err) = write_result {
            self.cancel_token.cancel();
            if err.kind() == io::ErrorKind::BrokenPipe {
                guard.broken_pipe = true;
            } else {
                guard.io_error = Some(err.to_string());
            }
        }
    }

    fn write_frame(&self, payload: &[u8]) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.broken_pipe || guard.io_error.is_some() {
            return;
        }
        let Ok(frame_len) = u32::try_from(payload.len()) else {
            self.cancel_token.cancel();
            guard.io_error = Some(String::from("sweep frame length exceeds u32::MAX"));
            return;
        };
        let write_result = guard
            .writer
            .write_all(&frame_len.to_le_bytes())
            .and_then(|()| guard.writer.write_all(payload))
            .and_then(|()| guard.writer.flush());
        if let Err(err) = write_result {
            self.cancel_token.cancel();
            if err.kind() == io::ErrorKind::BrokenPipe {
                guard.broken_pipe = true;
            } else {
                guard.io_error = Some(err.to_string());
            }
        }
    }

    fn is_broken_pipe(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .broken_pipe
    }

    fn finish(&self) -> Result<i32, FrameCliError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.broken_pipe {
            return Ok(0);
        }
        if let Some(message) = guard.io_error.take() {
            return Err(FrameCliError::io(message));
        }
        Ok(0)
    }
}

pub fn parse_request_line(line: &str) -> Result<SweepRequest, FrameCliError> {
    if line.trim().is_empty() {
        return Err(FrameCliError::sweep_invalid(
            "empty stdin: expected SweepRequest JSON line",
        ));
    }
    parse_sweep_request_json(line).map_err(FrameCliError::from)
}

pub fn execute_sweep_frames<W: Write + Send>(
    request: SweepRequest,
    grid: SweepGrid,
    cancel_token: CancellationToken,
    threads: Option<usize>,
    writer: W,
) -> Result<i32, FrameCliError> {
    execute_sweep_frames_with_ack(request, grid, cancel_token, threads, false, writer)
}

fn execute_sweep_frames_with_ack<W: Write + Send>(
    request: SweepRequest,
    grid: SweepGrid,
    cancel_token: CancellationToken,
    threads: Option<usize>,
    ack_ready: bool,
    writer: W,
) -> Result<i32, FrameCliError> {
    let pool = match threads {
        Some(num_threads) => Some(
            rayon::ThreadPoolBuilder::new()
                .num_threads(num_threads)
                .build()
                .map_err(|err| {
                    FrameCliError::internal(format!("cannot build sweep thread pool: {err}"))
                })?,
        ),
        None => None,
    };

    let total_cells = grid.len();
    let metric_count = request.metrics.len();
    let stream_writer = Arc::new(FrameStreamWriter::new(writer, cancel_token.clone()));
    if ack_ready {
        stream_writer.write_ready_ack();
    }

    if cancel_token.is_cancelled() {
        let cancelled = build_empty_sweep_result(
            request.run_id.clone(),
            &request,
            grid,
            SweepRunStatus::Cancelled,
            None,
        );
        let final_frame = encode_final_result_frame(&cancelled).map_err(FrameCliError::from)?;
        stream_writer.write_frame(&final_frame);
        return stream_writer.finish();
    }

    let writer_for_sink = Arc::clone(&stream_writer);
    let sink = BatchingBinarySink::new(
        move |frame| {
            writer_for_sink.write_frame(&frame);
        },
        total_cells,
        metric_count,
    );

    let run_res = match pool {
        Some(ref custom_pool) => {
            custom_pool.install(|| sweep::run_native_with_sink(&request, &cancel_token, &sink))
        }
        None => sweep::run_native_with_sink(&request, &cancel_token, &sink),
    };
    sink.flush().map_err(FrameCliError::from)?;

    if stream_writer.is_broken_pipe() {
        return Ok(0);
    }

    match run_res {
        Ok(result) => {
            let final_frame = encode_final_result_frame(&result).map_err(FrameCliError::from)?;
            stream_writer.write_frame(&final_frame);
        }
        Err(err) => {
            let failed = build_empty_sweep_result(
                request.run_id.clone(),
                &request,
                grid,
                SweepRunStatus::Failed,
                Some(err),
            );
            let final_frame = encode_final_result_frame(&failed).map_err(FrameCliError::from)?;
            stream_writer.write_frame(&final_frame);
        }
    }

    stream_writer.finish()
}

struct ActiveWatcherCounterGuard;

impl ActiveWatcherCounterGuard {
    fn enter() -> Self {
        ACTIVE_STDIN_WATCHERS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for ActiveWatcherCounterGuard {
    fn drop(&mut self) {
        ACTIVE_STDIN_WATCHERS.fetch_sub(1, Ordering::AcqRel);
    }
}

struct StdinWatchGuard {
    stop: Arc<AtomicBool>,
    done: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

impl StdinWatchGuard {
    fn spawn<R: Read + Send + 'static>(
        mut buf_reader: BufReader<R>,
        watcher_token: CancellationToken,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let done = Arc::new((Mutex::new(false), Condvar::new()));
        let stop_thread = Arc::clone(&stop);
        let done_thread = Arc::clone(&done);
        let (started_tx, started_rx) = std::sync::mpsc::sync_channel::<()>(1);

        let handle = std::thread::Builder::new()
            .name(String::from("sweep-stdin-watch"))
            .spawn(move || {
                let _counter = ActiveWatcherCounterGuard::enter();
                let _ = started_tx.send(());
                let mut buf = [0_u8; 64];
                while !stop_thread.load(Ordering::Acquire) {
                    match buf_reader.read(&mut buf) {
                        Ok(_) => {
                            if !stop_thread.load(Ordering::Acquire) {
                                watcher_token.cancel();
                            }
                            break;
                        }
                        Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                        Err(err)
                            if matches!(
                                err.kind(),
                                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                            ) =>
                        {
                            if stop_thread.load(Ordering::Acquire) {
                                break;
                            }
                            if err.kind() == io::ErrorKind::WouldBlock {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            continue;
                        }
                        Err(_) => {
                            if !stop_thread.load(Ordering::Acquire) {
                                watcher_token.cancel();
                            }
                            break;
                        }
                    }
                }
                let (lock, cvar) = &*done_thread;
                let mut finished = lock.lock().unwrap_or_else(|e| e.into_inner());
                *finished = true;
                cvar.notify_all();
            })
            .ok();

        if handle.is_some() {
            let _ = started_rx.recv();
        } else {
            let (lock, cvar) = &*done;
            let mut finished = lock.lock().unwrap_or_else(|e| e.into_inner());
            *finished = true;
            cvar.notify_all();
        }

        Self { stop, done, handle }
    }
}

impl Drop for StdinWatchGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let (lock, cvar) = &*self.done;
        let finished = {
            let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            let (guard, _) = cvar
                .wait_timeout_while(guard, Duration::from_millis(100), |done| !*done)
                .unwrap_or_else(|e| e.into_inner());
            *guard
        };
        if finished {
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }
}

pub fn run_with_io<R, W>(reader: R, args: &[String], writer: W) -> Result<i32, FrameCliError>
where
    R: Read + Send + 'static,
    W: Write + Send,
{
    let options = parse_cli_options(args)?;
    let mut buf_reader = BufReader::new(reader);
    let mut request_line = String::new();
    let read_bytes = buf_reader.read_line(&mut request_line).map_err(|err| {
        FrameCliError::sweep_invalid(format!("failed to read SweepRequest from stdin: {err}"))
    })?;
    if read_bytes == 0 {
        return Err(FrameCliError::sweep_invalid(
            "empty stdin: expected SweepRequest JSON line",
        ));
    }

    let request = parse_request_line(&request_line)?;
    let grid = SweepGrid::new(&request).map_err(FrameCliError::from)?;
    let cancel_token = CancellationToken::new();
    let has_buffered_trailing = !buf_reader.buffer().is_empty();
    let hit_eof_on_first_line = !request_line.ends_with('\n');
    let _watcher = if has_buffered_trailing || hit_eof_on_first_line {
        cancel_token.cancel();
        None
    } else {
        Some(StdinWatchGuard::spawn(buf_reader, cancel_token.clone()))
    };

    execute_sweep_frames_with_ack(
        request,
        grid,
        cancel_token,
        options.threads,
        options.ack_ready,
        writer,
    )
}

pub fn run_stdio(args: &[String]) -> Result<i32, FrameCliError> {
    run_with_io(io::stdin(), args, io::stdout())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::io::Cursor;
    use std::sync::mpsc;
    use fs01_physics::sweep::{
        SWEEP_CELL_BATCH_FLUSH_SIZE, SWEEP_FINAL_FRAME_VERSION, SWEEP_FRAME_CELL_BATCH,
        SWEEP_FRAME_FINAL_RESULT,
    };

    fn sample_request_json(run_id: &str, nx: usize, ny: usize) -> String {
        serde_json::json!({
            "runId": run_id,
            "base": {
                "vehicle": {},
                "setup": {},
                "boundary": {
                    "speedKph": 160,
                    "targetLatG": 0.0,
                    "slopeDeg": 0.0,
                    "bankDeg": 0.0,
                    "surfaceGrip": 1.75,
                    "speedHold": true
                },
                "excitation": null
            },
            "axes": [
                {
                    "path": "setup.torsionRateF",
                    "start": 1000.0,
                    "end": 1800.0,
                    "count": nx
                },
                {
                    "path": "setup.torsionRateR",
                    "start": 1200.0,
                    "end": 2200.0,
                    "count": ny
                }
            ],
            "metrics": ["trimLatGAbs", "peakLatG", "minRideHeightMm"],
            "stepHz": 500,
            "seed": 42
        })
        .to_string()
    }

    fn parse_length_prefixed_frames(bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        let mut offset = 0;
        while offset < bytes.len() {
            assert!(
                offset + 4 <= bytes.len(),
                "truncated frame length prefix at offset {offset}"
            );
            let len = u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
            offset += 4;
            assert!(
                offset + len <= bytes.len(),
                "truncated frame payload at offset {offset}: expected {len} bytes"
            );
            frames.push(bytes[offset..offset + len].to_vec());
            offset += len;
        }
        assert_eq!(offset, bytes.len());
        frames
    }

    fn align8(n: usize) -> usize {
        let rem = n & 7;
        if rem == 0 {
            n
        } else {
            n + (8 - rem)
        }
    }

    struct ChannelReader {
        rx: mpsc::Receiver<Vec<u8>>,
        buf: Vec<u8>,
        pos: usize,
    }

    impl ChannelReader {
        fn new() -> (mpsc::Sender<Vec<u8>>, Self) {
            let (tx, rx) = mpsc::channel();
            (
                tx,
                Self {
                    rx,
                    buf: Vec::new(),
                    pos: 0,
                },
            )
        }
    }

    impl Read for ChannelReader {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            while self.pos >= self.buf.len() {
                match self.rx.recv_timeout(Duration::from_millis(5)) {
                    Ok(chunk) => {
                        if chunk.is_empty() {
                            return Ok(0);
                        }
                        self.buf = chunk;
                        self.pos = 0;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err(io::Error::from(io::ErrorKind::TimedOut));
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(0),
                }
            }
            let available = &self.buf[self.pos..];
            let to_copy = available.len().min(out.len());
            out[..to_copy].copy_from_slice(&available[..to_copy]);
            self.pos += to_copy;
            Ok(to_copy)
        }
    }

    struct SharedBufferWriter {
        inner: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for SharedBufferWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.inner
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct BrokenPipeWriter;

    impl Write for BrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed pipe"))
        }

        fn flush(&mut self) -> io::Result<()> {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed pipe"))
        }
    }

    #[test]
    fn valid_sweep_streams_binary_frames_matching_wire_spec_and_sequential_physics() {
        let json = sample_request_json("frames-4x5", 4, 5);
        let parsed_req = parse_request_line(&json).expect("valid request");
        let seq_expected = sweep::run_sequential(&parsed_req, &CancellationToken::new())
            .expect("sequential reference");

        let (tx, reader) = ChannelReader::new();
        tx.send(format!("{json}\n").into_bytes())
            .expect("send request line");

        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = SharedBufferWriter {
            inner: Arc::clone(&out_buf),
        };
        let args = vec![
            String::from("--ack-ready"),
            String::from("--threads"),
            String::from("2"),
        ];
        let exit_code = run_with_io(reader, &args, writer).expect("streaming sweep succeeds");
        assert_eq!(exit_code, 0);
        assert_eq!(
            active_stdin_watchers(),
            0,
            "run_with_io must join sweep-stdin-watch before returning even while stdin sender remains open"
        );
        drop(tx);

        let raw_bytes = out_buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
        assert_eq!(&raw_bytes[..4], &[0, 0, 0, 0]);
        let frames = parse_length_prefixed_frames(&raw_bytes[4..]);
        assert!(frames.len() >= 3);

        let batch_frames = &frames[..frames.len() - 1];
        let final_frame = frames.last().expect("final frame");

        let mut seen_cells = HashSet::new();
        let mut prev_completed = 0_usize;
        let metric_count = parsed_req.metrics.len();
        let total = 20_usize;
        for batch in batch_frames {
            assert!(batch.len() >= 16);
            assert_eq!(batch[0], SWEEP_FRAME_CELL_BATCH);
            assert_eq!(batch[1], 0);
            let cell_count = u16::from_le_bytes(batch[2..4].try_into().unwrap()) as usize;
            let completed = u32::from_le_bytes(batch[4..8].try_into().unwrap()) as usize;
            let frame_total = u32::from_le_bytes(batch[8..12].try_into().unwrap()) as usize;
            let frame_metrics = u32::from_le_bytes(batch[12..16].try_into().unwrap()) as usize;
            assert!(cell_count > 0 && cell_count <= SWEEP_CELL_BATCH_FLUSH_SIZE);
            assert_eq!(frame_total, total);
            assert_eq!(frame_metrics, metric_count);
            assert!(completed >= prev_completed);
            assert!(completed <= total);
            prev_completed = completed;

            let record_bytes = 8 + metric_count * 8;
            assert_eq!(batch.len(), 16 + cell_count * record_bytes);
            let mut offset = 16;
            for _ in 0..cell_count {
                let cell_index =
                    u32::from_le_bytes(batch[offset..offset + 4].try_into().unwrap()) as usize;
                let status = u16::from_le_bytes(batch[offset + 4..offset + 6].try_into().unwrap());
                let outcome = batch[offset + 6];
                let reserved = batch[offset + 7];
                assert!(cell_index < total);
                assert_eq!(reserved, 0);
                assert_eq!(status, seq_expected.cell_status[cell_index]);
                assert_eq!(outcome, seq_expected.cell_outcome[cell_index]);
                assert!(seen_cells.insert(cell_index));
                offset += 8;
                for m in 0..metric_count {
                    let val = f64::from_bits(u64::from_le_bytes(
                        batch[offset + m * 8..offset + (m + 1) * 8]
                            .try_into()
                            .unwrap(),
                    ));
                    assert_eq!(
                        val.to_bits(),
                        seq_expected.metrics[m].values[cell_index].to_bits()
                    );
                }
                offset += metric_count * 8;
            }
        }
        assert_eq!(seen_cells.len(), total);
        assert_eq!(prev_completed, total);

        assert!(final_frame.len() >= 32);
        assert_eq!(final_frame[0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(final_frame[1], 0);
        assert_eq!(
            u16::from_le_bytes(final_frame[2..4].try_into().unwrap()),
            SWEEP_FINAL_FRAME_VERSION
        );
        let nx = u32::from_le_bytes(final_frame[4..8].try_into().unwrap()) as usize;
        let ny = u32::from_le_bytes(final_frame[8..12].try_into().unwrap()) as usize;
        let final_metrics = u32::from_le_bytes(final_frame[12..16].try_into().unwrap()) as usize;
        let final_completed = u32::from_le_bytes(final_frame[16..20].try_into().unwrap()) as usize;
        let step_hz = u32::from_le_bytes(final_frame[20..24].try_into().unwrap());
        let meta_len = u32::from_le_bytes(final_frame[24..28].try_into().unwrap()) as usize;
        let header_reserved = u32::from_le_bytes(final_frame[28..32].try_into().unwrap());
        assert_eq!((nx, ny, final_metrics, final_completed), (4, 5, 3, 20));
        assert_eq!(step_hz, 500);
        assert_eq!(header_reserved, 0);

        let meta_end = align8(32 + meta_len);
        assert!(final_frame[32 + meta_len..meta_end]
            .iter()
            .all(|&b| b == 0));
        let meta: serde_json::Value =
            serde_json::from_slice(&final_frame[32..32 + meta_len]).expect("valid meta json");
        assert_eq!(meta["runId"], "frames-4x5");
        assert_eq!(meta["inputHash"], seq_expected.input_hash);
        assert_eq!(meta["sweepRequestHash"], seq_expected.sweep_request_hash);
        assert_eq!(meta["seed"], 42);
        assert!(meta["error"].is_null());
        assert_eq!(meta["axes"].as_array().unwrap().len(), 2);
        assert_eq!(meta["metrics"].as_array().unwrap().len(), 3);

        let axes_end = meta_end + (nx + ny) * 8;
        let status_outcome_raw_end = axes_end + total * 3;
        let status_end = align8(status_outcome_raw_end);
        assert_eq!(
            &final_frame[axes_end + total * 2..status_outcome_raw_end],
            seq_expected.cell_outcome.as_slice()
        );
        assert!(final_frame[status_outcome_raw_end..status_end]
            .iter()
            .all(|&b| b == 0));
        let trim_end = align8(status_end + total * 16 + total);
        assert!(final_frame[status_end + total * 16 + total..trim_end]
            .iter()
            .all(|&b| b == 0));
        assert_eq!(final_frame.len(), trim_end + metric_count * total * 8);

        let expected_final_frame =
            encode_final_result_frame(&seq_expected).expect("encode reference final frame");
        assert_eq!(final_frame, &expected_final_frame);
    }

    #[test]
    fn pre_cancelled_and_eof_cancel_emit_cancelled_final_frame() {
        let json = sample_request_json("frames-precancel", 4, 4);
        let request = parse_request_line(&json).expect("valid request");
        let grid = SweepGrid::new(&request).expect("valid grid");
        let token = CancellationToken::new();
        token.cancel();

        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer = SharedBufferWriter {
            inner: Arc::clone(&out_buf),
        };
        let exit_code =
            execute_sweep_frames(request, grid, token, None, writer).expect("pre-cancel succeeds");
        assert_eq!(exit_code, 0);

        let raw_bytes = out_buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let frames = parse_length_prefixed_frames(&raw_bytes);
        assert_eq!(frames.len(), 1);
        let final_frame = &frames[0];
        assert_eq!(final_frame[0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(final_frame[1], 1);
        assert_eq!(
            u16::from_le_bytes(final_frame[2..4].try_into().unwrap()),
            SWEEP_FINAL_FRAME_VERSION
        );
        assert_eq!(u32::from_le_bytes(final_frame[16..20].try_into().unwrap()), 0);

        let eof_json = sample_request_json("frames-eof-cancel", 8, 8);
        let out_eof = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_eof = SharedBufferWriter {
            inner: Arc::clone(&out_eof),
        };
        let exit_eof = run_with_io(
            Cursor::new(eof_json.into_bytes()),
            &[],
            writer_eof,
        )
        .expect("eof cancel succeeds");
        assert_eq!(exit_eof, 0);
        let eof_frames =
            parse_length_prefixed_frames(&out_eof.lock().unwrap_or_else(|e| e.into_inner()));
        let eof_final = eof_frames.last().expect("eof final frame");
        assert_eq!(eof_final[0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(eof_final[1], 1);

        let eof_after_newline_json = sample_request_json("frames-eof-after-nl", 8, 8);
        let (tx_eof, reader_eof) = ChannelReader::new();
        tx_eof
            .send(format!("{eof_after_newline_json}\n").into_bytes())
            .expect("send request line");
        drop(tx_eof);
        let out_eof_nl = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_eof_nl = SharedBufferWriter {
            inner: Arc::clone(&out_eof_nl),
        };
        let exit_eof_nl =
            run_with_io(reader_eof, &[], writer_eof_nl).expect("eof after newline cancels");
        assert_eq!(exit_eof_nl, 0);
        let eof_nl_frames =
            parse_length_prefixed_frames(&out_eof_nl.lock().unwrap_or_else(|e| e.into_inner()));
        let eof_nl_final = eof_nl_frames.last().expect("eof nl final frame");
        assert_eq!(eof_nl_final[0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(eof_nl_final[1], 1);

        let cancel_line_input = format!(
            "{}\ncancel\n",
            sample_request_json("frames-cancel-line", 4, 4)
        );
        let out_line = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer_line = SharedBufferWriter {
            inner: Arc::clone(&out_line),
        };
        let exit_line = run_with_io(
            Cursor::new(cancel_line_input.into_bytes()),
            &[],
            writer_line,
        )
        .expect("cancel line succeeds");
        assert_eq!(exit_line, 0);
        let line_frames =
            parse_length_prefixed_frames(&out_line.lock().unwrap_or_else(|e| e.into_inner()));
        assert_eq!(line_frames.len(), 1);
        assert_eq!(line_frames[0][0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(line_frames[0][1], 1);
        assert_eq!(
            u32::from_le_bytes(line_frames[0][16..20].try_into().unwrap()),
            0
        );
    }

    #[test]
    fn invalid_json_grid_and_args_fail_with_zero_stdout_bytes() {
        for (input, args) in [
            ("{not valid json\n".to_owned(), Vec::<String>::new()),
            (String::new(), Vec::<String>::new()),
            (
                format!("{}\n", sample_request_json("bad-grid", 1, 4)),
                Vec::<String>::new(),
            ),
            (
                format!("{}\n", sample_request_json("bad-threads", 2, 2)),
                vec![String::from("--threads"), String::from("0")],
            ),
        ] {
            let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
            let writer = SharedBufferWriter {
                inner: Arc::clone(&out_buf),
            };
            let err = run_with_io(Cursor::new(input.into_bytes()), &args, writer)
                .expect_err("invalid input must error");
            assert_eq!(err.code, "E_SWEEP_INVALID");
            assert!(out_buf.lock().unwrap_or_else(|e| e.into_inner()).is_empty());
            let encoded: serde_json::Value =
                serde_json::from_str(&err.to_json_line()).expect("valid json error");
            assert_eq!(encoded["code"], "E_SWEEP_INVALID");
            assert!(encoded["message"].as_str().is_some_and(|s| !s.is_empty()));
        }
    }

    #[test]
    fn broken_pipe_cancels_and_exits_cleanly() {
        let json = sample_request_json("frames-broken-pipe", 4, 5);
        let request = parse_request_line(&json).expect("valid request");
        let grid = SweepGrid::new(&request).expect("valid grid");
        let token = CancellationToken::new();
        let exit_code =
            execute_sweep_frames(request, grid, token.clone(), Some(2), BrokenPipeWriter)
                .expect("broken pipe exits cleanly");
        assert_eq!(exit_code, 0);
        assert!(token.is_cancelled());
    }
}
