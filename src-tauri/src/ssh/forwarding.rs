//! Remote (`-R`) TCP listeners for one authenticated SSH transport.

use super::Client;
use crate::forwarding::{error_summary, Activity, ForwardRule};
use anyhow::{Context, Result};
use russh::client::{ChannelOpenHandle, Handle, Msg};
use russh::{Channel, ChannelOpenFailure};
use std::{collections::HashMap, net::IpAddr, sync::Arc, time::Duration};
use tokio::{
    net::TcpStream,
    sync::{watch, RwLock},
    time::timeout,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// A request may be in flight even if the caller timed out. The supervisor
/// must cancel it before making the port available for another registration.
#[derive(Debug, thiserror::Error)]
#[error("Remote forwarding registration was not confirmed")]
pub(crate) struct RegistrationUnconfirmed;

struct Route {
    bind: IpAddr,
    host: String,
    port: u16,
    activity: Activity,
    confirmed: watch::Receiver<bool>,
}

impl Route {
    // An incoming channel may immediately follow the server's success
    // reply, before the task awaiting tcpip_forward gets scheduled.
    async fn ready(&self) -> bool {
        let mut confirmed = self.confirmed.clone();
        let cancel = self.activity.cancellation();
        tokio::select! {
            biased;
            _ = cancel.cancelled() => false,
            result = confirmed.wait_for(|value| *value) => result.is_ok(),
        }
    }
}

/// The supervisor reserves one remote port per transport. Pending opens
/// wait on the specific registration they found, never a later replacement.
#[derive(Clone, Default)]
pub(crate) struct RemoteForwards {
    routes: Arc<RwLock<HashMap<u16, Arc<Route>>>>,
    // Only the transport owner (or actual SSH loss) ends this lifetime.
    // Forwarding tasks also hold SSH handles and cannot infer ownership
    // from the number of references.
    closed: tokio_util::sync::CancellationToken,
}

impl RemoteForwards {
    pub(crate) async fn start(
        &self,
        handle: &Handle<Client>,
        rule: &ForwardRule,
        activity: Activity,
    ) -> Result<()> {
        let (confirm, confirmed) = watch::channel(false);
        let route = Route {
            confirmed,
            bind: rule
                .bind_address
                .parse()
                .context("Invalid remote bind address")?,
            host: rule.target_host.clone().context("Missing target host")?,
            port: rule.target_port.context("Missing target port")?,
            activity,
        };
        let port = u32::from(rule.bind_port);
        {
            let mut routes = self.routes.write().await;
            if self.closed.is_cancelled() {
                return Err(russh::Error::Disconnect).context("SSH session closed");
            }
            routes.insert(rule.bind_port, Arc::new(route));
        }
        let granted = tokio::select! {
            biased;
            _ = self.closed() => return Err(russh::Error::Disconnect).context("SSH session closed"),
            result = timeout(REQUEST_TIMEOUT, handle.tcpip_forward(&rule.bind_address, port)) => result,
        };
        // RFC 4254 permits an empty success payload for a fixed port.
        match granted {
            Ok(Ok(actual)) if actual == 0 || actual == port => {
                confirm.send_replace(true);
            }
            result => {
                self.routes.write().await.remove(&rule.bind_port);
                // Dropping the sender also rejects any waiting opens.
                if let Ok(Err(error)) = result {
                    return Err(error).context("SSH server rejected the remote forwarding request");
                }
                return Err(RegistrationUnconfirmed.into());
            }
        }
        Ok(())
    }

    pub(crate) async fn stop(&self, handle: &Handle<Client>, rule: &ForwardRule) -> Result<()> {
        // RFC 4254 §7.1 permits opens until the server acknowledges the
        // cancellation. Refuse them immediately, even if the request fails.
        self.routes.write().await.remove(&rule.bind_port);
        handle
            .cancel_tcpip_forward(&rule.bind_address, u32::from(rule.bind_port))
            .await?;
        Ok(())
    }

    pub(crate) async fn closed(&self) {
        self.closed.cancelled().await
    }

    pub(crate) async fn shutdown(&self) {
        self.closed.cancel();
        for (_, route) in self.routes.write().await.drain() {
            route.activity.cancellation().cancel();
        }
    }

    pub(super) async fn dispatch(
        &self,
        address: &str,
        port: u32,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
    ) {
        // Dropping russh's reply rejects an unmatched or cancelled open with
        // AdministrativelyProhibited. In particular never truncate a u32 port.
        let Ok(port) = u16::try_from(port) else {
            return;
        };
        let Some(route) = self.routes.read().await.get(&port).cloned() else {
            return;
        };
        if !matches_bind(route.bind, address) {
            return;
        }

        // The handler runs in the russh session loop. Resolve DNS, dial the
        // local service and bridge traffic off that loop so a slow target
        // cannot block the terminal or even our own cancellation response.
        tokio::spawn(async move {
            if !route.ready().await {
                return;
            }
            let cancel = route.activity.cancellation();
            let connection = TcpStream::connect((route.host.as_str(), route.port));
            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
                result = timeout(REQUEST_TIMEOUT, connection) => result,
            };
            let socket = match result
                .map_err(std::io::Error::from)
                .and_then(|socket| socket)
            {
                Ok(stream) => stream,
                Err(error) => {
                    route
                        .activity
                        .error(error_summary("Target connection failed", &error.into()));
                    reply.reject(ChannelOpenFailure::ConnectFailed).await;
                    return;
                }
            };
            if cancel.is_cancelled() {
                return;
            }
            reply.accept().await;
            let _stream = route.activity.stream();
            if let Err(error) = crate::socks_proxy::relay_with_cancel(
                socket,
                channel,
                cancel,
                &route.activity.traffic,
            )
            .await
            {
                route
                    .activity
                    .error(error_summary("Payload relay failed", &error));
            }
        });
    }
}

fn matches_bind(bind: IpAddr, connected: &str) -> bool {
    let Ok(address) = connected.parse::<IpAddr>() else {
        return false;
    };
    bind == address || (bind.is_unspecified() && bind.is_ipv4() == address.is_ipv4())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn early_open_waits_for_confirmation_and_fails_closed_on_denial_or_stop() {
        let cancel = tokio_util::sync::CancellationToken::new();
        let (tx, confirmed) = watch::channel(false);
        let route = Route {
            confirmed,
            bind: "127.0.0.1".parse().unwrap(),
            host: "localhost".into(),
            port: 8000,
            activity: Activity::for_test(cancel.clone()),
        };
        let mut pending = Box::pin(route.ready());
        assert!(futures::poll!(&mut pending).is_pending());
        tx.send_replace(true);
        drop(tx);
        assert!(pending.await);
        assert!(route.ready().await);
        cancel.cancel();
        assert!(!route.ready().await);

        let (denied, confirmed) = watch::channel(false);
        let route = Route {
            confirmed,
            activity: Activity::for_test(Default::default()),
            ..route
        };
        drop(denied);
        assert!(!route.ready().await);
    }

    #[test]
    fn exact_bind_requires_the_registered_ip() {
        let bind = "127.0.0.1".parse().unwrap();
        assert!(matches_bind(bind, "127.0.0.1"));
        assert!(!matches_bind(bind, "127.0.0.2"));
        assert!(!matches_bind(bind, "0.0.0.0"));
        assert!(!matches_bind(bind, "::1"));
        assert!(!matches_bind(bind, "localhost"));
        assert!(matches_bind("::1".parse().unwrap(), "0:0:0:0:0:0:0:1"));
    }

    #[test]
    fn wildcard_accepts_only_addresses_in_its_family() {
        let v4 = "0.0.0.0".parse().unwrap();
        let v6 = "::".parse().unwrap();
        assert!(matches_bind(v4, "0.0.0.0"));
        assert!(matches_bind(v4, "192.0.2.3"));
        assert!(!matches_bind(v4, "2001:db8::1"));
        assert!(matches_bind(v6, "2001:db8::1"));
        assert!(!matches_bind(v6, "127.0.0.1"));
        assert!(!matches_bind(v6, ""));
        assert!(!matches_bind(v4, "bogus"));
    }
}

#[cfg(test)]
mod openssh;
