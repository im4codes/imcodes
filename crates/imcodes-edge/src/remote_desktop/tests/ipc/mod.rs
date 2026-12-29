#[allow(unused_imports)]
use super::*;
#[allow(unused_imports)]
use std::fs;
#[allow(unused_imports)]
use tokio::io::AsyncWriteExt;
#[allow(unused_imports)]
use uuid::Uuid;

#[cfg(unix)]
async fn read_frame_or_server_err<R, T, E>(
    reader: &mut BufReader<R>,
    max_bytes: usize,
    server_task: tokio::task::JoinHandle<Result<T, E>>,
    label: &str,
) -> (String, tokio::task::JoinHandle<Result<T, E>>)
where
    R: tokio::io::AsyncRead + Unpin,
    E: std::fmt::Debug,
{
    match read_bounded_jsonl_line(reader, max_bytes)
        .await
        .unwrap_or_else(|e| panic!("{label}: failed reading frame: {e}"))
    {
        Some(line) => (line, server_task),
        None => match server_task.await {
            Ok(Ok(_)) => panic!("{label}: server task exited Ok without sending frame"),
            Ok(Err(err)) => {
                panic!("{label}: server closed stream before sending frame; server error: {err:?}")
            }
            Err(join_err) => {
                panic!("{label}: server task panicked before sending frame: {join_err}")
            }
        },
    }
}

fn sample_capability() -> &'static str {
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}

fn sample_prepare(sid: &str, mode: &str, epoch: u64) -> Value {
    json!({
        "type": "remote_desktop.prepare",
        "requestId": "req_1",
        "sessionId": sid,
        "capability": sample_capability(),
        "expiresAt": 9_999_999_999_999u64,
        "leaseExpiresAt": 9_999_999_999_999u64,
        "daemonGeneration": 1,
        "mode": mode,
        "inputEpoch": epoch,
        "iceServers": []
    })
}

#[cfg(unix)]
pub(crate) mod short_uds_dir;

mod part1;
mod part2;
mod part3;
mod part4;
