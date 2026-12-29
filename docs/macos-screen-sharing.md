# Connect to macOS Screen Sharing

Use a Mac account authorized for Screen Sharing. The Mac must offer Apple
Remote Desktop (ARD) authentication type 30. Your administrator can confirm
access on a managed Mac. Leave managed settings in place. You can keep the
legacy VNC password option off.

## Protect the connection

Type 30 encrypts the login credentials. It does not verify the server's
identity or encrypt the screen, keyboard, mouse or clipboard traffic. Use a
trusted network or an approved secure tunnel.

If SSH access is permitted, connect to the Mac over SSH and verify its host
key. In the SSH tab, create a [local port forwarding rule](port-forwarding.md)
with listener `127.0.0.1:15900` and destination `127.0.0.1:5900`. Start the
rule and keep that tab open. The SSH connection must end on the Mac to protect
the full route. A tunnel ending on a gateway leaves the last hop exposed.

## Sign in

1. Create a **VNC** connection. For the tunnel above, enter host `127.0.0.1`
   and port `15900`. For a direct connection, enter the Mac's address and
   Screen Sharing port, usually `5900`.
2. Choose **macOS Screen Sharing** and enter the Mac account's short name.
   On the **Auth** tab, keep **Ask every time** and enter the password for
   this connection. If permitted, you can [save a password or link an account](shared-credentials.md).
3. Select **Connect**. The username and password must each be 1–63 UTF-8 bytes
   with no NUL characters. Some characters take more than one byte.

If the Mac does not offer type 30, R-Shell stops without trying your Mac
password with another method. Check the address and access policy with your
administrator. Existing standard VNC connections still support a VNC password
or no authentication, depending on the server.

Update your other devices before syncing or exporting a saved Mac connection.
It requires [format v5](cloud-sync.md#included-configuration).

## Verify on a test Mac

Use an authorized test account on a Mac with Screen Sharing enabled and legacy
VNC passwords disabled. Save the connection with **Ask every time**.

1. Connect and confirm that the R-Shell tab shows the Mac's current screen.
   A locked Mac may still show its login screen after authentication.
2. If the account has control permission, open a blank document on the test
   desktop. Click in it, type a test character and delete it. Confirm the
   screen updates after each action.
3. Disconnect and reconnect. Check that the password prompt appears again
   and that cancelling it leaves the connection closed.
