//! TLS 1.3 transport using RFC 7250 Raw Public Keys (Ed25519 via locked `ring`,
//! zero `rcgen` dependency) and low-latency TCP socket tuning.

use std::io;
use std::sync::Arc;

use ring::rand::SystemRandom;
use ring::signature::Ed25519KeyPair;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::verify_tls13_signature_with_raw_key;
use rustls::pki_types::{
    CertificateDer, PrivateKeyDer, ServerName, SubjectPublicKeyInfoDer, UnixTime,
};
use rustls::server::AlwaysResolvesServerRawPublicKeys;
use rustls::sign::CertifiedKey;
use rustls::{
    ClientConfig, ConnectionCommon, DigitallySignedStruct, Error as TlsError, ServerConfig,
    SideData, SignatureScheme,
};
use socket2::SockRef;
use tokio::net::TcpStream;
use tokio_rustls::{TlsAcceptor, TlsConnector};
use zeroize::Zeroizing;

pub const EXPORTER_LABEL: &[u8] = b"EXPORTER-sayknow-remote-v1";
const SERVER_SNI: &str = "sayknow-remote.local";

#[derive(Debug)]
struct RpkServerVerifier {
    provider: Arc<rustls::crypto::CryptoProvider>,
}

impl ServerCertVerifier for RpkServerVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        // Trust comes strictly from SPAKE2 or TokenAuth bound to the TLS 1.3
        // exporter; here we only require a non-empty raw SPKI with no chain.
        if !intermediates.is_empty() || end_entity.is_empty() {
            return Err(TlsError::InvalidCertificate(
                rustls::CertificateError::BadEncoding,
            ));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        Err(TlsError::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOfferedOrEnabled,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature_with_raw_key(
            message,
            &SubjectPublicKeyInfoDer::from(cert.as_ref()),
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

fn ring_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Build an ephemeral TLS 1.3 RPK acceptor for one Host-mode lifecycle.
pub fn build_server_acceptor() -> io::Result<TlsAcceptor> {
    let provider = ring_provider();
    let rng = SystemRandom::new();
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng)
        .map_err(|_| io::Error::other("ed25519 keygen failed"))?;
    let signing_key = provider
        .key_provider
        .load_private_key(PrivateKeyDer::Pkcs8(pkcs8.as_ref().to_vec().into()))
        .map_err(|e| io::Error::other(format!("load ed25519 key: {e}")))?;
    let spki = signing_key
        .public_key()
        .ok_or_else(|| io::Error::other("missing ed25519 spki"))?
        .as_ref()
        .to_vec();
    let cert_key = Arc::new(CertifiedKey::new(
        vec![CertificateDer::from(spki)],
        signing_key,
    ));
    let config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| io::Error::other(e.to_string()))?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(cert_key)));
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// Build a TLS 1.3 RPK connector for a Viewer connection.
pub fn build_client_connector() -> io::Result<TlsConnector> {
    let provider = ring_provider();
    let config = ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| io::Error::other(e.to_string()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(RpkServerVerifier { provider }))
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

pub fn server_name() -> ServerName<'static> {
    ServerName::try_from(SERVER_SNI).expect("valid static SNI")
}

/// Extract the 32-byte TLS 1.3 exporter secret bound to this handshake.
pub fn export_channel_binding<S: SideData>(conn: &ConnectionCommon<S>) -> io::Result<Zeroizing<[u8; 32]>> {
    if conn.protocol_version() != Some(rustls::ProtocolVersion::TLSv1_3) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "TLS 1.3 required",
        ));
    }
    let mut out = Zeroizing::new([0u8; 32]);
    conn.export_keying_material(&mut *out, EXPORTER_LABEL, None)
        .map_err(|e| io::Error::other(e.to_string()))?;
    Ok(out)
}

/// Apply TCP_NODELAY and platform send-buffer low-water tuning via `socket2`.
pub fn tune_tcp_socket(stream: &TcpStream) {
    let _ = stream.set_nodelay(true);
    let sock = SockRef::from(stream);
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // Darwin `<netinet/tcp.h>`: `#define TCP_NOTSENT_LOWAT 0x201`.
        const TCP_NOTSENT_LOWAT: libc::c_int = 0x201;
        let lowat: libc::c_int = 128 * 1024;
        let _ = &sock;
        unsafe {
            libc::setsockopt(
                stream.as_raw_fd(),
                libc::IPPROTO_TCP,
                TCP_NOTSENT_LOWAT,
                (&lowat as *const libc::c_int).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            );
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = sock.set_send_buffer_size(256 * 1024);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = sock;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn tls13_rpk_handshake_exports_matching_keying_material() {
        let acceptor = build_server_acceptor().unwrap();
        let connector = build_client_connector().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            tune_tcp_socket(&tcp);
            let tls = acceptor.accept(tcp).await.unwrap();
            export_channel_binding(tls.get_ref().1).unwrap()
        });

        let tcp = TcpStream::connect(addr).await.unwrap();
        tune_tcp_socket(&tcp);
        let tls = connector.connect(server_name(), tcp).await.unwrap();
        let client_exp = export_channel_binding(tls.get_ref().1).unwrap();
        let server_exp = srv.await.unwrap();
        assert_eq!(*client_exp, *server_exp);
    }
}
