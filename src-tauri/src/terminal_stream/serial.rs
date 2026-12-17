//! Serial ports use blocking OS calls. Keep reads and writes independent so
//! that an idle device or a full terminal output queue never stalls input.
use super::Input;
use crate::local_pty::LocalPtyEvent;
use anyhow::{anyhow, ensure, Result};
use serial2::SerialPort;
use std::{io, sync::Arc, time::Duration};
use tokio::{runtime::Handle, sync::mpsc, task};
use tokio_util::sync::CancellationToken;

// Recheck cancellation between OS calls, including during a stalled paste.
const IO_TIMEOUT: Duration = Duration::from_millis(100);

fn configure(
    mut settings: serial2::Settings,
    baud_rate: u32,
    cancel: &CancellationToken,
) -> io::Result<serial2::Settings> {
    settings.set_raw();
    settings.set_baud_rate(baud_rate)?;
    if cancel.is_cancelled() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(settings)
}

#[cfg(unix)]
fn open_device(device: &str, baud_rate: u32, cancel: &CancellationToken) -> Result<SerialPort> {
    use std::{
        fs::{OpenOptions, TryLockError},
        os::{
            fd::OwnedFd,
            unix::fs::{FileTypeExt, OpenOptionsExt},
        },
    };

    // Resolve stable /dev/serial/by-id aliases before checking the target.
    let path = std::fs::canonicalize(device)?;
    ensure!(
        path.starts_with("/dev") && path.metadata()?.file_type().is_char_device(),
        "Expected a serial device under /dev"
    );
    // Match serial2's open flags, but lock the descriptor *before* changing
    // the baud rate. A duplicate tab must not reconfigure the original port.
    ensure!(!cancel.is_cancelled(), "Serial open cancelled");
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_NOFOLLOW)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => anyhow::bail!("Serial device is already in use"),
        // Some device filesystems do not support advisory locks on TTYs.
        Err(TryLockError::Error(e)) if e.kind() == io::ErrorKind::Unsupported => {}
        Err(e) => return Err(e.into()),
    }
    // The lock follows this open file description and goes away on close.
    let mut port = SerialPort::from(OwnedFd::from(file));
    let settings = configure(port.get_configuration()?, baud_rate, cancel)?;
    port.set_configuration(&settings)?;
    Ok(port)
}

#[cfg(windows)]
use self::open_com_port as open_device;

#[cfg(any(windows, test))]
fn open_com_port(device: &str, baud_rate: u32, cancel: &CancellationToken) -> Result<SerialPort> {
    // serial2 supplies the Win32 device namespace prefix itself.
    let name = device
        .strip_prefix(r"\\.\")
        .unwrap_or(device)
        .to_ascii_uppercase();
    let number = name.strip_prefix("COM").unwrap_or_default();
    ensure!(
        number.bytes().all(|b| b.is_ascii_digit()) && number.parse::<u32>().is_ok_and(|n| n > 0),
        "Expected a COM port such as COM3"
    );
    Ok(SerialPort::open(name, |settings| {
        configure(settings, baud_rate, cancel)
    })?)
}

pub(super) async fn open(device: String, baud_rate: u32) -> Result<SerialPort> {
    ensure!(baud_rate > 0, "Serial baud rate must be positive");
    ensure!(!device.trim().is_empty(), "Serial device is required");
    // Dropping a blocking task's JoinHandle doesn't stop its OS call. Check
    // cancellation both before opening and before modifying the device.
    let cancel = CancellationToken::new();
    let _on_drop = cancel.clone().drop_guard();
    task::spawn_blocking(move || {
        ensure!(!cancel.is_cancelled(), "Serial open cancelled");
        let mut port = open_device(device.trim(), baud_rate, &cancel).map_err(|error| {
            anyhow!("Could not open serial device at {baud_rate} baud: {error}")
        })?;
        port.set_read_timeout(IO_TIMEOUT)?;
        port.set_write_timeout(IO_TIMEOUT)?;
        Ok(port)
    })
    .await?
}

fn retry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
    )
}

pub(super) async fn run(
    port: SerialPort,
    mut input: mpsc::Receiver<Input>,
    output: mpsc::Sender<LocalPtyEvent>,
    cancel: CancellationToken,
) -> Result<()> {
    // Either worker ending must release the other, without cancelling the
    // parent task that still needs to deliver the exit or error event.
    let stop = cancel.child_token();
    let _on_drop = stop.clone().drop_guard();
    let port = Arc::new(port);
    let reader_port = port.clone();
    let reader_stop = stop.clone();
    let reader = task::spawn_blocking(move || -> Result<()> {
        let _stop_writer = reader_stop.drop_guard_ref();
        let runtime = Handle::current();
        let mut buf = vec![0; 16 * 1024];
        while !reader_stop.is_cancelled() {
            let len = match reader_port.read(&mut buf) {
                Ok(0) => break,
                Ok(len) => len,
                Err(e) if retry(&e) => continue,
                Err(e) => return Err(e.into()),
            };
            let event = LocalPtyEvent::Output(buf[..len].to_vec());
            if !matches!(
                runtime.block_on(reader_stop.run_until_cancelled(output.send(event))),
                Some(Ok(()))
            ) {
                break;
            }
        }
        Ok(())
    });
    let writer = task::spawn_blocking(move || -> Result<()> {
        let _stop_reader = stop.drop_guard_ref();
        let runtime = Handle::current();
        while let Some(Some((data, ack))) = runtime.block_on(stop.run_until_cancelled(input.recv()))
        {
            let mut remaining = data.as_slice();
            while !remaining.is_empty() {
                if stop.is_cancelled() {
                    return Ok(());
                }
                match port.write(remaining) {
                    Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero).into()),
                    Ok(n) => remaining = &remaining[n..],
                    Err(e) if retry(&e) => continue,
                    Err(e) => return Err(e.into()),
                }
            }
            let _ = ack.send(Ok(()));
        }
        Ok(())
    });
    // Await both workers so a subsequent reconnect can reopen the device.
    let (read, write) = tokio::join!(reader, writer);
    read??;
    write?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_invalid_serial_parameters() {
        for name in ["COM0", "COM", "COM3/foo", "NUL", r"\\.\PhysicalDrive0"] {
            assert!(open_com_port(name, 9600, &CancellationToken::new()).is_err());
        }
        assert!(open(String::new(), 9600).await.is_err());
        assert!(open("COM1".into(), 0).await.is_err());
        assert!(open("Cargo.toml".into(), 9600).await.is_err());
        #[cfg(unix)]
        assert!(open("/dev/null".into(), 9600).await.is_err());
    }

    // Linux PTYs implement the serial configuration ioctls used by serial2.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn duplicate_open_cannot_change_baud_rate_and_close_releases_lock() -> Result<()> {
        use portable_pty::{native_pty_system, PtySize};
        let pair = native_pty_system().openpty(PtySize::default())?;
        let device = pair
            .master
            .tty_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let first = open(device.clone(), 9600).await?;
        let error = open(device.clone(), 115200).await.unwrap_err();
        assert!(error.to_string().contains("already in use"));
        assert_eq!(first.get_configuration()?.get_baud_rate()?, 9600);
        drop(first);
        let second = open(device, 115200).await?;
        assert_eq!(second.get_configuration()?.get_baud_rate()?, 115200);
        Ok(())
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn serial_pty_round_trip_and_cancel_blocked_write() -> Result<()> {
        use portable_pty::{native_pty_system, PtySize};
        use std::io::{Read, Write};
        use tokio::{sync::oneshot, time::timeout};

        let pair = native_pty_system().openpty(PtySize::default())?;
        let device = pair.master.tty_name().unwrap();
        let port = open(device.to_string_lossy().into_owned(), 115200).await?;
        drop(pair.slave);
        let settings = port.get_configuration()?;
        assert_eq!(settings.get_baud_rate()?, 115200);
        assert_eq!(settings.get_char_size()?, serial2::CharSize::Bits8);
        assert_eq!(settings.get_parity()?, serial2::Parity::None);
        assert_eq!(settings.get_stop_bits()?, serial2::StopBits::One);
        assert_eq!(settings.get_flow_control()?, serial2::FlowControl::None);

        let (input, inputs) = mpsc::channel(1);
        let (output, mut events) = mpsc::channel(1);
        let cancel = CancellationToken::new();
        let worker = tokio::spawn(run(port, inputs, output, cancel.clone()));
        let limit = Duration::from_secs(3);
        let mut peer = pair.master.take_writer()?;
        peer.write_all(b"\x00\xff\r\n")?;
        let mut received = Vec::new();
        while received.len() < 4 {
            let Some(LocalPtyEvent::Output(bytes)) = timeout(limit, events.recv()).await? else {
                panic!("Expected serial output");
            };
            received.extend(bytes);
        }
        assert_eq!(received, b"\x00\xff\r\n");

        let (ack, done) = oneshot::channel();
        input.send((b"\xff\n\x00".to_vec(), ack)).await.unwrap();
        timeout(limit, done).await???;
        let mut reader = pair.master.try_clone_reader()?;
        let mut buf = [0; 3];
        reader.read_exact(&mut buf)?;
        assert_eq!(&buf, b"\xff\n\x00");

        // The master no longer drains input. A partial write must neither
        // acknowledge the frame early nor prevent the user closing the tab.
        let (ack, mut done) = oneshot::channel();
        input.send((vec![1; 1024 * 1024], ack)).await.unwrap();
        assert!(timeout(IO_TIMEOUT * 2, &mut done).await.is_err());
        cancel.cancel();
        timeout(limit, worker).await???;
        assert!(done.await.is_err());
        Ok(())
    }
}
