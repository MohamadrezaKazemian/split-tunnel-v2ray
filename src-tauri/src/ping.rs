//! Unprivileged reachability and proxy-delay measurements.
//!
//! The temporary Xray owner thread lives until every delay request has
//! completed and the process has stopped. This is required on Linux because
//! PR_SET_PDEATHSIG is tied to the thread that spawned the child.
use crate::{engine, process_manager::ProcessManager};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    io,
    net::{TcpListener, TcpStream, ToSocketAddrs},
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

const MAX_CONCURRENCY: usize = 8;
const TCP_TIMEOUT: Duration = Duration::from_secs(5);
const REAL_TIMEOUT: Duration = Duration::from_secs(5);
const READY_TIMEOUT: Duration = Duration::from_secs(10);
const TEST_URL: &str = "https://www.gstatic.com/generate_204";

#[derive(Clone, Debug, Deserialize)]
pub struct PingTarget {
    pub id: String,
    pub outbound: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PingMeasurement {
    Ms { ms: u64 },
    Timeout,
}

#[derive(Clone, Debug, Serialize)]
pub struct PingResult {
    pub id: String,
    pub tcp: PingMeasurement,
    pub real: PingMeasurement,
}

pub fn ping_configs(
    binary_override: Option<&str>,
    targets: Vec<PingTarget>,
) -> Result<Vec<PingResult>, String> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let tcp = limited_map(targets.clone(), tcp_delay);
    // TCP probing deliberately remains available without the sidecar.
    let real = match engine::resolve_engine(binary_override) {
        Ok(binary) => real_delays_on_owner_thread(binary, targets.clone()),
        Err(_) => timeouts(targets.len()),
    };
    Ok(targets
        .into_iter()
        .zip(tcp)
        .zip(real)
        .map(|((target, tcp), real)| PingResult {
            id: target.id,
            tcp,
            real,
        })
        .collect())
}

fn limited_map<T: Send + 'static, R: Send + 'static>(
    values: Vec<T>,
    f: impl Fn(T) -> R + Send + Sync + 'static,
) -> Vec<R> {
    let count = values.len();
    let jobs = Arc::new(Mutex::new(
        values.into_iter().enumerate().collect::<VecDeque<_>>(),
    ));
    let results = Arc::new(Mutex::new(
        (0..count).map(|_| None).collect::<Vec<Option<R>>>(),
    ));
    let f = Arc::new(f);
    let mut workers = Vec::new();
    for _ in 0..count.min(MAX_CONCURRENCY) {
        let jobs = Arc::clone(&jobs);
        let results = Arc::clone(&results);
        let f = Arc::clone(&f);
        workers.push(thread::spawn(move || loop {
            let Some((index, value)) = jobs.lock().expect("ping jobs lock poisoned").pop_front()
            else {
                break;
            };
            results.lock().expect("ping results lock poisoned")[index] = Some(f(value));
        }));
    }
    for worker in workers {
        let _ = worker.join();
    }
    let results = match Arc::try_unwrap(results) {
        Ok(results) => results,
        Err(_) => panic!("ping workers retain results"),
    };
    results
        .into_inner()
        .expect("ping results lock poisoned")
        .into_iter()
        .map(|result| result.expect("each ping job has a result"))
        .collect()
}

fn tcp_delay(target: PingTarget) -> PingMeasurement {
    let Some((host, port)) = endpoint(&target.outbound) else {
        return PingMeasurement::Timeout;
    };
    let start = Instant::now();
    let deadline = start + TCP_TIMEOUT;
    let addresses = match (host.as_str(), port).to_socket_addrs() {
        Ok(addresses) => addresses.collect::<Vec<_>>(),
        Err(_) => return PingMeasurement::Timeout,
    };
    for address in addresses {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        if TcpStream::connect_timeout(&address, remaining).is_ok() {
            return PingMeasurement::Ms {
                ms: elapsed_ms(start),
            };
        }
    }
    PingMeasurement::Timeout
}

fn real_delays_on_owner_thread(binary: PathBuf, targets: Vec<PingTarget>) -> Vec<PingMeasurement> {
    // Keep this thread alive for the complete child lifetime; see module docs.
    let count = targets.len();
    thread::spawn(move || real_delays(&binary, targets))
        .join()
        .unwrap_or_else(|_| timeouts(count))
}

fn real_delays(binary: &std::path::Path, targets: Vec<PingTarget>) -> Vec<PingMeasurement> {
    let ports = match (0..targets.len())
        .map(|_| reserve_loopback_port())
        .collect::<io::Result<Vec<_>>>()
    {
        Ok(ports) => ports,
        Err(_) => return timeouts(targets.len()),
    };
    let config = temporary_config(&targets, &ports);
    let mut manager = ProcessManager::new();
    if manager.start(binary, &config.to_string()).is_err()
        || manager.wait_ready(READY_TIMEOUT).is_err()
    {
        let _ = manager.stop(Duration::from_secs(2));
        return timeouts(targets.len());
    }
    let delays = limited_map(ports, proxy_delay);
    let _ = manager.stop(Duration::from_secs(3));
    delays
}

fn temporary_config(targets: &[PingTarget], ports: &[u16]) -> Value {
    let outbounds = targets
        .iter()
        .enumerate()
        .map(|(index, target)| {
            let mut outbound = target.outbound.clone();
            outbound["tag"] = format!("ping-{index}").into();
            outbound
        })
        .chain(std::iter::once(
            json!({"protocol":"freedom", "tag":"direct"}),
        ))
        .chain(std::iter::once(json!({"protocol":"dns", "tag":"dns-out"})))
        .collect::<Vec<_>>();
    let inbounds = ports
        .iter()
        .enumerate()
        .map(|(index, port)| {
            json!({
                "tag":format!("ping-in-{index}"),
                "listen":"127.0.0.1",
                "port":port,
                "protocol":"http",
                "settings":{}
            })
        })
        .collect::<Vec<_>>();
    let rules = ports
        .iter()
        .enumerate()
        .map(|(index, _)| {
            json!({
                "type":"field",
                "inboundTag":[format!("ping-in-{index}")],
                "outboundTag":format!("ping-{index}")
            })
        })
        .collect::<Vec<_>>();
    json!({
        "log": {"loglevel":"info"},
        "inbounds": inbounds,
        "outbounds": outbounds,
        "dns": {"servers":["localhost"],"queryStrategy":"UseSystem"},
        "routing": {"domainStrategy":"IPIfNonMatch","rules":rules}
    })
}

pub fn running_delay(proxy: &str) -> PingMeasurement {
    let proxy = match reqwest::Proxy::all(proxy) {
        Ok(proxy) => proxy,
        Err(_) => return PingMeasurement::Timeout,
    };
    let client = match reqwest::blocking::Client::builder()
        .timeout(REAL_TIMEOUT + Duration::from_secs(2))
        .proxy(proxy)
        .build()
    {
        Ok(client) => client,
        Err(_) => return PingMeasurement::Timeout,
    };
    let start = Instant::now();
    let response = client.get(TEST_URL).send();
    let Ok(response) = response.and_then(reqwest::blocking::Response::error_for_status) else {
        return PingMeasurement::Timeout;
    };
    if response.status().is_success() {
        PingMeasurement::Ms {
            ms: elapsed_ms(start),
        }
    } else {
        PingMeasurement::Timeout
    }
}

fn proxy_delay(port: u16) -> PingMeasurement {
    running_delay(&format!("http://127.0.0.1:{port}"))
}

fn endpoint(outbound: &Value) -> Option<(String, u16)> {
    let settings = outbound.get("settings");
    let endpoint = settings
        .and_then(|value| value.pointer("/vnext/0"))
        .or_else(|| settings.and_then(|value| value.pointer("/servers/0")))
        .unwrap_or(outbound);
    let host = endpoint
        .get("address")
        .or_else(|| endpoint.get("server"))?
        .as_str()?
        .to_owned();
    let port = endpoint
        .get("port")
        .or_else(|| endpoint.get("server_port"))?
        .as_u64()?
        .try_into()
        .ok()?;
    Some((host, port))
}

pub fn reserve_loopback_port() -> io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.local_addr().map(|address| address.port())
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis().try_into().unwrap_or(u64::MAX)
}

fn timeouts(count: usize) -> Vec<PingMeasurement> {
    (0..count).map(|_| PingMeasurement::Timeout).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn tcp_ping_reports_connect_time() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepted = thread::spawn(move || listener.accept().unwrap());
        let measurement = tcp_delay(PingTarget {
            id: "test".into(),
            outbound: json!({"server":"127.0.0.1", "server_port":port}),
        });
        assert!(matches!(measurement, PingMeasurement::Ms { .. }));
        accepted.join().unwrap();
    }

    #[test]
    fn tcp_ping_rejects_missing_or_invalid_endpoint() {
        assert_eq!(
            tcp_delay(PingTarget {
                id: "bad".into(),
                outbound: json!({"server_port":443})
            }),
            PingMeasurement::Timeout
        );
        assert_eq!(
            tcp_delay(PingTarget {
                id: "bad".into(),
                outbound: json!({"server":"example.com", "server_port":70000})
            }),
            PingMeasurement::Timeout
        );
    }

    #[test]
    fn temporary_config_has_local_proxies_and_unique_safe_tags() {
        let targets = vec![
            PingTarget {
                id: "one".into(),
                outbound: json!({"protocol":"trojan", "tag":"proxy", "settings":{"servers":[{"address":"one.example","port":443,"password":"secret"}]}}),
            },
            PingTarget {
                id: "two".into(),
                outbound: json!({"protocol":"vless", "tag":"proxy", "settings":{"vnext":[{"address":"two.example","port":443,"users":[{"id":"uuid","encryption":"none"}]}]}}),
            },
        ];
        let config = temporary_config(&targets, &[12345, 12346]);
        assert_eq!(config["inbounds"][0]["listen"], "127.0.0.1");
        assert_eq!(config["inbounds"][1]["tag"], "ping-in-1");
        assert_eq!(config["log"]["loglevel"], "info");
        assert_eq!(config["dns"]["servers"][0], "localhost");
        assert_eq!(config["outbounds"][0]["tag"], "ping-0");
        assert_eq!(config["outbounds"][1]["tag"], "ping-1");
        assert_eq!(config["routing"]["rules"][0]["outboundTag"], "ping-0");
        assert_eq!(config["routing"]["rules"][1]["outboundTag"], "ping-1");
    }

    #[test]
    fn tcp_ping_reads_xray_outbound_endpoint() {
        assert_eq!(
            endpoint(
                &json!({"protocol":"vless","settings":{"vnext":[{"address":"example.com","port":443}]}})
            ),
            Some(("example.com".into(), 443))
        );
        assert_eq!(
            endpoint(
                &json!({"protocol":"trojan","settings":{"servers":[{"address":"example.org","port":8443}]}})
            ),
            Some(("example.org".into(), 8443))
        );
    }

    #[test]
    fn limiter_runs_every_job() {
        let (tx, rx) = mpsc::channel();
        let results = limited_map((0..20).collect(), move |value| {
            tx.send(value).unwrap();
            value * 2
        });
        assert_eq!(results, (0..20).map(|value| value * 2).collect::<Vec<_>>());
        assert_eq!(rx.iter().count(), 20);
    }
}
