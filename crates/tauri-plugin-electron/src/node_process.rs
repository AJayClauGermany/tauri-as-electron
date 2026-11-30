//! What Node's `process` needs from the operating system, reached over the
//! synchronous bridge (`node/process/<op>`): memory and CPU use of the app's
//! process, user and group ids, `process.kill`, `process.chdir` and
//! `process.umask`.
//!
//! Always compiled (no Cargo feature): like every `node/…` request it is
//! answered only for the main window and windows granted Node built-ins.
//! `kill` signals arbitrary processes, so it needs the `node-child-process`
//! feature, as `child_process` does.
//!
//! The numbers describe the app's own process (the Rust host). The webview's
//! JavaScript runs in a process of the webview engine, so they are not V8 heap
//! figures: `process.memoryUsage()` takes `rss` from here and the heap sizes
//! from the webview where it reports them.

// NodeError is the payload sent to JavaScript, not an error passed around.
#![allow(clippy::result_large_err)]

use serde_json::{json, Value};

use crate::node_common::NodeError;

/// Run one `process` operation.
pub fn run(op: &str, args: &Value) -> Result<Value, NodeError> {
    match op {
        "usage" => Ok(usage()),
        "ids" => Ok(ids()),
        "kill" => kill(
            args.get("pid").and_then(Value::as_i64).unwrap_or(0),
            args.get("signal").and_then(Value::as_i64).unwrap_or(15) as i32,
        ),
        "chdir" => {
            let dir = args.get("directory").and_then(Value::as_str).unwrap_or("");
            std::env::set_current_dir(dir)
                .map_err(|error| NodeError::io(&error, "chdir", Some(dir), None))?;
            Ok(json!(cwd()))
        }
        "cwd" => Ok(json!(cwd())),
        "umask" => Ok(json!(umask(
            args.get("mask").and_then(Value::as_u64).map(|m| m as u32)
        ))),
        other => Err(NodeError::invalid(format!(
            "unknown process operation `{other}`"
        ))),
    }
}

fn cwd() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Resident memory (bytes), CPU time (microseconds) and the counters of
/// `process.resourceUsage()`.
#[cfg(unix)]
fn usage() -> Value {
    // SAFETY: getrusage fills the struct it is given; zeroed is a valid rusage.
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    // SAFETY: `ru` is a valid, writable rusage.
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) };
    // The field types differ between platforms (tv_usec is i32 on macOS).
    #[allow(clippy::unnecessary_cast)]
    let micros = |t: libc::timeval| t.tv_sec as i64 * 1_000_000 + t.tv_usec as i64;
    // ru_maxrss is kilobytes on Linux and the BSDs, bytes on macOS.
    let max_rss = if cfg!(target_os = "macos") {
        ru.ru_maxrss as u64
    } else {
        ru.ru_maxrss as u64 * 1024
    };
    json!({
        "rss": current_rss().unwrap_or(max_rss),
        "maxRss": max_rss,
        "user": micros(ru.ru_utime),
        "system": micros(ru.ru_stime),
        "minorPageFault": ru.ru_minflt,
        "majorPageFault": ru.ru_majflt,
        "fsRead": ru.ru_inblock,
        "fsWrite": ru.ru_oublock,
        "voluntaryContextSwitches": ru.ru_nvcsw,
        "involuntaryContextSwitches": ru.ru_nivcsw,
    })
}

/// Without `getrusage`: the working set through sysinfo when `node-os` built
/// it, otherwise zeros.
#[cfg(not(unix))]
fn usage() -> Value {
    json!({
        "rss": 0,
        "maxRss": 0,
        "user": 0,
        "system": 0,
        "minorPageFault": 0,
        "majorPageFault": 0,
        "fsRead": 0,
        "fsWrite": 0,
        "voluntaryContextSwitches": 0,
        "involuntaryContextSwitches": 0,
    })
}

/// The resident set right now (`/proc/self/statm`); elsewhere the caller
/// falls back to the peak.
#[cfg(unix)]
fn current_rss() -> Option<u64> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
        let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
        // SAFETY: sysconf has no memory preconditions.
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        (page > 0).then(|| pages * page as u64)
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        None
    }
}

/// `process.getuid()` & co. and `process.ppid`. Windows has no such ids:
/// Node leaves the functions undefined there.
#[cfg(unix)]
fn ids() -> Value {
    // SAFETY: these calls only read the process's credentials.
    let (uid, euid, gid, egid, ppid) = unsafe {
        (
            libc::getuid(),
            libc::geteuid(),
            libc::getgid(),
            libc::getegid(),
            libc::getppid(),
        )
    };
    let mut groups: Vec<libc::gid_t> = vec![0; 128];
    // SAFETY: `groups` holds `groups.len()` writable gid_t entries.
    let count = unsafe { libc::getgroups(groups.len() as libc::c_int, groups.as_mut_ptr()) };
    groups.truncate(count.max(0) as usize);
    json!({ "uid": uid, "euid": euid, "gid": gid, "egid": egid, "ppid": ppid, "groups": groups })
}

#[cfg(not(unix))]
fn ids() -> Value {
    json!({ "ppid": 0 })
}

/// `process.umask([mask])`: the previous mask.
fn umask(mask: Option<u32>) -> u32 {
    #[cfg(unix)]
    {
        // umask(2) can only be read by setting it.
        // SAFETY: umask has no memory preconditions.
        unsafe {
            match mask {
                Some(mask) => libc::umask(mask as libc::mode_t) as u32,
                None => {
                    let old = libc::umask(0);
                    libc::umask(old);
                    old as u32
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = mask;
        0
    }
}

/// `process.kill(pid, signal)`. Signal 0 only tests that the process exists.
fn kill(pid: i64, signal: i32) -> Result<Value, NodeError> {
    #[cfg(feature = "node-child-process")]
    {
        crate::node_child_process::signal_pid(pid, signal)
            .map(|()| json!(true))
            .map_err(|error| {
                let mut node = NodeError::io(&error, "kill", None, None);
                // "No such process" is ESRCH in Node (3 on Unix, libuv's
                // number on Windows, where the lookup reports NotFound).
                #[cfg(unix)]
                let missing = error.raw_os_error() == Some(libc::ESRCH);
                #[cfg(not(unix))]
                let missing = error.kind() == std::io::ErrorKind::NotFound;
                if missing {
                    node.code = "ESRCH".into();
                    node.errno = if cfg!(unix) { -3 } else { -4040 };
                }
                node
            })
    }
    #[cfg(not(feature = "node-child-process"))]
    {
        let _ = (pid, signal);
        Err(NodeError {
            code: "ERR_FEATURE_DISABLED".into(),
            errno: 0,
            syscall: String::new(),
            path: None,
            dest: None,
            message: "node-child-process".into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_usage_and_ids() {
        let usage = usage();
        assert!(usage["user"].as_i64().is_some());
        #[cfg(unix)]
        {
            assert!(usage["rss"].as_u64().unwrap() > 0);
            // SAFETY: getuid only reads the process's credentials.
            let uid = unsafe { libc::getuid() };
            assert_eq!(ids()["uid"].as_u64().unwrap(), uid as u64);
        }
    }

    #[test]
    fn umask_reads_without_changing() {
        let first = umask(None);
        assert_eq!(umask(None), first);
    }

    #[cfg(all(unix, feature = "node-child-process"))]
    #[test]
    fn kill_tests_for_a_process() {
        let me = std::process::id() as i64;
        assert_eq!(kill(me, 0).unwrap(), json!(true));
        // No process has this id (above the kernel's pid_max).
        let error = kill(0x7fff_fff0, 0).unwrap_err();
        assert_eq!(error.code, "ESRCH");
    }
}
