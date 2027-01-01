//! Simple IPv4 UDP 47830 LAN discovery (Option A: active only while Host mode
//! is ON; no probe padding, no subnet enumeration, no beacon rate-limit ceremony).

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::net::UdpSocket;
use tokio::task::JoinHandle;
use uuid::Uuid;

use super::protocol::{sanitize_device_name, DISCOVERY_UDP_PORT, PROTO_VER};
use super::trusted::TrustedStore;

#[derive(Debug, Serialize, Deserialize)]
struct DiscoveryProbe {
    #[serde(rename = "type")]
    kind: String,
    v: u16,
}

#[derive(Debug, Serialize, Deserialize)]
struct DiscoveryReply {
    #[serde(rename = "type")]
    kind: String,
    v: u16,
    name: String,
    port: u16,
    device_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredHost {
    pub device_id: Uuid,
    pub name: String,
    pub address: String,
    pub port: u16,
    pub trusted: bool,
}

pub struct DiscoveryResponder {
    running: Arc<AtomicBool>,
    task: JoinHandle<()>,
    #[cfg(test)]
    local_addr: SocketAddr,
}

impl DiscoveryResponder {
    pub async fn start(
        bind_addr: SocketAddr,
        device_id: Uuid,
        device_name: String,
        tcp_port: u16,
    ) -> io::Result<Self> {
        let sock = UdpSocket::bind(bind_addr).await?;
        #[cfg(test)]
        let local_addr = sock.local_addr()?;
        let running = Arc::new(AtomicBool::new(true));
        let flag = running.clone();
        let reply_bytes = serde_json::to_vec(&DiscoveryReply {
            kind: "sayknow-remote-host".to_string(),
            v: PROTO_VER,
            name: sanitize_device_name(&device_name),
            port: tcp_port,
            device_id,
        })
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;

        let task = tokio::spawn(async move {
            let mut buf = [0u8; 512];
            while flag.load(Ordering::Relaxed) {
                match tokio::time::timeout(Duration::from_millis(250), sock.recv_from(&mut buf)).await
                {
                    Ok(Ok((n, peer))) => {
                        if let Ok(probe) = serde_json::from_slice::<DiscoveryProbe>(&buf[..n]) {
                            if probe.kind == "sayknow-remote-probe" && probe.v == PROTO_VER {
                                let _ = sock.send_to(&reply_bytes, peer).await;
                            }
                        }
                    }
                    Ok(Err(_)) => break,
                    Err(_) => continue,
                }
            }
        });

        Ok(Self {
            running,
            task,
            #[cfg(test)]
            local_addr,
        })
    }

    #[cfg(test)]
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn stop(self) {
        self.running.store(false, Ordering::Relaxed);
        self.task.abort();
    }
}

pub async fn discover_hosts_at(
    target: SocketAddr,
    timeout: Duration,
    self_device_id: Uuid,
    trusted: Option<&TrustedStore>,
) -> io::Result<Vec<DiscoveredHost>> {
    let sock = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)).await?;
    let _ = sock.set_broadcast(true);
    let probe = serde_json::to_vec(&DiscoveryProbe {
        kind: "sayknow-remote-probe".to_string(),
        v: PROTO_VER,
    })
    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    sock.send_to(&probe, target).await?;

    let mut found: HashMap<Uuid, DiscoveredHost> = HashMap::new();
    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 1024];
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining.min(Duration::from_millis(120)), sock.recv_from(&mut buf)).await {
            Ok(Ok((n, from))) => {
                if let Ok(reply) = serde_json::from_slice::<DiscoveryReply>(&buf[..n]) {
                    if reply.kind == "sayknow-remote-host"
                        && reply.v == PROTO_VER
                        && reply.device_id != self_device_id
                    {
                        let ip = from.ip().to_string();
                        found.insert(
                            reply.device_id,
                            DiscoveredHost {
                                device_id: reply.device_id,
                                name: sanitize_device_name(&reply.name),
                                address: format!("{ip}:{}", reply.port),
                                port: reply.port,
                                trusted: trusted.is_some_and(|s| s.is_trusted(reply.device_id)),
                            },
                        );
                    }
                }
            }
            Ok(Err(_)) => break,
            Err(_) => continue,
        }
    }
    let mut hosts: Vec<DiscoveredHost> = found.into_values().collect();
    hosts.sort_by(|a, b| b.trusted.cmp(&a.trusted).then_with(|| a.name.cmp(&b.name)));
    Ok(hosts)
}

pub async fn discover_lan_hosts(
    timeout: Duration,
    self_device_id: Uuid,
    trusted: Option<&TrustedStore>,
) -> io::Result<Vec<DiscoveredHost>> {
    discover_hosts_at(
        SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::BROADCAST, DISCOVERY_UDP_PORT)),
        timeout,
        self_device_id,
        trusted,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn discovery_responds_only_while_host_on() {
        let host_id = Uuid::new_v4();
        let viewer_id = Uuid::new_v4();
        let responder = DiscoveryResponder::start(
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)),
            host_id,
            "Studio Mac".into(),
            47831,
        )
        .await
        .unwrap();
        let addr = responder.local_addr();

        let hosts = discover_hosts_at(addr, Duration::from_millis(300), viewer_id, None)
            .await
            .unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].device_id, host_id);
        assert_eq!(hosts[0].name, "Studio Mac");
        assert_eq!(hosts[0].port, 47831);

        responder.stop();
        tokio::time::sleep(Duration::from_millis(30)).await;

        let hosts_after = discover_hosts_at(addr, Duration::from_millis(200), viewer_id, None)
            .await
            .unwrap();
        assert!(hosts_after.is_empty());
    }
}
