#![forbid(unsafe_code)]

use std::{env, error::Error};

use edith_relay::{config::RelayConfig, server::RelayServer};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let secret = env::var("EDITH_RELAY_SECRET").map_err(|_| "EDITH_RELAY_SECRET is required")?;
    let aud = match env::var("EDITH_RELAY_AUD") {
        Ok(aud) => aud,
        Err(env::VarError::NotPresent) => "edith-relay".into(),
        Err(_) => return Err("invalid EDITH_RELAY_AUD".into()),
    };
    let mut config = RelayConfig::new(secret, aud);
    if let Some(bind) = env::var_os("EDITH_RELAY_BIND") {
        config.bind = bind
            .into_string()
            .map_err(|_| "invalid EDITH_RELAY_BIND")?
            .parse()?;
    }
    if let Some(addr) = env::var_os("EDITH_RELAY_HEALTH_BIND") {
        config.health_addr = Some(
            addr.into_string()
                .map_err(|_| "invalid EDITH_RELAY_HEALTH_BIND")?
                .parse()?,
        );
    }
    let server = RelayServer::bind(config).await?;
    tokio::select! {
        result = server.run() => result?,
        result = tokio::signal::ctrl_c() => result?,
    }
    Ok(())
}
