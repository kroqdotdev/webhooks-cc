//! TLS for every connection whk makes: the API, the event stream, updates,
//! `whk share` and `whk tunnel --live`.
//!
//! The crypto provider is aws-lc-rs, offering the hybrid X25519MLKEM768
//! first, so traffic recorded today cannot be decrypted later by an attack
//! on X25519 alone; ring has no post-quantum key exchange. X25519 comes
//! next, so a server without the hybrid group (a `whk replay` or tunnel
//! target) that takes the client's order needs no extra round trip.
//!
//! aws-lc-rs is the only provider compiled in, and `main` installs it
//! first. reqwest is built without a fallback provider, so it would panic
//! rather than go classic if a client were ever built with none installed;
//! `http_client()` installs it too, for tests and library use.

/// Installs aws-lc-rs as the process's rustls provider. Safe to call any
/// number of times; the first call wins.
pub fn install_provider() {
    use rustls::crypto::aws_lc_rs::{default_provider, kx_group};
    let provider = rustls::crypto::CryptoProvider {
        kx_groups: vec![
            kx_group::X25519MLKEM768,
            kx_group::X25519,
            kx_group::SECP256R1,
            kx_group::SECP384R1,
        ],
        ..default_provider()
    };
    let _ = provider.install_default();
}

/// `reqwest::Client::builder()`, with the provider installed first.
pub fn http_client() -> reqwest::ClientBuilder {
    install_provider();
    reqwest::Client::builder()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_installed_provider_prefers_hybrid_post_quantum_key_exchange() {
        install_provider();
        let provider = rustls::crypto::CryptoProvider::get_default().expect("installed");
        let first = provider.kx_groups.first().expect("a key exchange group");
        let names: Vec<_> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(first.name(), rustls::NamedGroup::X25519MLKEM768);
        assert_eq!(
            names[1],
            rustls::NamedGroup::X25519,
            "classic fallback without a retry"
        );
    }

    #[test]
    fn a_client_builds() {
        http_client().build().expect("client");
    }
}
