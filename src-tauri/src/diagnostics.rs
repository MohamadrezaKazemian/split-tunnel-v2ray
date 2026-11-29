//! A separate process exercises the OS network path rather than the protected GUI.
use serde::Serialize;
use std::{path::PathBuf, process::Command, time::Instant};

#[derive(Serialize)]
pub struct TunnelProbe {
    pub outcome: &'static str,
    pub detail: String,
}

fn curl_path() -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = vec![PathBuf::from(std::env::var_os("SystemRoot")?)
        .join("System32")
        .join("curl.exe")];
    #[cfg(not(windows))]
    let candidates = vec![PathBuf::from("/usr/bin/curl"), PathBuf::from("/bin/curl")];
    candidates.into_iter().find(|path| path.is_file())
}

pub fn probe(mode: &str) -> TunnelProbe {
    if mode != "whole" {
        return TunnelProbe { outcome: "unverified", detail: "A separate test process cannot verify which selected applications are routed. Test a selected application separately.".into() };
    }
    let Some(curl) = curl_path() else {
        return TunnelProbe {
            outcome: "unavailable",
            detail: "System curl was not found; the TUN request was not tested.".into(),
        };
    };
    let start = Instant::now();
    let mut command = Command::new(curl);
    command.args([
        "-q",
        "-4",
        "--noproxy",
        "*",
        "--connect-timeout",
        "8",
        "--max-time",
        "12",
        "--silent",
        "--output",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
        "--write-out",
        "%{http_code}|%{remote_ip}|%{time_namelookup}|%{time_connect}|%{time_appconnect}",
        "https://www.gstatic.com/generate_204",
    ]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    match command.output() {
        Err(_) => TunnelProbe {
            outcome: "unavailable",
            detail: "Could not start the system curl probe.".into(),
        },
        Ok(output) => {
            let elapsed = start.elapsed().as_millis();
            let text = String::from_utf8_lossy(&output.stdout);
            let mut fields = text.trim().split('|');
            let status = fields.next().unwrap_or("000");
            let address = fields.next().unwrap_or("");
            let dns_time = fields.next().unwrap_or("unknown");
            let tcp_time = fields.next().unwrap_or("unknown");
            let tls_time = fields.next().unwrap_or("unknown");
            let code = output
                .status
                .code()
                .map_or_else(|| "unknown".to_owned(), |v| v.to_string());
            let detail = format!("IPv4 HTTPS request to www.gstatic.com/generate_204: curl exit {code}, HTTP {status}, remote address {address}, DNS {dns_time}s, TCP {tcp_time}s, TLS {tls_time}s, elapsed {elapsed} ms (zero means that stage was not completed). A successful request does not prove it used the Xray tunnel or that other apps are routed.");
            let outcome = if !output.status.success() || status != "204" {
                "failed"
            } else {
                "unverified"
            };
            TunnelProbe { outcome, detail }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_mode_is_not_claimed_tested() {
        assert_eq!(probe("inclusive").outcome, "unverified");
    }
}
