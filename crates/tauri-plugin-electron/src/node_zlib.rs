//! Brotli for Node's `zlib` (`node/zlib/<op>` on the synchronous bridge):
//! there is no Brotli in the webview or in the JavaScript deflate library
//! the rest of `zlib` uses. The `brotli` crate is the one Tauri compresses
//! an app's assets with, so it is in every build already; no Cargo feature.

use std::io;

use brotli::enc::backward_references::BrotliEncoderMode;
use brotli::enc::BrotliEncoderParams;
use serde_json::Value;

/// `brotliCompress` (`quality` 0–11, `lgwin` 10–24, `mode` 0 generic / 1 text
/// / 2 font, `sizeHint`) or `brotliDecompress`; the data is the request body.
pub fn run(op: &str, args: &Value, body: &[u8]) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    match op {
        "brotliCompress" => {
            let number = |name: &str| args.get(name).and_then(Value::as_i64);
            let mut params = BrotliEncoderParams::default();
            if let Some(quality) = number("quality") {
                params.quality = quality.clamp(0, 11) as i32;
            }
            if let Some(lgwin) = number("lgwin") {
                params.lgwin = lgwin.clamp(10, 24) as i32;
            }
            params.mode = match number("mode") {
                Some(1) => BrotliEncoderMode::BROTLI_MODE_TEXT,
                Some(2) => BrotliEncoderMode::BROTLI_MODE_FONT,
                _ => BrotliEncoderMode::BROTLI_MODE_GENERIC,
            };
            params.size_hint = number("sizeHint")
                .map(|hint| hint.max(0) as usize)
                .unwrap_or(body.len());
            brotli::BrotliCompress(&mut &body[..], &mut out, &params)?;
        }
        "brotliDecompress" => brotli::BrotliDecompress(&mut &body[..], &mut out)?,
        other => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("unknown zlib operation `{other}`"),
            ))
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn round_trips() {
        let text = "tauri-electron ".repeat(200);
        let packed = run(
            "brotliCompress",
            &json!({ "quality": 5, "mode": 1 }),
            text.as_bytes(),
        )
        .unwrap();
        assert!(packed.len() < text.len() / 4);
        let unpacked = run("brotliDecompress", &Value::Null, &packed).unwrap();
        assert_eq!(unpacked, text.as_bytes());
        assert_eq!(
            run(
                "brotliDecompress",
                &Value::Null,
                &run("brotliCompress", &Value::Null, b"").unwrap()
            )
            .unwrap(),
            b""
        );
    }

    #[test]
    fn rejects_bad_data() {
        assert!(run("brotliDecompress", &Value::Null, b"not brotli at all").is_err());
        assert!(run("gzip", &Value::Null, b"").is_err());
    }
}
