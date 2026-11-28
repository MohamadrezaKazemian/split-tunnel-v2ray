//! A separate process exercises the OS network path rather than the protected GUI.
use serde::Serialize;
use std::{net::Ipv4Addr, path::PathBuf, process::Command, time::Instant};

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

fn fake_ip(value: &str) -> bool {
    value
        .parse::<Ipv4Addr>()
        .is_ok_and(|ip| ip.octets()[0] == 198 && matches!(ip.octets()[1], 18 | 19))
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
            let fake = fake_ip(address);
            let code = output
                .status
                .code()
                .map_or_else(|| "unknown".to_owned(), |v| v.to_string());
            let detail = format!("IPv4 HTTPS probe to www.gstatic.com/generate_204: curl exit {code}, HTTP {status}, fake-IP destination {}, DNS {dns_time}s, TCP {tcp_time}s, TLS {tls_time}s, elapsed {elapsed} ms (zero means that stage was not completed). This checks one destination and does not prove every app or traffic type is protected.", if fake { "yes" } else { "not observed" });
            let outcome = if !output.status.success() || status != "204" {
                "failed"
            } else if fake {
                "passed"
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
    fn recognises_only_fake_ipv4_range() {
        assert!(fake_ip("198.18.0.8"));
        assert!(fake_ip("198.19.255.255"));
        assert!(!fake_ip("198.20.0.1"));
        assert!(!fake_ip(""));
    }
    #[test]
    fn selected_mode_is_not_claimed_tested() {
        assert_eq!(probe("inclusive").outcome, "unverified");
    }
}
