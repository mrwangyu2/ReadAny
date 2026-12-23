//! Native WebDAV file transfer for large book/cover files.
//!
//! Streams directly between disk and the HTTP server inside Rust so
//! multi-megabyte payloads never enter the webview's JS heap — plugin-http
//! serializes request bodies as JS number arrays on the renderer main
//! thread, which froze the whole app during library sync.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tauri::ipc::Channel;
use tauri_plugin_http::reqwest;

const TRANSFER_TIMEOUT_SECS: u64 = 300;

static DOWNLOAD_INTERRUPTS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

fn download_interrupts() -> &'static Mutex<HashMap<String, String>> {
    DOWNLOAD_INTERRUPTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn take_download_interrupt(download_id: &Option<String>) -> Option<String> {
    let id = download_id.as_ref()?;
    download_interrupts().lock().ok()?.remove(id)
}

fn clear_download_interrupt(download_id: &Option<String>) {
    if let Some(id) = download_id {
        if let Ok(mut map) = download_interrupts().lock() {
            map.remove(id);
        }
    }
}

fn interrupt_error(action: &str) -> String {
    if action == "cancel" {
        "File download cancelled by user".to_string()
    } else {
        "Download paused by user".to_string()
    }
}

#[tauri::command]
pub fn webdav_interrupt_download(download_id: String, action: String) {
    if let Ok(mut map) = download_interrupts().lock() {
        map.insert(download_id, action);
    }
}

fn build_client(allow_insecure: Option<bool>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(TRANSFER_TIMEOUT_SECS));
    if allow_insecure.unwrap_or(false) {
        builder = builder
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true);
    }
    builder
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))
}

fn to_header_map(headers: &HashMap<String, String>) -> reqwest::header::HeaderMap {
    let mut map = reqwest::header::HeaderMap::new();
    for (key, value) in headers {
        if let (Ok(name), Ok(value)) = (
            reqwest::header::HeaderName::from_bytes(key.as_bytes()),
            reqwest::header::HeaderValue::from_str(value),
        ) {
            map.insert(name, value);
        }
    }
    map
}

#[derive(Clone, serde::Serialize)]
pub struct TransferProgress {
    loaded: u64,
    total: u64,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResult {
    status: u16,
    total_bytes: u64,
    bytes_written: u64,
    restarted_from_zero: bool,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadRangeResult {
    status: u16,
}

/// Parse the total length from `Content-Range: bytes 100-199/500`.
fn parse_content_range_total(value: &str) -> Option<u64> {
    let (_, total) = value.rsplit_once('/')?;
    let trimmed = total.trim();
    if trimmed == "*" {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

fn attach_range_header(headers: &mut HashMap<String, String>, resume_from: u64) {
    if resume_from > 0 {
        headers.insert("Range".to_string(), format!("bytes={resume_from}-"));
    }
}

/// Same retry policy as the JS layer: retry transient failures (network
/// errors, 429, 5xx) up to 3 times with exponential backoff; 4xx fails fast.
async fn send_with_retry(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    headers: reqwest::header::HeaderMap,
    body: Option<Vec<u8>>,
) -> Result<reqwest::Response, String> {
    const MAX_ATTEMPTS: u32 = 3;
    const BASE_DELAY_MS: u64 = 500;
    let mut last_error = String::new();
    for attempt in 0..MAX_ATTEMPTS {
        if attempt > 0 {
            let delay = BASE_DELAY_MS * 2u64.pow(attempt - 1);
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let request = if method == reqwest::Method::PUT {
            client.put(url)
        } else if method == reqwest::Method::GET {
            client.get(url)
        } else {
            client.request(method.clone(), url)
        };
        let request = request.headers(headers.clone());
        let request = if let Some(data) = &body {
            request.body(data.clone())
        } else {
            request
        };
        let response = match request.send().await {
            Ok(response) => response,
            Err(e) => {
                last_error = format!("WebDAV {method} failed for {url}: {e}");
                continue;
            }
        };
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        // 416 Range Not Satisfiable is a meaningful resumable-download result;
        // return it to the JS layer so it can verify whether the part is already complete.
        if method == reqwest::Method::GET && status.as_u16() == 416 {
            return Ok(response);
        }
        if status.as_u16() == 429 || status.is_server_error() {
            last_error = format!("WebDAV {method} failed for {url}: {status}");
            continue;
        }
        return Err(format!("WebDAV {method} failed for {url}: {status}"));
    }
    Err(last_error)
}

/// Upload a byte range from a local file via partial PUT (Content-Range).
/// Used for resumable uploads; returns the HTTP status without retrying so the
/// JS layer can detect servers that reject/ignore partial PUT.
#[tauri::command(async)]
pub async fn webdav_upload_file_range(
    url: String,
    file_path: String,
    headers: HashMap<String, String>,
    allow_insecure: Option<bool>,
    offset: u64,
    length: u64,
    total_bytes: u64,
) -> Result<UploadRangeResult, String> {
    const MAX_RANGE_BYTES: u64 = 64 * 1024 * 1024;
    if length == 0 {
        return Ok(UploadRangeResult { status: 200 });
    }
    if length > MAX_RANGE_BYTES {
        return Err(format!(
            "upload range too large: {length} > {MAX_RANGE_BYTES}"
        ));
    }
    let length_usize = length as usize;
    let mut file = tokio::fs::File::open(&file_path)
        .await
        .map_err(|e| format!("failed to open {file_path}: {e}"))?;
    {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|e| format!("failed to seek {file_path}: {e}"))?;
        let mut buffer = vec![0u8; length_usize];
        file.read_exact(&mut buffer)
            .await
            .map_err(|e| format!("failed to read {length} bytes at {offset} from {file_path}: {e}"))?;

        let mut header_map = to_header_map(&headers);
        let content_range = format!(
            "bytes {}-{}/{}",
            offset,
            offset.saturating_add(length).saturating_sub(1),
            total_bytes
        );
        header_map.insert(
            reqwest::header::CONTENT_RANGE,
            reqwest::header::HeaderValue::from_str(&content_range)
                .map_err(|e| format!("invalid content-range: {e}"))?,
        );
        header_map.insert(
            reqwest::header::CONTENT_TYPE,
            reqwest::header::HeaderValue::from_static("application/octet-stream"),
        );
        eprintln!(
            "[webdav_upload] upload.range offset={} length={} total={}",
            offset, length, total_bytes
        );

        let client = build_client(allow_insecure)?;
        let response = client
            .put(&url)
            .headers(header_map)
            .body(buffer)
            .send()
            .await
            .map_err(|e| format!("WebDAV upload range failed for {url}: {e}"))?;
        let status = response.status().as_u16();
        Ok(UploadRangeResult { status })
    }
}

/// Stream a local file to the server via PUT. The file is read on the Rust
/// side; the webview only receives success/failure.
#[tauri::command(async)]
pub async fn webdav_upload_file(
    url: String,
    file_path: String,
    headers: HashMap<String, String>,
    allow_insecure: Option<bool>,
) -> Result<(), String> {
    let client = build_client(allow_insecure)?;
    let data = tokio::fs::read(&file_path)
        .await
        .map_err(|e| format!("failed to read {file_path}: {e}"))?;
    send_with_retry(
        &client,
        reqwest::Method::PUT,
        &url,
        to_header_map(&headers),
        Some(data),
    )
    .await
    .map(|_| ())
}

/// Stream a server file to local disk via GET, reporting progress over the
/// IPC channel (the JS side throttles UI updates).
///
/// When `resume_from > 0` the request sends `Range: bytes=<resume_from>-`:
/// - 206 Partial Content: append to the existing part file (size must match resume_from).
/// - 200 OK: server ignored Range or the file changed -> truncate and restart from 0.
/// - 416 Range Not Satisfiable: returned to JS without touching the file.
#[tauri::command(async)]
pub async fn webdav_download_file(
    url: String,
    file_path: String,
    headers: HashMap<String, String>,
    allow_insecure: Option<bool>,
    resume_from: Option<u64>,
    download_id: Option<String>,
    on_progress: Channel<TransferProgress>,
) -> Result<TransferResult, String> {
    let client = build_client(allow_insecure)?;
    let resume_from = resume_from.unwrap_or(0);
    let mut request_headers = headers;
    attach_range_header(&mut request_headers, resume_from);
    eprintln!(
        "[webdav_download] download.request resumeFrom={} hasRange={}",
        resume_from,
        resume_from > 0
    );

    if let Some(action) = take_download_interrupt(&download_id) {
        return Err(interrupt_error(&action));
    }

    let response_result = send_with_retry(
        &client,
        reqwest::Method::GET,
        &url,
        to_header_map(&request_headers),
        None,
    )
    .await;
    let mut response = match response_result {
        Ok(response) => response,
        Err(error) => {
            if let Some(action) = take_download_interrupt(&download_id) {
                return Err(interrupt_error(&action));
            }
            clear_download_interrupt(&download_id);
            return Err(error);
        }
    };

    if let Some(action) = take_download_interrupt(&download_id) {
        clear_download_interrupt(&download_id);
        return Err(interrupt_error(&action));
    }

    let status = response.status();
    let status_code = status.as_u16();

    if status_code == 416 {
        clear_download_interrupt(&download_id);
        let total = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_content_range_total)
            .unwrap_or(0);
        eprintln!(
            "[webdav_download] download.result status=416 resumeFrom={} totalSize={}",
            resume_from, total
        );
        return Ok(TransferResult {
            status: status_code,
            total_bytes: total,
            bytes_written: 0,
            restarted_from_zero: false,
        });
    }

    if !status.is_success() {
        clear_download_interrupt(&download_id);
        eprintln!(
            "[webdav_download] download.error status={} resumeFrom={} errorCategory=http-4xx",
            status_code, resume_from
        );
        return Err(format!("WebDAV GET failed for {url}: {status}"));
    }

    let content_length = response.content_length().unwrap_or(0);
    let content_range_total = response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_content_range_total);

    let is_partial = status_code == 206 && resume_from > 0;
    let total = if let Some(total) = content_range_total {
        total
    } else if is_partial {
        resume_from.saturating_add(content_length)
    } else {
        content_length
    };

    if let Some(parent) = std::path::Path::new(&file_path).parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("failed to create {parent:?}: {e}"))?;
    }

    let (mut file, start_offset, restarted_from_zero) = if is_partial {
        // Ensure the on-disk part matches the requested Range offset before appending.
        let existing_size = tokio::fs::metadata(&file_path)
            .await
            .map_err(|e| format!("failed to stat resume file {file_path}: {e}"))?
            .len();
        if existing_size != resume_from {
            return Err(format!(
                "Resume offset mismatch for {file_path}: local size {existing_size} != requested {resume_from}"
            ));
        }
        let file = tokio::fs::OpenOptions::new()
            .append(true)
            .open(&file_path)
            .await
            .map_err(|e| format!("failed to open {file_path} for append: {e}"))?;
        (file, resume_from, false)
    } else {
        let restarted = status_code == 200 && resume_from > 0;
        let file = tokio::fs::File::create(&file_path)
            .await
            .map_err(|e| format!("failed to create {file_path}: {e}"))?;
        (file, 0, restarted)
    };

    let mut loaded: u64 = start_offset;
    let mut bytes_written: u64 = 0;
    loop {
        if let Some(action) = take_download_interrupt(&download_id) {
            use tokio::io::AsyncWriteExt;
            let _ = file.flush().await;
            clear_download_interrupt(&download_id);
            eprintln!(
                "[webdav_download] download.interrupted action={} bytesWritten={}",
                action, bytes_written
            );
            return Err(interrupt_error(&action));
        }
        let chunk = response
            .chunk()
            .await
            .map_err(|e| format!("download read failed: {e}"))?;
        let Some(chunk) = chunk else {
            break;
        };
        {
            use tokio::io::AsyncWriteExt;
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("download write failed: {e}"))?;
        }
        let chunk_len = chunk.len() as u64;
        loaded = loaded.saturating_add(chunk_len);
        bytes_written = bytes_written.saturating_add(chunk_len);
        let _ = on_progress.send(TransferProgress { loaded, total });
    }
    {
        use tokio::io::AsyncWriteExt;
        file.flush()
            .await
            .map_err(|e| format!("download flush failed: {e}"))?;
    }
    clear_download_interrupt(&download_id);

    eprintln!(
        "[webdav_download] download.result status={} resumeFrom={} totalSize={} bytesWritten={} writeMode={} restartedFromZero={}",
        status_code,
        resume_from,
        total,
        bytes_written,
        if is_partial { "append" } else { "truncate" },
        restarted_from_zero
    );
    Ok(TransferResult {
        status: status_code,
        total_bytes: total,
        bytes_written,
        restarted_from_zero,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_content_range_total() {
        assert_eq!(parse_content_range_total("bytes 100-199/500"), Some(500));
        assert_eq!(parse_content_range_total("bytes */500"), Some(500));
        assert_eq!(parse_content_range_total("bytes 0-9/*"), None);
        assert_eq!(parse_content_range_total("garbage"), None);
    }

    #[test]
    fn attaches_range_header_only_when_resuming() {
        let mut headers = HashMap::new();
        attach_range_header(&mut headers, 0);
        assert!(!headers.contains_key("Range"));
        attach_range_header(&mut headers, 1024);
        assert_eq!(headers.get("Range").map(String::as_str), Some("bytes=1024-"));
    }
}
