//! `file://` URLs in the app's pages (feature `file-urls`).
//!
//! Electron loads an app's pages from `file://`, so they can show any file of
//! the computer: `<img src="file:///home/me/photo.png">`, a `<video>`, a
//! `background-image`. Here pages come from `tauri://localhost` (or the dev
//! server), where webviews refuse `file://`. The renderer bootstrap
//! (`src/renderer/file-urls.js`) turns such URLs into ones of the server in
//! this module: HTTP on a loopback port, because WebKitGTK plays media from
//! `http` only, not from custom schemes.
//!
//! Who can read files through it: whoever knows the token, 128 random bits
//! that are part of every URL. It is given to the app's own pages only, with
//! their window configuration, and not to a frame of another origin in them
//! (as in Electron, where a page from the web cannot load `file://`). Requests must also name the loopback address as
//! `Host`, so a DNS-rebinding page gets nowhere. `GET` and `HEAD` only, no
//! folder listings.

use std::{
    collections::hash_map::RandomState,
    fs::File,
    hash::{BuildHasher, Hasher},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEAD: u64 = 64 * 1024;

static BASE: OnceLock<Option<String>> = OnceLock::new();

/// `http://127.0.0.1:<port>/<token>`, starting the server on the first call.
/// A `file:` URL's path follows it.
pub fn base() -> Option<&'static str> {
    BASE.get_or_init(|| start().ok()).as_deref()
}

/// `RandomState` is keyed from the operating system's random source once per thread and
/// then counts up, so each half comes from a new thread.
fn token() -> String {
    let half = || {
        std::thread::spawn(|| {
            let mut hasher = RandomState::new().build_hasher();
            hasher.write_u8(0);
            hasher.finish()
        })
        .join()
        .unwrap_or_default()
    };
    format!("{:016x}{:016x}", half(), half())
}

fn start() -> std::io::Result<String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let host = format!("127.0.0.1:{}", listener.local_addr()?.port());
    let token = token();
    let base = format!("http://{host}/{token}");
    std::thread::Builder::new()
        .name("file-urls".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let (host, token) = (host.clone(), token.clone());
                let _ = std::thread::Builder::new()
                    .name("file-urls-request".into())
                    .spawn(move || serve(stream, &host, &token));
            }
        })?;
    Ok(base)
}

struct Head {
    method: String,
    target: String,
    host: Option<String>,
    range: Option<String>,
}

fn read_head(stream: &TcpStream) -> Option<Head> {
    let mut reader = BufReader::new(stream).take(MAX_HEAD);
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let mut head = Head {
        method: parts.next()?.to_string(),
        target: parts.next()?.to_string(),
        host: None,
        range: None,
    };
    loop {
        line.clear();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let text = line.trim_end();
        if text.is_empty() {
            return Some(head);
        }
        if let Some((name, value)) = text.split_once(':') {
            match name.to_ascii_lowercase().as_str() {
                "host" => head.host = Some(value.trim().to_string()),
                "range" => head.range = Some(value.trim().to_string()),
                _ => {}
            }
        }
    }
}

/// The same time for every wrong token of the right length.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |d, (x, y)| d | (x ^ y)) == 0
}

/// The file a request asks for: `/<token>/<percent-encoded path>`.
fn requested(target: &str, token: &str) -> Option<PathBuf> {
    let path = target.split(['?', '#']).next()?.strip_prefix('/')?;
    let (given, path) = path.split_once('/')?;
    if !same(given, token) {
        return None;
    }
    file_path(path)
}

/// `path` is a `file:` URL's, without its leading slash: `home/me/a%20b.png`, `C:/a.png`.
fn file_path(path: &str) -> Option<PathBuf> {
    let bytes = percent_decode(path);
    #[cfg(windows)]
    {
        Some(PathBuf::from(String::from_utf8(bytes).ok()?))
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::ffi::OsStringExt;
        let mut full = vec![b'/'];
        full.extend(bytes);
        Some(PathBuf::from(std::ffi::OsString::from_vec(full)))
    }
}

fn percent_decode(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        match (bytes[i], hex(i + 1), hex(i + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                i += 3;
            }
            (byte, ..) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    out
}

/// `bytes=0-99`, `bytes=100-` or `bytes=-100` of a file of `len` bytes, as first and last byte.
/// `Err`: none of the file. Other forms (several ranges) are answered with the whole file.
fn parse_range(range: &str, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some((first, last)) = range.strip_prefix("bytes=").and_then(|r| r.split_once('-')) else {
        return Ok(None);
    };
    match (first.trim().parse::<u64>(), last.trim().parse::<u64>()) {
        (Ok(first), Ok(last)) if first < len => {
            Ok((first <= last).then_some((first, last.min(len - 1))))
        }
        (Ok(first), Err(_)) if first < len => {
            Ok(last.trim().is_empty().then_some((first, len - 1)))
        }
        (Ok(_), _) => Err(()),
        (Err(_), Ok(count)) if first.trim().is_empty() && count > 0 && len > 0 => {
            Ok(Some((len - count.min(len), len - 1)))
        }
        _ => Ok(None),
    }
}

fn serve(mut stream: TcpStream, host: &str, token: &str) {
    let _ = stream.set_read_timeout(Some(TIMEOUT));
    let _ = stream.set_write_timeout(Some(TIMEOUT));
    let Some(head) = read_head(&stream) else {
        return;
    };
    let _ = answer(&mut stream, &head, host, token);
    let _ = stream.flush();
    let _ = stream.shutdown(std::net::Shutdown::Write);
}

fn empty(stream: &mut TcpStream, status: &str, extra: &str) -> std::io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nAccess-Control-Allow-Origin: *\r\n{extra}Connection: close\r\n\r\n"
    )
}

fn answer(stream: &mut TcpStream, head: &Head, host: &str, token: &str) -> std::io::Result<()> {
    if head.host.as_deref() != Some(host) {
        return empty(stream, "403 Forbidden", "");
    }
    if head.method != "GET" && head.method != "HEAD" {
        return empty(stream, "405 Method Not Allowed", "Allow: GET, HEAD\r\n");
    }
    let Some(path) = requested(&head.target, token) else {
        return empty(stream, "403 Forbidden", "");
    };
    let Some((mut file, len)) = open(&path) else {
        return empty(stream, "404 Not Found", "");
    };
    let range = match head.range.as_deref().map(|range| parse_range(range, len)) {
        Some(Err(())) => {
            let extra = format!("Content-Range: bytes */{len}\r\n");
            return empty(stream, "416 Range Not Satisfiable", &extra);
        }
        Some(Ok(range)) => range,
        None => None,
    };
    let (status, first, count, content_range) = match range {
        Some((first, last)) => (
            "206 Partial Content",
            first,
            last - first + 1,
            format!("Content-Range: bytes {first}-{last}/{len}\r\n"),
        ),
        None => ("200 OK", 0, len, String::new()),
    };
    let mut start = [0; 512];
    let read = file.read(&mut start)?;
    let mime = mime_type(&path, &start[..read]);
    file.seek(SeekFrom::Start(first))?;
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nContent-Length: {count}\r\n{content_range}Accept-Ranges: bytes\r\n\
         Access-Control-Allow-Origin: *\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
    )?;
    if head.method == "GET" {
        std::io::copy(&mut file.take(count), stream)?;
    }
    Ok(())
}

/// Regular files only: opening a named pipe would wait for a writer.
fn open(path: &Path) -> Option<(File, u64)> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    Some((file, len))
}

/// By extension, and for images without one by their first bytes. HTML is not among them:
/// these are resources for pages, not pages.
fn mime_type(path: &Path, start: &[u8]) -> String {
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let known = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        "heic" => "image/heic",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "ogv" => "video/ogg",
        "avi" => "video/x-msvideo",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "js" | "mjs" | "cjs" => "text/javascript",
        "css" => "text/css",
        "json" | "map" => "application/json",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        "vtt" => "text/vtt",
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        // Files saved without an extension (caches, downloads).
        _ => match start {
            [0x89, b'P', b'N', b'G', ..] => "image/png",
            [0xff, 0xd8, 0xff, ..] => "image/jpeg",
            [b'G', b'I', b'F', b'8', ..] => "image/gif",
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
            _ => "application/octet-stream",
        },
    };
    known.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(request: &str) -> (String, Vec<u8>) {
        let base = base().unwrap();
        let host = base[7..].split('/').next().unwrap();
        let mut stream = TcpStream::connect(host).unwrap();
        let token = base.rsplit('/').next().unwrap();
        let request = request.replace("TOKEN", token).replace("HOST", host);
        stream.write_all(request.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.read_to_end(&mut out).unwrap();
        let end = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (
            String::from_utf8_lossy(&out[..end]).into_owned(),
            out[end + 4..].to_vec(),
        )
    }

    #[test]
    #[cfg(unix)]
    fn serves_files_to_those_with_the_token() {
        let dir = std::env::temp_dir().join(format!("file-urls-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a b.mp4"), b"0123456789").unwrap();
        let url = format!("{}/a%20b.mp4", dir.display());

        let (head, body) = get(&format!("GET /TOKEN{url} HTTP/1.1\r\nHost: HOST\r\n\r\n"));
        assert!(
            head.starts_with("HTTP/1.1 200") && head.contains("video/mp4"),
            "{head}"
        );
        assert_eq!(body, b"0123456789");
        let (head, body) = get(&format!(
            "GET /TOKEN{url} HTTP/1.1\r\nHost: HOST\r\nRange: bytes=2-4\r\n\r\n"
        ));
        assert!(
            head.starts_with("HTTP/1.1 206") && head.contains("bytes 2-4/10"),
            "{head}"
        );
        assert_eq!(body, b"234");

        let wrong = "0".repeat(32);
        for (request, status) in [
            (
                format!("GET /{wrong}{url} HTTP/1.1\r\nHost: HOST\r\n\r\n"),
                "403",
            ),
            (
                format!("GET /TOKEN{url} HTTP/1.1\r\nHost: evil.example\r\n\r\n"),
                "403",
            ),
            (format!("GET /TOKEN{url} HTTP/1.1\r\n\r\n"), "403"),
            (
                format!("POST /TOKEN{url} HTTP/1.1\r\nHost: HOST\r\n\r\n"),
                "405",
            ),
            (
                format!("GET /TOKEN{} HTTP/1.1\r\nHost: HOST\r\n\r\n", dir.display()),
                "404",
            ),
            (
                format!("GET /TOKEN{url} HTTP/1.1\r\nHost: HOST\r\nRange: bytes=10-\r\n\r\n"),
                "416",
            ),
        ] {
            let (head, body) = get(&request);
            assert!(
                head.starts_with(&format!("HTTP/1.1 {status}")),
                "{request}: {head}"
            );
            assert!(body.is_empty());
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 10), Ok(Some((0, 9))));
        assert_eq!(parse_range("bytes=5-100", 10), Ok(Some((5, 9))));
        assert_eq!(parse_range("bytes=-3", 10), Ok(Some((7, 9))));
        assert_eq!(parse_range("bytes=-30", 10), Ok(Some((0, 9))));
        assert_eq!(parse_range("bytes=10-", 10), Err(()));
        assert_eq!(parse_range("bytes=0-", 0), Err(()));
        assert_eq!(parse_range("bytes=0-1,4-5", 10), Ok(None));
        assert_eq!(parse_range("lines=1-2", 10), Ok(None));
    }

    #[test]
    fn tokens_differ() {
        assert_ne!(token(), token());
        assert_eq!(token().len(), 32);
    }
}
