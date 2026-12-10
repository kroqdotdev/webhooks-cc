//! TLS for every connection whk makes: the API, the event stream, updates,
//! `whk share` and `whk tunnel --live`.
//!
//! The crypto provider is aws-lc-rs, whose default key exchange is the
//! hybrid X25519MLKEM768 (falling back to classic groups for a server that
//! lacks it), so traffic recorded today cannot be decrypted later by an
//! attack on X25519 alone. ring has no post-quantum key exchange.
//!
//! reqwest is built without a provider of its own and panics when none is
//! installed, so a client built anywhere but through `http_client()` fails
//! loudly instead of quietly falling back to classic key exchange.

/// Installs aws-lc-rs as the process's rustls provider. Safe to call any
/// number of times; the first call wins.
pub fn install_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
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
        assert_eq!(first.name(), rustls::NamedGroup::X25519MLKEM768);
    }

    #[test]
    fn a_client_builds() {
        http_client().build().expect("client");
    }
}
