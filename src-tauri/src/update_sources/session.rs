use super::{Channel, SelectedUpdate, Source, Sources};
use serde::Serialize;
use tauri::Url;
use tauri_plugin_updater::{Update, UpdaterBuilder};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateMeta {
    pub selection_id: String,
    pub version: String,
    current_version: String,
    body: Option<String>,
    pub ready: bool,
}

pub(crate) struct InstallRequest<'a> {
    pub selection_id: &'a str,
    pub channel: Channel,
    pub version: &'a str,
}

/// Held under the same lock across check, download and installation. Only the
/// backend owns artifact URLs, signatures, proxies and the install destination.
#[derive(Default)]
pub(crate) enum UpdateSession {
    #[default]
    Idle,
    Available {
        id: String,
        selected: Box<SelectedUpdate>,
    },
    Ready(UpdateMeta),
}

impl UpdateSession {
    pub fn ready(&self) -> Option<UpdateMeta> {
        match self {
            Self::Ready(meta) => Some(meta.clone()),
            _ => None,
        }
    }

    pub async fn refresh(
        &mut self,
        sources: &Sources,
        channel: Channel,
        proxy: Option<Url>,
        mut builder: impl FnMut() -> UpdaterBuilder,
        switched: impl Fn(Source),
    ) -> Result<Option<UpdateMeta>, String> {
        // The process version remains old until relaunch. A second update
        // while waiting for restart would overwrite the first one.
        if let Self::Ready(meta) = self {
            return Ok(Some(meta.clone()));
        }
        if let Self::Available { selected, .. } = self {
            if !channel.accepts(&selected.update.version) || selected.update.proxy != proxy {
                *self = Self::Idle;
            }
        }
        // A transient failure retains the last announcement for these settings.
        let result = sources
            .check(
                channel,
                || {
                    let b = builder();
                    match &proxy {
                        Some(url) => b.proxy(url.clone()),
                        None => b,
                    }
                },
                switched,
            )
            .await?;
        let Some(selected) = result else {
            *self = Self::Idle;
            return Ok(None);
        };
        let meta = UpdateMeta {
            selection_id: rand::random::<u128>().to_string(),
            version: selected.update.version.clone(),
            current_version: selected.update.current_version.clone(),
            body: selected.update.body.clone(),
            ready: false,
        };
        *self = Self::Available {
            id: meta.selection_id.clone(),
            selected: Box::new(selected),
        };
        Ok(Some(meta))
    }

    pub async fn install(
        &mut self,
        request: InstallRequest<'_>,
        verify_target: impl Fn() -> Result<(), String>,
        progress: impl FnMut(u64, Option<u64>),
        switched: impl Fn(Source),
        install: impl FnOnce(&Update, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        let Self::Available { id, selected } = self else {
            return Err("STALE_UPDATE".into());
        };
        let update = &selected.update;
        if id != request.selection_id
            || update.version != request.version
            || !request.channel.accepts(&update.version)
        {
            return Err("STALE_UPDATE".into());
        }
        if let Err(error) = verify_target() {
            *self = Self::Idle;
            return Err(error);
        }
        // Transport failures may be retried. Once verified bytes reach the
        // installer, retire this selection even if the local operation fails.
        let mut downloaded = false;
        let result = selected
            .apply(progress, switched, |update, bytes| {
                downloaded = true;
                verify_target()?;
                install(update, bytes)
            })
            .await;
        if result.is_ok() {
            *self = Self::Ready(UpdateMeta {
                selection_id: id.clone(),
                version: update.version.clone(),
                current_version: update.current_version.clone(),
                body: update.body.clone(),
                ready: true,
            });
        } else if downloaded {
            *self = Self::Idle;
        }
        result
    }
}

/// The launch snapshot must precede the first check. Taking it when the
/// download starts could legitimize a replacement made while the UI was open.
#[cfg_attr(not(target_os = "macos"), derive(Default))]
pub(crate) struct PendingUpdate {
    pub session: tokio::sync::Mutex<UpdateSession>,
    #[cfg(target_os = "macos")]
    launch: Option<super::macos::LaunchBundle>,
}

#[cfg(target_os = "macos")]
impl Default for PendingUpdate {
    fn default() -> Self {
        Self {
            session: Default::default(),
            launch: super::macos::LaunchBundle::capture(),
        }
    }
}

impl PendingUpdate {
    pub fn verify_target(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        if !tauri::is_dev() {
            return super::macos::LaunchBundle::verify(self.launch.as_ref());
        }
        Ok(())
    }
}
