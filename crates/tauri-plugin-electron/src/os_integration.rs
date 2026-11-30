//! Small questions to the operating system behind Electron APIs that Tauri
//! has no counterpart for:
//!
//! - `BrowserWindow#setOpacity` (Windows: a layered window's alpha; Electron
//!   has no window opacity on Linux either).
//! - `app.getFileIcon` (Linux: the icon theme's icon for the file's content
//!   type; Windows: the shell's icon).
//! - `app.getApplicationNameForProtocol` / `getApplicationInfoForProtocol`
//!   (Linux: gio's default application for the scheme; Windows: the shell's
//!   association).
//! - `net.resolveHost` / `session.resolveHost` (the system resolver).
//!
//! macOS answers none of the first three yet (NSWindow `alphaValue`,
//! NSWorkspace): the JavaScript side reports them as unimplemented there.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde_json::{json, Value};
use tauri::{AppHandle, Runtime};

/// `win.setOpacity(opacity)`, 0.0 (transparent) to 1.0. Not async: it runs on
/// the main thread, where the window lives.
#[tauri::command]
pub fn set_window_opacity<R: Runtime>(
    app: AppHandle<R>,
    label: String,
    opacity: f64,
) -> Result<(), String> {
    let Some(window) = crate::views::find(&app, &label).map(|w| w.window()) else {
        return Ok(());
    };
    #[cfg(windows)]
    {
        use windows::Win32::{
            Foundation::COLORREF,
            UI::WindowsAndMessaging::{
                GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, GWL_EXSTYLE,
                LWA_ALPHA, WS_EX_LAYERED,
            },
        };
        let hwnd = window.hwnd().map_err(|e| e.to_string())?;
        let alpha = (opacity.clamp(0.0, 1.0) * 255.0).round() as u8;
        // SAFETY: `hwnd` is this app's live window; the calls only change its
        // extended style and layered-window alpha.
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if style & WS_EX_LAYERED.0 as isize == 0 {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
            }
            SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA)
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, opacity);
        Ok(())
    }
}

/// `app.getFileIcon(path, { size })`: a PNG (base64), or null when the system
/// has no icon for it. Not async: GTK and the Windows shell are asked on the
/// main thread.
#[tauri::command]
pub fn file_icon(path: String, size: u32) -> Option<String> {
    let size = size.clamp(8, 256);
    platform::file_icon(&path, size).map(|png| BASE64.encode(png))
}

/// The default application for a URL scheme: `{ name, path, icon }` (icon: a
/// base64 PNG, when there is one). Called on the main thread.
pub fn protocol_application(scheme: &str) -> Option<Value> {
    let valid = !scheme.is_empty()
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
    if !valid {
        return None;
    }
    let (name, path, icon) = platform::protocol_application(scheme)?;
    Some(json!({ "name": name, "path": path, "icon": icon.map(|png| BASE64.encode(png)) }))
}

/// `net.resolveHost(host)`: the addresses the system resolver gives.
#[tauri::command]
pub async fn resolve_host(host: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        let addresses = (host.as_str(), 0)
            .to_socket_addrs()
            .map_err(|e| e.to_string())?;
        let mut list: Vec<String> = Vec::new();
        for address in addresses {
            let ip = address.ip().to_string();
            if !list.contains(&ip) {
                list.push(ip);
            }
        }
        Ok(list)
    })
    .await
    .map_err(|e| e.to_string())?
}

// --- Linux and the BSDs: gio and the GTK icon theme --------------------------------------------

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
mod platform {
    use gtk::gio;
    use gtk::prelude::*;

    fn themed_png(icon: &gio::Icon, size: u32) -> Option<Vec<u8>> {
        let theme = gtk::IconTheme::default()?;
        let info = theme.lookup_by_gicon(icon, size as i32, gtk::IconLookupFlags::FORCE_SIZE)?;
        let pixbuf = info.load_icon().ok()?;
        pixbuf.save_to_bufferv("png", &[]).ok()
    }

    /// Per content type, like Electron on Linux: the file need not exist.
    pub fn file_icon(path: &str, size: u32) -> Option<Vec<u8>> {
        let content_type = if std::path::Path::new(path).is_dir() {
            "inode/directory".to_string()
        } else {
            gio::content_type_guess(Some(path), &[]).0.to_string()
        };
        themed_png(&gio::content_type_get_icon(&content_type), size)
    }

    pub fn protocol_application(scheme: &str) -> Option<(String, String, Option<Vec<u8>>)> {
        let app = gio::AppInfo::default_for_uri_scheme(scheme)?;
        let icon = app.icon().and_then(|icon| themed_png(&icon, 32));
        Some((
            app.name().to_string(),
            app.executable().to_string_lossy().into_owned(),
            icon,
        ))
    }
}

// --- Windows: the shell ---------------------------------------------------------------------------

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use windows::{
        core::{PCWSTR, PWSTR},
        Win32::{
            Graphics::Gdi::{
                CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
                GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
                DIB_RGB_COLORS,
            },
            Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_NORMAL},
            UI::{
                Shell::{
                    AssocQueryStringW, SHGetFileInfoW, ASSOCF_NONE, ASSOCSTR, ASSOCSTR_EXECUTABLE,
                    ASSOCSTR_FRIENDLYAPPNAME, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
                    SHGFI_SMALLICON, SHGFI_USEFILEATTRIBUTES,
                },
                WindowsAndMessaging::{DestroyIcon, DrawIconEx, DI_NORMAL, HICON},
            },
        },
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// An icon drawn at `size` × `size`, as a PNG.
    unsafe fn icon_png(icon: HICON, size: u32) -> Option<Vec<u8>> {
        let screen_dc = GetDC(None);
        let dc = CreateCompatibleDC(Some(screen_dc));
        let bitmap = CreateCompatibleBitmap(screen_dc, size as i32, size as i32);
        let previous = SelectObject(dc, bitmap.into());
        let drawn =
            DrawIconEx(dc, 0, 0, icon, size as i32, size as i32, 0, None, DI_NORMAL).is_ok();
        SelectObject(dc, previous);
        let mut pixels = None;
        if drawn {
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: size as i32,
                    biHeight: -(size as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bgra = vec![0u8; (size * size * 4) as usize];
            let lines = GetDIBits(
                dc,
                bitmap,
                0,
                size,
                Some(bgra.as_mut_ptr() as *mut c_void),
                &mut info,
                DIB_RGB_COLORS,
            );
            if lines != 0 {
                for px in bgra.chunks_exact_mut(4) {
                    px.swap(0, 2);
                }
                // Icons without an alpha channel come out with alpha 0 everywhere.
                if bgra.chunks_exact(4).all(|px| px[3] == 0) {
                    for px in bgra.chunks_exact_mut(4) {
                        px[3] = 255;
                    }
                }
                pixels = Some(bgra);
            }
        }
        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(dc);
        ReleaseDC(None, screen_dc);
        crate::capture::encode_png(size, size, &pixels?).ok()
    }

    /// The shell's icon; for a path that does not exist, the icon of its extension.
    pub fn file_icon(path: &str, size: u32) -> Option<Vec<u8>> {
        let target = std::path::Path::new(path);
        let name = wide(path);
        let mut info = SHFILEINFOW::default();
        let mut flags = SHGFI_ICON
            | if size <= 16 {
                SHGFI_SMALLICON
            } else {
                SHGFI_LARGEICON
            };
        let mut attributes = FILE_ATTRIBUTE_NORMAL;
        if !target.exists() {
            flags |= SHGFI_USEFILEATTRIBUTES;
        } else if target.is_dir() {
            attributes = FILE_ATTRIBUTE_DIRECTORY;
        }
        // SAFETY: `name` is NUL-terminated and `info` is a writable SHFILEINFOW
        // of the size passed; the icon handle is destroyed after drawing.
        unsafe {
            let found = SHGetFileInfoW(
                PCWSTR(name.as_ptr()),
                attributes,
                Some(&mut info),
                std::mem::size_of::<SHFILEINFOW>() as u32,
                flags,
            );
            if found == 0 || info.hIcon.is_invalid() {
                return None;
            }
            let png = icon_png(info.hIcon, size);
            let _ = DestroyIcon(info.hIcon);
            png
        }
    }

    fn association(scheme: &[u16], what: ASSOCSTR) -> Option<String> {
        let mut buffer = vec![0u16; 1024];
        let mut length = buffer.len() as u32;
        // SAFETY: `scheme` is NUL-terminated; `buffer` holds `length` characters.
        let result = unsafe {
            AssocQueryStringW(
                ASSOCF_NONE,
                what,
                PCWSTR(scheme.as_ptr()),
                PCWSTR::null(),
                Some(PWSTR(buffer.as_mut_ptr())),
                &mut length,
            )
        };
        if result.is_err() {
            return None;
        }
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        let text = String::from_utf16_lossy(&buffer[..end]);
        (!text.is_empty()).then_some(text)
    }

    pub fn protocol_application(scheme: &str) -> Option<(String, String, Option<Vec<u8>>)> {
        let scheme = wide(scheme);
        let path = association(&scheme, ASSOCSTR_EXECUTABLE)?;
        let name = association(&scheme, ASSOCSTR_FRIENDLYAPPNAME).unwrap_or_else(|| path.clone());
        let icon = file_icon(&path, 32);
        Some((name, path, icon))
    }
}

// --- everything else (macOS, mobile): not yet --------------------------------------------------

#[cfg(not(any(
    windows,
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
)))]
mod platform {
    pub fn file_icon(_path: &str, _size: u32) -> Option<Vec<u8>> {
        None
    }

    pub fn protocol_application(_scheme: &str) -> Option<(String, String, Option<Vec<u8>>)> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_schemes() {
        assert!(protocol_application("").is_none());
        assert!(protocol_application("http://x").is_none());
        assert!(protocol_application("a b").is_none());
    }

    #[test]
    fn resolves_localhost() {
        let addresses = tauri::async_runtime::block_on(resolve_host("localhost".into())).unwrap();
        assert!(addresses.iter().any(|a| a == "127.0.0.1" || a == "::1"));
        assert!(
            tauri::async_runtime::block_on(resolve_host("no-such-host.invalid".into())).is_err()
        );
    }
}
