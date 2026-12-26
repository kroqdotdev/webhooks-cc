//! The STARTTLS certificate, and the key exchange each sender gets.
//!
//! Loaded from PEM files and reloaded when they change, so a renewal on the
//! host is picked up without a restart. A reload that fails keeps the
//! certificate already in use.
//!
//! A sender that supports the hybrid post-quantum key exchange
//! X25519MLKEM768 gets it, whatever order it lists its groups in, so mail
//! it hands over cannot be decrypted later by an attack on X25519 alone; any
//! other sender gets a classic group: P-384 if it lists it, else the first
//! it lists of X25519 and P-256. That ranking is rustls's own (since
//! 0.23.49) and our order of groups does not change it. A TLS 1.3 sender
//! that lists P-384 without a key share for it pays one HelloRetryRequest.
//!
//! Every config here names its crypto provider (aws-lc-rs). The build has
//! ring too (mail-auth's DKIM, ARC and DNSSEC checks, the HTTP clients), so
//! rustls has no single default and `ServerConfig::builder()` without a
//! provider would panic.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime};

use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_rustls::LazyConfigAcceptor;
use tokio_rustls::rustls::crypto::{CryptoProvider, aws_lc_rs};
use tokio_rustls::rustls::server::Acceptor as HelloReader;
use tokio_rustls::rustls::version::TLS13;
use tokio_rustls::rustls::{NamedGroup, ServerConfig};
use tokio_rustls::server::TlsStream;

/// How often the files' modification times are looked at.
const RECHECK: Duration = Duration::from_secs(60);

pub struct TlsProvider {
    cert: PathBuf,
    key: PathBuf,
    recheck: Duration,
    state: RwLock<Loaded>,
}

struct Loaded {
    /// None until the files could be loaded once.
    acceptor: Option<TlsAcceptor>,
    modified: Option<SystemTime>,
    checked: Instant,
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Accepts STARTTLS with the loaded certificate. Two configs share it: one
/// that offers every group aws-lc-rs supports, and one that allows only
/// X25519MLKEM768 (TLS 1.3), for a sender whose ClientHello lists it. A
/// sender that lists it without sending a key share for it gets one
/// HelloRetryRequest, a round trip, and then the hybrid exchange.
#[derive(Clone)]
pub struct TlsAcceptor {
    any: Arc<ServerConfig>,
    hybrid: Arc<ServerConfig>,
}

impl TlsAcceptor {
    pub async fn accept<IO>(&self, io: IO) -> io::Result<TlsStream<IO>>
    where
        IO: AsyncRead + AsyncWrite + Unpin,
    {
        let start = LazyConfigAcceptor::new(HelloReader::default(), io).await?;
        let hello = start.client_hello();
        let config = if offers_hybrid(hello.named_groups(), hello.cipher_suites()) {
            self.hybrid.clone()
        } else {
            self.any.clone()
        };
        start.into_stream(config).await
    }

    /// The config for senders without the hybrid group.
    #[cfg(test)]
    pub fn config(&self) -> &Arc<ServerConfig> {
        &self.any
    }
}

/// The sender lists X25519MLKEM768 and can speak TLS 1.3 (the group exists
/// only there; a TLS 1.3 cipher suite in the hello says the client offers
/// 1.3, since rustls does not expose supported_versions here). A client
/// that listed both yet left TLS 1.3 out of supported_versions would fail
/// the handshake instead of falling back to TLS 1.2; OpenSSL, BoringSSL,
/// Go and rustls drop the group when they cannot offer 1.3, so only a
/// non-conforming client could.
fn offers_hybrid(
    groups: Option<&[NamedGroup]>,
    suites: &[tokio_rustls::rustls::CipherSuite],
) -> bool {
    use tokio_rustls::rustls::CipherSuite::*;
    groups.is_some_and(|g| g.contains(&NamedGroup::X25519MLKEM768))
        && suites.iter().any(|s| {
            matches!(
                s,
                TLS13_AES_128_GCM_SHA256
                    | TLS13_AES_256_GCM_SHA384
                    | TLS13_CHACHA20_POLY1305_SHA256
            )
        })
}

pub fn acceptor_from_pem(cert_pem: &[u8], key_pem: &[u8]) -> io::Result<TlsAcceptor> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem)
        .collect::<Result<_, _>>()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("certificate: {e}")))?;
    if certs.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "no certificate in the PEM file",
        ));
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("private key: {e}")))?;
    let any = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(io::Error::other)?
        .with_no_client_auth()
        .with_single_cert(certs.clone(), key.clone_key())
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let hybrid_only = CryptoProvider {
        kx_groups: vec![aws_lc_rs::kx_group::X25519MLKEM768],
        ..aws_lc_rs::default_provider()
    };
    let hybrid = ServerConfig::builder_with_provider(Arc::new(hybrid_only))
        .with_protocol_versions(&[&TLS13])
        .map_err(io::Error::other)?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    Ok(TlsAcceptor {
        any: Arc::new(any),
        hybrid: Arc::new(hybrid),
    })
}

impl TlsProvider {
    /// Load the files now if possible. A failure is logged and retried on
    /// later checks, so a certificate that arrives after startup (the first
    /// issuance, a renewal that was briefly missing) is picked up without a
    /// restart.
    pub fn new(cert: PathBuf, key: PathBuf) -> Self {
        Self::with_recheck(cert, key, RECHECK)
    }

    fn with_recheck(cert: PathBuf, key: PathBuf, recheck: Duration) -> Self {
        let provider = Self {
            cert,
            key,
            recheck,
            state: RwLock::new(Loaded {
                acceptor: None,
                modified: None,
                checked: Instant::now(),
            }),
        };
        {
            let mut state = provider.state.write().unwrap_or_else(|e| e.into_inner());
            provider.reload(&mut state);
        }
        provider
    }

    /// A provider that never reloads, for tests.
    #[cfg(test)]
    pub fn fixed(acceptor: TlsAcceptor) -> Self {
        Self {
            cert: PathBuf::new(),
            key: PathBuf::new(),
            recheck: Duration::MAX,
            state: RwLock::new(Loaded {
                acceptor: Some(acceptor),
                modified: None,
                checked: Instant::now(),
            }),
        }
    }

    fn reload(&self, state: &mut Loaded) {
        let current = modified(&self.cert).max(modified(&self.key));
        if state.acceptor.is_some() && current == state.modified {
            return;
        }
        match std::fs::read(&self.cert)
            .and_then(|cert| Ok((cert, std::fs::read(&self.key)?)))
            .and_then(|(cert, key)| acceptor_from_pem(&cert, &key))
        {
            Ok(acceptor) => {
                tracing::info!("loaded the TLS certificate");
                state.acceptor = Some(acceptor);
                state.modified = current;
            }
            Err(e) if state.acceptor.is_some() => {
                tracing::error!(error = %e, "could not reload the TLS certificate; keeping the old one");
                // Do not retry the same broken files on every check.
                state.modified = current;
            }
            Err(e) => {
                tracing::error!(error = %e, "could not load the TLS certificate; STARTTLS is off for now")
            }
        }
    }

    /// The current acceptor, reloading first if the files changed or none
    /// could be loaded yet. None while there is no usable certificate.
    pub fn acceptor(&self) -> Option<TlsAcceptor> {
        let now = Instant::now();
        {
            let state = self.state.read().unwrap_or_else(|e| e.into_inner());
            if now.duration_since(state.checked) < self.recheck {
                return state.acceptor.clone();
            }
        }
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        state.checked = now;
        self.reload(&mut state);
        state.acceptor.clone()
    }
}

#[cfg(test)]
pub(crate) mod test_cert {
    /// A self-signed certificate for `mx.test` and its key, as PEM.
    pub fn self_signed() -> (String, String) {
        let cert = rcgen::generate_simple_self_signed(vec!["mx.test".to_string()]).unwrap();
        (cert.cert.pem(), cert.signing_key.serialize_pem())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_an_acceptor_from_pem() {
        let (cert, key) = test_cert::self_signed();
        assert!(acceptor_from_pem(cert.as_bytes(), key.as_bytes()).is_ok());
        assert!(acceptor_from_pem(b"", key.as_bytes()).is_err());
        assert!(acceptor_from_pem(cert.as_bytes(), b"not a key").is_err());
    }

    /// Handshakes a client offering `groups` (in that order) and `versions`
    /// with the acceptor, and returns the group they agreed on.
    async fn negotiated(
        groups: Vec<&'static dyn tokio_rustls::rustls::crypto::SupportedKxGroup>,
        versions: &[&'static tokio_rustls::rustls::SupportedProtocolVersion],
    ) -> Option<NamedGroup> {
        use tokio_rustls::TlsConnector;
        use tokio_rustls::rustls::{ClientConfig, RootCertStore};

        let (cert, key) = test_cert::self_signed();
        let acceptor = acceptor_from_pem(cert.as_bytes(), key.as_bytes()).unwrap();
        let mut roots = RootCertStore::empty();
        for c in CertificateDer::pem_slice_iter(cert.as_bytes()) {
            roots.add(c.unwrap()).unwrap();
        }
        let provider = CryptoProvider {
            kx_groups: groups,
            ..aws_lc_rs::default_provider()
        };
        let client = ClientConfig::builder_with_provider(Arc::new(provider))
            .with_protocol_versions(versions)
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let (a, b) = tokio::io::duplex(1 << 16);
        let server = tokio::spawn(async move { acceptor.accept(b).await.map(|_| ()) });
        let tls = TlsConnector::from(Arc::new(client))
            .connect("mx.test".try_into().unwrap(), a)
            .await
            .unwrap();
        server.await.unwrap().unwrap();
        tls.get_ref()
            .1
            .negotiated_key_exchange_group()
            .map(|g| g.name())
    }

    #[tokio::test]
    async fn a_sender_that_supports_the_hybrid_group_gets_it_in_any_order() {
        use aws_lc_rs::kx_group::{SECP256R1, SECP384R1, X25519, X25519MLKEM768};
        use tokio_rustls::rustls::version::{TLS12, TLS13};
        let both = &[&TLS13, &TLS12][..];
        assert_eq!(
            negotiated(vec![X25519MLKEM768, X25519], both).await,
            Some(NamedGroup::X25519MLKEM768),
            "listed first"
        );
        assert_eq!(
            negotiated(vec![X25519, X25519MLKEM768], both).await,
            Some(NamedGroup::X25519MLKEM768),
            "listed second: a HelloRetryRequest moves it to the hybrid group"
        );
        assert_eq!(
            negotiated(vec![X25519, SECP256R1], both).await,
            Some(NamedGroup::X25519),
            "a classic sender"
        );
        assert_eq!(
            negotiated(vec![X25519, SECP256R1, SECP384R1], both).await,
            Some(NamedGroup::secp384r1),
            "a classic sender that lists P-384 moves to it, by a HelloRetryRequest"
        );
        assert_eq!(
            negotiated(vec![X25519, SECP256R1, SECP384R1], &[&TLS12]).await,
            Some(NamedGroup::secp384r1),
            "and so does one with TLS 1.2"
        );
        assert_eq!(
            negotiated(vec![X25519MLKEM768, X25519, SECP384R1], both).await,
            Some(NamedGroup::X25519MLKEM768),
            "P-384 never comes before the hybrid group"
        );
        assert_eq!(
            negotiated(vec![SECP256R1, X25519], both).await,
            Some(NamedGroup::secp256r1),
            "X25519 and P-256 rank alike, so the sender's order decides"
        );
        assert_eq!(
            negotiated(vec![SECP256R1], both).await,
            Some(NamedGroup::secp256r1)
        );
        assert_eq!(
            negotiated(vec![X25519], &[&TLS12]).await,
            Some(NamedGroup::X25519),
            "TLS 1.2 still works"
        );
        assert_eq!(
            negotiated(vec![X25519MLKEM768, X25519], &[&TLS12]).await,
            Some(NamedGroup::X25519),
            "a TLS 1.2-only client that knows the hybrid group still gets TLS 1.2"
        );
    }

    #[test]
    fn hybrid_needs_tls13() {
        use tokio_rustls::rustls::CipherSuite;
        let groups = [NamedGroup::X25519, NamedGroup::X25519MLKEM768];
        assert!(offers_hybrid(
            Some(&groups),
            &[CipherSuite::TLS13_AES_128_GCM_SHA256]
        ));
        assert!(!offers_hybrid(
            Some(&groups),
            &[CipherSuite::TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256]
        ));
        assert!(!offers_hybrid(
            Some(&[NamedGroup::X25519]),
            &[CipherSuite::TLS13_AES_128_GCM_SHA256]
        ));
        assert!(!offers_hybrid(
            None,
            &[CipherSuite::TLS13_AES_128_GCM_SHA256]
        ));
    }

    fn write_pair(dir: &Path, cert: &str, key: &str, when: SystemTime) {
        for (name, content) in [("cert.pem", cert), ("key.pem", key)] {
            let path = dir.join(name);
            std::fs::write(&path, content).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(when)
                .unwrap();
        }
    }

    fn config_of(acceptor: &TlsAcceptor) -> Arc<ServerConfig> {
        acceptor.config().clone()
    }

    #[test]
    fn reloads_changed_files_and_keeps_the_old_certificate_on_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let (cert, key) = test_cert::self_signed();
        write_pair(dir, &cert, &key, t0);
        let provider =
            TlsProvider::with_recheck(dir.join("cert.pem"), dir.join("key.pem"), Duration::ZERO);
        let first = config_of(&provider.acceptor().expect("loaded"));
        assert!(
            Arc::ptr_eq(&first, &config_of(&provider.acceptor().unwrap())),
            "unchanged files are not reloaded"
        );

        let (cert2, key2) = test_cert::self_signed();
        write_pair(dir, &cert2, &key2, t0 + Duration::from_secs(60));
        let second = config_of(&provider.acceptor().unwrap());
        assert!(!Arc::ptr_eq(&first, &second), "a renewal is picked up");

        write_pair(dir, "broken", "broken", t0 + Duration::from_secs(120));
        assert!(
            Arc::ptr_eq(&second, &config_of(&provider.acceptor().unwrap())),
            "a bad renewal keeps the old certificate"
        );
    }

    #[test]
    fn starts_without_a_certificate_and_picks_one_up_later() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let provider =
            TlsProvider::with_recheck(dir.join("cert.pem"), dir.join("key.pem"), Duration::ZERO);
        assert!(provider.acceptor().is_none());
        let (cert, key) = test_cert::self_signed();
        write_pair(dir, &cert, &key, SystemTime::now());
        assert!(provider.acceptor().is_some());
    }
}
