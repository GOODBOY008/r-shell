//! Opt-in test shared by the pinned MinIO fixture and disposable cloud buckets.
use super::*;
use futures::FutureExt;
use serde_json::json;
use settings::{Addressing, S3Target};
use std::{env, panic::AssertUnwindSafe};

fn runtime(stored: Stored) -> Runtime {
    Runtime {
        vault: None,
        passphrase: stored.passphrase.clone(),
        stored,
        plan: None,
        process_lock: None,
    }
}

fn root() -> Records {
    Records::from([(model::ROOT.into(), json!({"name":"All Connections"}))])
}

fn seed(key: &[u8]) -> Records {
    let mut records = root();
    for id in ["keep", "remove"] {
        records.insert(
            format!("connections/{id}"),
            json!({
                "name":id,"host":format!("{id}.example.test"),"username":"fixture","port":22,
                "protocol":"SSH","folderId":"$root"
            }),
        );
    }
    let password = crate::commands::seal_with_key(key, "portable-password", b"").unwrap();
    records.insert(
        "credentials/connections/keep".into(),
        json!({"values":{"password":password}}),
    );
    records.insert("settings/theme".into(), json!("system"));
    records
}

// The backend has successfully written the ciphertext, but its caller never
// receives the response. All reads and writes here go to the real service.
struct LostWriteReply<'a>(&'a dyn ObjectStore);
#[async_trait::async_trait]
impl ObjectStore for LostWriteReply<'_> {
    async fn read(&self, name: &str) -> Result<Option<provider::RemoteFile>, String> {
        self.0.read(name).await
    }
    async fn write(&self, name: &str, body: String, etag: Option<&str>) -> Result<(), String> {
        self.0.write(name, body, etag).await?;
        Err("SYNC_WRITE_UNCERTAIN".into())
    }
    async fn delete(&self, name: &str) -> Result<(), String> {
        self.0.delete(name).await
    }
}

struct Device {
    runtime: Runtime,
    path: PathBuf,
    key: [u8; 32],
    records: Records,
}

impl Device {
    async fn join(
        path: PathBuf,
        key: [u8; 32],
        records: Records,
        options: &Options,
        auth: &ProviderAuth,
    ) -> Result<Self, String> {
        let mut runtime = runtime(Stored::default());
        configure(
            &mut runtime,
            &path,
            &key,
            options.clone(),
            Some(auth.clone()),
            Some(PHRASE.into()),
        )
        .await?;
        Ok(Self {
            runtime,
            path,
            key,
            records,
        })
    }

    async fn preview(&mut self, store: &dyn ObjectStore) -> Result<Preview, String> {
        prepare(&mut self.runtime, store, &self.key, self.records.clone()).await
    }

    async fn apply(
        &mut self,
        store: &dyn ObjectStore,
        preview: &Preview,
        choices: &BTreeMap<String, Choice>,
    ) -> Result<(), String> {
        self.apply_reviewed(store, preview, choices, None).await
    }

    async fn apply_reviewed(
        &mut self,
        store: &dyn ObjectStore,
        preview: &Preview,
        choices: &BTreeMap<String, Choice>,
        consent: Option<&login_policy::LoginConsent>,
    ) -> Result<(), String> {
        let previous = self.runtime.stored.base.clone();
        let batch = commit(
            &mut self.runtime,
            store,
            &self.path,
            &self.key,
            &preview.plan_id,
            self.records.clone(),
            choices,
            preview.upgrade_required,
            consent,
        )
        .await?;
        assert_eq!(read_state(&self.path, &self.key)?.base, previous);
        self.records = batch.snapshot.records;
        acknowledge(&mut self.runtime, &self.path, &self.key, batch.id)
    }
}

const PHRASE: &str = "fixture vault passphrase";

fn device_pair(dir: &tempfile::TempDir) -> (Device, Device) {
    let device = |name: &str, byte| Device {
        runtime: runtime(Stored {
            passphrase: Some(PHRASE.into()),
            ..Default::default()
        }),
        key: [byte; 32],
        path: dir.path().join(name).join("state.enc"),
        records: root(),
    };
    (device("desktop", 11), device("laptop", 22))
}

async fn identity_roundtrip(store: &dyn ObjectStore) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let (mut desktop, mut laptop) = device_pair(&dir);
    let choices = BTreeMap::new();
    let owner = "connections/a";
    desktop.records.insert(owner.into(), json!({
        "name":"App","protocol":"SSH","host":"target","port":22,"username":"app",
        "authMethod":"auto","folderId":"$root",
        "jumpHosts":[{"host":"gw","port":22,"username":"ops","authMethod":"auto","addressFamily":"inet6"}]
    }));
    let initial = desktop.preview(store).await?;
    assert_eq!(initial.snapshot.version, 7);
    desktop.apply(store, &initial, &choices).await?;

    let row = desktop.records.get_mut(owner).unwrap();
    row["identityAgent"] = json!("none");
    row["jumpHosts"][0]["identityFiles"] = json!([]);
    let upgrade = desktop.preview(store).await?;
    assert!(upgrade.upgrade_required);
    assert_eq!(upgrade.snapshot.version, 8);
    desktop.apply(store, &upgrade, &choices).await?;

    let receive = laptop.preview(store).await?;
    laptop.apply(store, &receive, &choices).await?;
    assert_eq!(laptop.records, desktop.records);
    laptop.records.get_mut(owner).unwrap()["jumpHosts"][0]["addressFamily"] = json!("inet");
    let edit = laptop.preview(store).await?;
    laptop.apply(store, &edit, &choices).await?;
    let update = desktop.preview(store).await?;
    assert!(!update.upgrade_required && update.conflicts.is_empty());
    desktop.apply(store, &update, &choices).await?;
    let row = &desktop.records[owner];
    assert_eq!(row["identityAgent"], "none");
    assert_eq!(row["jumpHosts"][0]["addressFamily"], "inet");
    assert_eq!(row["jumpHosts"][0]["identityFiles"], json!([]));
    Ok(())
}

pub(super) async fn exercise_login_policy(store: &dyn ObjectStore) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let (mut desktop, mut laptop) = device_pair(&dir);
    let owners = ["connections/a", "connections/b"];
    for name in owners {
        desktop.records.insert(name.into(), json!({
            "name":name,"protocol":"SSH","host":"target","port":22,"username":"app","folderId":"$root",
            "jumpHosts":[{"host":"gw","port":22,"username":"ops","loginPolicy":"manual"}]
        }));
    }
    let choices = BTreeMap::new();
    let publish = desktop.preview(store).await?;
    assert!(publish.upgrade_required);
    desktop.apply(store, &publish, &choices).await?;
    let receive = laptop.preview(store).await?;
    assert_eq!(receive.snapshot.version, 6);
    laptop.apply(store, &receive, &choices).await?;
    for owner in owners {
        assert_eq!(
            laptop.records[owner]["jumpHosts"][0]["loginPolicy"],
            "manual"
        );
        desktop.records.get_mut(owner).unwrap()["jumpHosts"] = json!([]);
    }
    let update = desktop.preview(store).await?;
    assert_eq!(update.snapshot.version, 6);
    desktop.apply(store, &update, &choices).await?;
    let cloud = store.read(FILE).await?.unwrap();
    let before = laptop.records.clone();
    let pending = laptop.preview(store).await?;
    assert!(!pending.upgrade_required && pending.conflicts.is_empty());
    assert_eq!(
        laptop.apply(store, &pending, &choices).await.unwrap_err(),
        "SYNC_LOGIN_POLICY"
    );
    assert_eq!(store.read(FILE).await?.unwrap().body, cloud.body);

    let approve = |plan: &Preview| {
        serde_json::from_value::<login_policy::LoginConsent>(json!({
            "planId": plan.plan_id, "choices": choices, "affected": owners
        }))
        .unwrap()
    };
    // A concurrent provider write invalidates even a download-only review.
    store.write(FILE, cloud.body, Some(&cloud.etag)).await?;
    assert_eq!(
        laptop
            .apply_reviewed(store, &pending, &choices, Some(&approve(&pending)))
            .await
            .unwrap_err(),
        "SYNC_STALE"
    );
    assert_eq!(laptop.records, before);
    let fresh = laptop.preview(store).await?;
    laptop
        .apply_reviewed(store, &fresh, &choices, Some(&approve(&fresh)))
        .await?;
    assert_eq!(laptop.records, desktop.records);
    Ok(())
}

// A development build already published these fields under v1. Even the
// original writer, whose baseline matches byte-for-byte, must review v4.
pub(super) async fn exercise_legacy_connection_upgrade(
    store: &dyn ObjectStore,
) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let mut legacy = Snapshot {
        version: 1,
        vault_id: model::random_id(),
        revision: 7,
        records: root(),
        ..Default::default()
    };
    legacy.records.insert(
        "connections/desktop".into(),
        json!({"protocol":"RDP","name":"Desktop","host":"desktop.test","port":3389,
               "username":"user","rdpAudio":false,"folderId":"$root"}),
    );
    legacy.records.insert(
        "folders/f".into(),
        json!({"name":"Work","parentId":"$root"}),
    );
    legacy.records.insert(
        "connections/ssh".into(),
        json!({"protocol":"SSH","name":"Server","host":"host.test","port":22,
               "username":"user","folderId":"f"}),
    );
    let original = crypto::encrypt(PHRASE, &legacy)?;
    store.write(FILE, original.clone(), None).await?;
    let mut device = Device {
        runtime: runtime(Stored {
            base: Some(legacy.clone()),
            passphrase: Some(PHRASE.into()),
            ..Stored::default()
        }),
        key: [7; 32],
        path: dir.path().join("state.enc"),
        records: legacy.records.clone(),
    };
    // The cloud moved the SSH host into a folder that was deleted locally
    // alongside the RDP connection. Only the cloud group restores audio.
    let mut earlier = legacy.clone();
    earlier.revision -= 1;
    earlier.records.get_mut("connections/ssh").unwrap()["folderId"] = json!("$root");
    device.records = earlier.records.clone();
    device.records.remove("folders/f");
    device.records.remove("connections/desktop");
    device.records.get_mut("connections/ssh").unwrap()["name"] = json!("Renamed");
    device.runtime.stored.base = Some(earlier);
    let mut grouped = device.preview(store).await?;
    assert_eq!(grouped.snapshot.version, 1);
    assert!(grouped.upgrade_required);
    assert_eq!(grouped.conflicts.len(), 1);
    assert_eq!(grouped.conflicts[0].key, "@relationships");
    let remote = BTreeMap::from([("@relationships".into(), model::Choice::Remote)]);
    grouped.upgrade_required = false;
    assert_eq!(
        device.apply(store, &grouped, &remote).await.unwrap_err(),
        "SYNC_VERSION"
    );
    assert_eq!(store.read(FILE).await?.unwrap().body, original);

    device.runtime.stored.base = Some(legacy.clone());
    device.records = legacy.records.clone();
    let mut review = device.preview(store).await?;
    assert!(review.upgrade_required && review.changes.is_empty());
    assert_eq!(review.snapshot.version, 4);
    review.upgrade_required = false;
    let choices = BTreeMap::new();
    assert_eq!(
        device.apply(store, &review, &choices).await.unwrap_err(),
        "SYNC_VERSION"
    );
    assert_eq!(store.read(FILE).await?.unwrap().body, original);
    assert_eq!(device.runtime.stored.base.as_ref(), Some(&legacy));
    review.upgrade_required = true;
    device.apply(store, &review, &choices).await?;
    let upgraded = crypto::decrypt(PHRASE, &store.read(FILE).await?.unwrap().body)?;
    assert_eq!(
        upgraded,
        Snapshot {
            version: 4,
            revision: 8,
            ..legacy
        }
    );
    assert!(!device.preview(store).await?.upgrade_required);
    Ok(())
}

async fn exercise(
    options: Options,
    auth: ProviderAuth,
    store: &dyn ObjectStore,
    race: &str,
) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let mut desktop = Device::join(
        dir.path().join("desktop/state.enc"),
        [1; 32],
        seed(&[1; 32]),
        &options,
        &auth,
    )
    .await?;
    let mut laptop = Device::join(
        dir.path().join("laptop/state.enc"),
        [2; 32],
        root(),
        &options,
        &auth,
    )
    .await?;

    // Race after the read: exactly one conditional create and one update win.
    let (one, two) = tokio::join!(
        store.write(race, "one".into(), None),
        store.write(race, "two".into(), None)
    );
    assert!(matches!((&one, &two), (Ok(()), Err(e)) | (Err(e), Ok(())) if e == "SYNC_STALE"));
    let old = store.read(race).await?.unwrap();
    let (one, two) = tokio::join!(
        store.write(race, "three".into(), Some(&old.etag)),
        store.write(race, "four".into(), Some(&old.etag))
    );
    assert!(matches!((&one, &two), (Ok(()), Err(e)) | (Err(e), Ok(())) if e == "SYNC_STALE"));

    let first = desktop.preview(store).await?;
    let stale = laptop.preview(store).await?;
    assert!(first.first_sync && stale.first_sync);
    let no_conflicts = BTreeMap::new();
    desktop.apply(store, &first, &no_conflicts).await?;
    assert_eq!(
        laptop
            .apply(store, &stale, &no_conflicts)
            .await
            .unwrap_err(),
        "SYNC_STALE"
    );
    let join = laptop.preview(store).await?;
    assert!(join.first_sync && join.conflicts.is_empty());
    laptop.apply(store, &join, &no_conflicts).await?;
    let secret = laptop.records["credentials/connections/keep"]["values"]["password"]
        .as_str()
        .unwrap();
    assert_eq!(
        crate::commands::open_with_key(&laptop.key, secret, b"").unwrap(),
        "portable-password"
    );
    assert!(crate::commands::open_with_key(&desktop.key, secret, b"").is_err());

    desktop
        .records
        .insert("settings/theme".into(), json!("dark"));
    desktop.records.insert(
        "snippets/list".into(),
        json!({"name":"List","command":"ls","tags":[]}),
    );
    laptop.records.remove("connections/remove");
    laptop
        .records
        .insert("settings/theme".into(), json!("light"));
    let offline = laptop.preview(store).await?;
    let online = desktop.preview(store).await?;
    desktop.apply(store, &online, &no_conflicts).await?;
    assert_eq!(
        laptop
            .apply(store, &offline, &no_conflicts)
            .await
            .unwrap_err(),
        "SYNC_STALE"
    );
    let review = laptop.preview(store).await?;
    assert_eq!(review.conflicts.len(), 1);
    assert_eq!(review.conflicts[0].key, "settings/theme");
    laptop
        .apply(
            store,
            &review,
            &BTreeMap::from([("settings/theme".into(), Choice::Local)]),
        )
        .await?;
    assert_eq!(laptop.records["settings/theme"], "light");
    assert!(laptop.records.contains_key("snippets/list"));
    assert!(laptop
        .runtime
        .stored
        .base
        .as_ref()
        .unwrap()
        .tombstones
        .contains("connections/remove"));

    let pull = desktop.preview(store).await?;
    assert!(pull.conflicts.is_empty());
    desktop.apply(store, &pull, &no_conflicts).await?;
    assert!(!desktop.records.contains_key("connections/remove"));
    let before = desktop.runtime.stored.base.clone().unwrap();

    // Replace a retired identity on this same bucket, then validate a failed
    // switch to a different bucket while the proposed settings are disabled.
    let Target::S3(saved_target) = &mut desktop.runtime.stored.options.target else {
        unreachable!()
    };
    saved_target.access_key_id = "retired-identity".into();
    desktop.runtime.stored.provider_secret = "retired-secret".into();
    configure(
        &mut desktop.runtime,
        &desktop.path,
        &desktop.key,
        options.clone(),
        Some(auth),
        None,
    )
    .await?;
    assert_eq!(desktop.runtime.stored.base.as_ref(), Some(&before));
    let mut invalid = options;
    invalid.enabled = false;
    let Target::S3(new_target) = &mut invalid.target else {
        unreachable!()
    };
    new_target.bucket = "INVALID BUCKET".into();
    assert_eq!(
        configure(
            &mut desktop.runtime,
            &desktop.path,
            &desktop.key,
            invalid,
            None,
            None
        )
        .await
        .unwrap_err(),
        "SYNC_S3_BUCKET_NAME"
    );

    desktop
        .records
        .insert("settings/showConnectionHost".into(), json!(true));
    let update = desktop.preview(store).await?;
    assert_eq!(
        desktop
            .apply(&LostWriteReply(store), &update, &no_conflicts)
            .await
            .unwrap_err(),
        "SYNC_WRITE_UNCERTAIN"
    );
    desktop.runtime = runtime(read_state(&desktop.path, &desktop.key)?);
    assert_eq!(desktop.runtime.stored.base.as_ref(), Some(&before));
    let remote = store.read(FILE).await?.unwrap();
    let published = crypto::decrypt(PHRASE, &remote.body)?;
    assert_eq!(published.revision, before.revision + 1);
    assert!(
        !remote.body.contains("portable-password") && !remote.body.contains("keep.example.test")
    );
    let retry = desktop.preview(store).await?;
    assert!(retry.conflicts.is_empty());
    desktop.apply(store, &retry, &no_conflicts).await?;
    assert_eq!(desktop.runtime.stored.base.as_ref(), Some(&published));
    assert_eq!(store.read(FILE).await?.unwrap().etag, remote.etag);

    store.delete(FILE).await?;
    assert_eq!(
        desktop.preview(store).await.err().as_deref(),
        Some("SYNC_REMOTE_MISSING")
    );
    let mut next = desktop.runtime.stored.options.clone();
    let Target::S3(next_target) = &mut next.target else {
        unreachable!()
    };
    next_target.prefix.push_str("/other-vault");
    configure(
        &mut desktop.runtime,
        &desktop.path,
        &desktop.key,
        next.clone(),
        None,
        None,
    )
    .await?;
    assert!(
        desktop.runtime.stored.base.is_none() && desktop.runtime.stored.last_applied_id.is_none()
    );
    assert!(desktop.runtime.passphrase.is_none());
    configure(
        &mut desktop.runtime,
        &desktop.path,
        &desktop.key,
        next,
        None,
        Some("other phrase".into()),
    )
    .await?;
    let new_provider = desktop.runtime.stored.provider()?;
    assert!(desktop.preview(new_provider.as_ref()).await?.first_sync);
    assert!(new_provider.read(FILE).await?.is_none()); // Only the probe has written to the new prefix.
    Ok(())
}

#[tokio::test]
#[ignore = "requires a disposable S3 bucket; use scripts/test-s3-minio.sh"]
async fn two_devices_sync_through_real_s3() {
    let prefix = env::var("RSHELL_TEST_S3_PREFIX").unwrap_or_else(|_| "r-shell-tests".into());
    let target = Target::S3(S3Target {
        endpoint: env::var("RSHELL_TEST_S3_ENDPOINT").expect("S3 endpoint"),
        region: env::var("RSHELL_TEST_S3_REGION").expect("signing region"),
        bucket: env::var("RSHELL_TEST_S3_BUCKET").expect("disposable bucket"),
        prefix: format!("{}/{}", prefix.trim_matches('/'), model::random_id()),
        access_key_id: env::var("RSHELL_TEST_S3_ACCESS_KEY_ID").expect("test access key ID"),
        addressing: match env::var("RSHELL_TEST_S3_ADDRESSING").as_deref() {
            Ok("virtualHosted") => Addressing::VirtualHosted,
            Err(_) | Ok("path") => Addressing::Path,
            _ => panic!("addressing must be path or virtualHosted"),
        },
    });
    let auth = ProviderAuth {
        secret: env::var("RSHELL_TEST_S3_SECRET_ACCESS_KEY").expect("test secret key"),
        session_token: env::var("RSHELL_TEST_S3_SESSION_TOKEN").ok(),
    };
    let store = provider_for(&target, &auth.secret, auth.session_token.as_deref()).unwrap();
    let options = Options {
        target,
        enabled: true,
        credentials: true,
        managed_keys: false,
        remember_passphrase: true,
        paused: false,
    };
    let race = ".rshell-probe-race";
    exercise_identity_restrictions(store.as_ref()).await;
    exercise_managed_keys(store.as_ref()).await;
    exercise_shared_credentials(store.as_ref()).await;
    let result = AssertUnwindSafe(exercise(options, auth, store.as_ref(), race))
        .catch_unwind()
        .await;
    let cleanup_vault = store.delete(FILE).await;
    let cleanup_race = store.delete(race).await;
    result
        .unwrap_or_else(|err| std::panic::resume_unwind(err))
        .unwrap();
    cleanup_vault.unwrap();
    cleanup_race.unwrap();
}

// Pin all sync I/O to one disposable object; WebDAV tests may share a directory
// with other runs. Both provider adapters use the same transaction exercise.
struct ScopedVault<'a> {
    store: &'a dyn ObjectStore,
    file: String,
}
#[async_trait::async_trait]
impl ObjectStore for ScopedVault<'_> {
    async fn read(&self, name: &str) -> Result<Option<provider::RemoteFile>, String> {
        assert_eq!(name, FILE);
        self.store.read(&self.file).await
    }
    async fn write(&self, name: &str, body: String, etag: Option<&str>) -> Result<(), String> {
        assert_eq!(name, FILE);
        self.store.write(&self.file, body, etag).await
    }
    async fn delete(&self, name: &str) -> Result<(), String> {
        assert_eq!(name, FILE);
        self.store.delete(&self.file).await
    }
}

async fn managed_roundtrip(store: &dyn ObjectStore) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let device = |name: &str, byte| {
        let path = dir.path().join(name);
        let key = [byte; 32];
        let mut rt = runtime(Stored {
            options: Options {
                managed_keys: true,
                credentials: true,
                ..Default::default()
            },
            passphrase: Some(PHRASE.into()),
            ..Default::default()
        });
        rt.vault = Some(Vault::for_test(path.join("keys.enc"), key));
        Device {
            runtime: rt,
            key,
            path: path.join("state.enc"),
            records: root(),
        }
    };
    let mut desktop = device("desktop", 11);
    let mut laptop = device("laptop", 22);
    let source = desktop.runtime.vault.clone().unwrap();
    let target = laptop.runtime.vault.clone().unwrap();
    let phrase = "private-key-test-passphrase";
    let private =
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519).unwrap();
    let text = private
        .encrypt(&mut rand::rng(), phrase)
        .unwrap()
        .to_openssh(russh::keys::ssh_key::LineEnding::LF)
        .unwrap()
        .to_string();
    let key = source
        .import(
            text.clone(),
            "Example key".into(),
            Some(phrase.into()),
            true,
            true,
            None,
        )?
        .id;
    let secret = format!("managedKeys/{key}");
    let unlock = format!("keyPassphrases/{key}");
    desktop.records.insert("connections/Test".into(),json!({"name":"Test","port":22,"username":"test","host":"example.test","managedKeyId":key,"folderId":"$root"}));
    let choices = BTreeMap::new();
    let first = desktop.preview(store).await?;
    assert!(first.upgrade_required);
    assert_eq!(
        commit(
            &mut desktop.runtime,
            store,
            &desktop.path,
            &desktop.key,
            &first.plan_id,
            desktop.records.clone(),
            &choices,
            false,
            None,
        )
        .await
        .err()
        .as_deref(),
        Some("SYNC_VERSION")
    );
    assert!(store.read(FILE).await?.is_none());
    desktop.apply(store, &first, &choices).await?;
    let cloud = store.read(FILE).await?.unwrap();
    let decoded = crypto::decrypt(PHRASE, &cloud.body)?;
    assert_eq!(decoded.version, 2);
    assert_eq!(decoded.records[&secret]["text"], text);
    assert_eq!(decoded.records[&unlock]["passphrase"], phrase);
    assert!(!cloud.body.contains("PRIVATE KEY") && !cloud.body.contains(phrase));

    laptop.runtime.stored.options.managed_keys = false;
    let public = laptop.preview(store).await?;
    assert!(!serde_json::to_string(&public)
        .unwrap()
        .contains("PRIVATE KEY"));
    assert!(!public.snapshot.records.contains_key(&secret));
    laptop.apply(store, &public, &choices).await?;
    assert_eq!(laptop.records["connections/Test"]["managedKeyId"], key);
    assert!(target.snapshot(true)?.keys.is_empty());
    laptop
        .records
        .insert("settings/theme".into(), json!("dark"));
    let public_edit = laptop.preview(store).await?;
    laptop.apply(store, &public_edit, &choices).await?;
    assert_eq!(
        crypto::decrypt(PHRASE, &store.read(FILE).await?.unwrap().body)?.records[&secret],
        decoded.records[&secret]
    );

    laptop.runtime.stored.options.managed_keys = true;
    laptop.runtime.stored.options.credentials = false;
    let key_only = laptop.preview(store).await?;
    let incoming = commit(
        &mut laptop.runtime,
        store,
        &laptop.path,
        &laptop.key,
        &key_only.plan_id,
        laptop.records.clone(),
        &choices,
        false,
        None,
    )
    .await?;
    let pending = laptop.runtime.stored.pending.as_ref().unwrap();
    let managed = pending.managed.as_ref().unwrap();
    // Simulate a crash between the vault's atomic rename and the sync baseline
    // rename. Recovery uses the durable receipt and can replay exactly once.
    target.apply(managed.revision, &incoming.id, &managed.patch)?;
    assert!(target.has_applied(&incoming.id)?);
    laptop.runtime = runtime(read_state(&laptop.path, &laptop.key)?);
    laptop.runtime.vault = Some(target.clone());
    laptop.records = incoming.snapshot.records;
    let imported_revision = target.snapshot(false)?.revision;
    acknowledge(&mut laptop.runtime, &laptop.path, &laptop.key, incoming.id)?;
    assert_eq!(target.snapshot(false)?.revision, imported_revision);
    assert_eq!(target.snapshot(true)?.keys[&key].text, text);
    assert!(target.snapshot(true)?.keys[&key].passphrase.is_none());
    laptop.runtime.stored.options.credentials = true;
    let include_phrase = laptop.preview(store).await?;
    laptop.apply(store, &include_phrase, &choices).await?;
    assert_eq!(
        target.snapshot(true)?.keys[&key].passphrase.as_deref(),
        Some(phrase)
    );

    // A scope change after preview invalidates even an otherwise unchanged upload.
    let stale = desktop.preview(store).await?;
    source.update(key.clone(), None, Some(false), None)?;
    assert_eq!(
        desktop.apply(store, &stale, &choices).await.unwrap_err(),
        "SYNC_STALE"
    );
    let withdrawal = desktop.preview(store).await?;
    desktop.apply(store, &withdrawal, &choices).await?;
    let after = crypto::decrypt(PHRASE, &store.read(FILE).await?.unwrap().body)?;
    assert!(after.tombstones.contains(&secret) && !after.records.contains_key(&unlock));
    assert!(source.snapshot(true)?.withdrawals.is_empty());
    let offline = laptop.preview(store).await?;
    assert!(offline.conflicts.is_empty());
    laptop.apply(store, &offline, &choices).await?;
    assert!(target.snapshot(true)?.local_only.contains(&key));
    assert!(
        !crypto::decrypt(PHRASE, &store.read(FILE).await?.unwrap().body)?
            .records
            .contains_key(&secret)
    );
    Ok(())
}

pub(super) async fn exercise_identity_restrictions(store: &dyn ObjectStore) {
    let scoped = ScopedVault {
        store,
        file: format!(".rshell-identity-{}", model::random_id()),
    };
    let result = AssertUnwindSafe(identity_roundtrip(&scoped))
        .catch_unwind()
        .await;
    let cleanup = scoped.delete(FILE).await;
    result
        .unwrap_or_else(|err| std::panic::resume_unwind(err))
        .unwrap();
    cleanup.unwrap();
}

pub(super) async fn exercise_managed_keys(store: &dyn ObjectStore) {
    let scoped = ScopedVault {
        store,
        file: format!(".rshell-managed-{}", model::random_id()),
    };
    let result = AssertUnwindSafe(managed_roundtrip(&scoped))
        .catch_unwind()
        .await;
    let cleanup = scoped.delete(FILE).await;
    result
        .unwrap_or_else(|err| std::panic::resume_unwind(err))
        .unwrap();
    cleanup.unwrap();
}

pub(super) async fn exercise_shared_credentials(store: &dyn ObjectStore) {
    let scoped = ScopedVault {
        store,
        file: format!(".rshell-credentials-{}", model::random_id()),
    };
    let result = AssertUnwindSafe(credentials_roundtrip(&scoped))
        .catch_unwind()
        .await;
    let cleanup = scoped.delete(FILE).await;
    result
        .unwrap_or_else(|err| std::panic::resume_unwind(err))
        .unwrap();
    cleanup.unwrap();
}

async fn credentials_roundtrip(store: &dyn ObjectStore) -> Result<(), String> {
    let dir = tempfile::tempdir().unwrap();
    let device = |name: &str, byte, credentials| Device {
        runtime: runtime(Stored {
            options: Options {
                credentials,
                ..Default::default()
            },
            passphrase: Some(PHRASE.into()),
            ..Default::default()
        }),
        key: [byte; 32],
        path: dir.path().join(name).join("state.enc"),
        records: root(),
    };
    let mut desktop = device("desktop", 11, true);
    let mut laptop = device("laptop", 22, false);
    let choices = BTreeMap::new();
    let key = "sharedCredentials/acct";
    let password = crate::commands::seal_with_key(&desktop.key, "first-password", b"")?;
    desktop.records.insert(key.into(), json!({
        "name":"Test account","username":"test","updatedAt":"2026-01-01","values":{"password":password}
    }));
    for name in ["one", "two"] {
        desktop.records.insert(format!("connections/{name}"), json!({
            "name":name,"port":22,"username":"test","host":name,"folderId":"$root","askForPassword":true,
            "jumpHosts":[{"host":"jump","port":22,"username":"test","credentialId":"?"}]
        }));
        desktop.records.insert(
            format!("credentials/connections/{name}"),
            json!({
                "values":{"credentialId":"acct","jumpHosts":[{"credentialId":"acct"}]}
            }),
        );
    }
    let mut first = desktop.preview(store).await?;
    assert!(first.upgrade_required);
    assert_eq!(first.snapshot.version, 3);
    first.upgrade_required = false;
    assert_eq!(
        desktop.apply(store, &first, &choices).await.unwrap_err(),
        "SYNC_VERSION"
    );
    assert!(store.read(FILE).await?.is_none());
    first.upgrade_required = true;
    desktop.apply(store, &first, &choices).await?;
    let published = store.read(FILE).await?.unwrap();
    assert!(!published.body.contains("first-password"));

    // Upgrading an existing vault is a separate decision. Public-only
    // devices receive the site even when they opt out of secrets.
    let site = json!({
        "name":"Website", "protocol":"WEB", "host":"site.test", "port":443,
        "username":"", "folderId":"$root",
        "web":{"url":"https://site.test/#/nodes","route":{"kind":"direct"}}
    });
    desktop
        .records
        .insert("connections/site".into(), site.clone());
    let mut upgrade = desktop.preview(store).await?;
    assert_eq!(upgrade.snapshot.version, 4);
    assert!(upgrade.upgrade_required);
    upgrade.upgrade_required = false;
    assert_eq!(
        desktop.apply(store, &upgrade, &choices).await.unwrap_err(),
        "SYNC_VERSION"
    );
    assert_eq!(store.read(FILE).await?.unwrap().etag, published.etag);
    upgrade.upgrade_required = true;
    desktop.apply(store, &upgrade, &choices).await?;
    let public = laptop.preview(store).await?;
    assert_eq!(public.snapshot.records["connections/site"], site);
    assert_eq!(public.snapshot.version, 4);
    assert!(!public.upgrade_required);
    assert!(!public
        .snapshot
        .records
        .keys()
        .any(|key| model::secret_key(key)));
    laptop.apply(store, &public, &choices).await?;
    laptop.runtime.stored.options.credentials = true;
    let join = laptop.preview(store).await?;
    assert!(join.conflicts.is_empty());
    laptop.apply(store, &join, &choices).await?;
    let local = laptop.records[key]["values"]["password"].as_str().unwrap();
    assert_eq!(
        crate::commands::open_with_key(&laptop.key, local, b"")?,
        "first-password"
    );
    assert!(crate::commands::open_with_key(&desktop.key, local, b"").is_err());
    for name in ["one", "two"] {
        let fields = &laptop.records[&format!("credentials/connections/{name}")]["values"];
        assert_eq!(fields["credentialId"], "acct");
        assert_eq!(fields["jumpHosts"][0]["credentialId"], "acct");
    }
    desktop.records.get_mut(key).unwrap()["values"]["password"] = json!(
        crate::commands::seal_with_key(&desktop.key, "rotated-password", b"")?
    );
    let rotation = desktop.preview(store).await?;
    assert_eq!(rotation.changes.len(), 1);
    assert_eq!(rotation.changes[0].key, key);
    desktop.apply(store, &rotation, &choices).await?;
    laptop.records.get_mut(key).unwrap()["values"]["password"] = json!(
        crate::commands::seal_with_key(&laptop.key, "offline-password", b"")?
    );
    let conflict = laptop.preview(store).await?;
    assert_eq!(conflict.conflicts.len(), 1);
    let preview = serde_json::to_string(&conflict).unwrap();
    assert!(!preview.contains("offline-password") && !preview.contains("rotated-password"));
    laptop
        .apply(
            store,
            &conflict,
            &BTreeMap::from([(key.into(), Choice::Remote)]),
        )
        .await?;
    let local = laptop.records[key]["values"]["password"].as_str().unwrap();
    assert_eq!(
        crate::commands::open_with_key(&laptop.key, local, b"")?,
        "rotated-password"
    );
    laptop.records.remove(key);
    assert!(matches!(laptop.preview(store).await,Err(e) if e=="SYNC_REFERENCES"));
    Ok(())
}
