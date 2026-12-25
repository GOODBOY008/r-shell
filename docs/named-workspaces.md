# Named workspaces

A workspace saves a set of tabs and the way you arranged them. For example, you can keep a build server and its logs in one pane and a dashboard in another, then reopen the set with one click.

## Save and reopen

1. Open saved connections, local terminals or dashboards. Arrange the splits and select the tab you want to see in each pane.
2. Choose **Workspaces** in the left sidebar, then **Save current workspace**. Review the tab count and enter a unique name. To pick an icon, click the icon beside the name. Choose **Save**.
3. Click the saved name to open the set. R-Shell keeps existing sessions and unsaved editors open, placing the saved layout alongside them. In an empty window the saved layout fills the available space.

R-Shell restores tab order, split directions and proportions, each pane's selected tab and the focused pane. Visible connections start first. Background connections wait until you select their tabs.

If an SSH destination or jump host requires [manual login](ssh-authentication.md#automatic-login), choose **Connect** in that tab. A tab opened with this restriction still waits for your click if you later change the policy to automatic.

If a pending connection changes while the app is running, R-Shell pauses before signing in. This includes changes to the host, port, protocol, linked account name, proxy or jump host, serial device or baud rate. Check the saved profile and choose **Connect** to accept the new settings. The tab menu’s **Reconnect** action performs the same check. A tab waiting for your approval still needs it after restarting the app.

## Edit a workspace

Choose **… → Change icon** beside a workspace to preview the same icons available for dashboards. Choose **Save** to apply the change or **Cancel** to discard it. **Default** restores the stacked layers icon. You can change the icon even when no tabs are open.

The **…** menu also lets you rename or delete the workspace. **Update from current tabs** replaces the saved layout with all eligible tabs in the window, including any open before you loaded the workspace. Renaming and updating the layout keep your chosen icon. Deleting a workspace leaves open sessions and saved connections intact.

## What is saved

- Saved SSH, SFTP, FTP/FTPS, RDP, VNC, Telnet, raw TCP and serial connections reopen in fresh tabs. Local terminals start fresh shells. An already open dashboard keeps its existing tab.
- R-Shell skips unsaved connections and editor tabs and collapses panes left empty. It does not replay terminal input or store command history, shell state or file contents in the workspace. If you enable tmux auto-restore, duplicate SSH tabs may share a remote shell and tmux may retain its state.
- A workspace references the current saved profiles and dashboards by ID. Passwords and keys stay in their usual credential stores. If a reference is missing or the protocol has changed, R-Shell skips that tab and reports the count.
- Named workspaces stay on this device across restarts, even with **Reconnect Sessions on Startup** disabled. They are stored separately under `r-shell-named-workspaces` and excluded from configuration exports and cloud sync.
