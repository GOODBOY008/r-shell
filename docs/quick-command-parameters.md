# Quick Command parameters

In **Commands**, choose **New snippet** and save a command such as

```sh
tail -n {{lines=50}} -- {{path}}
wc -l -- {{path}}
```

Click the snippet to run it. R-Shell asks for `lines` and `path` once each. Keep
`50` or change it for this run. Entering `/var/log/my app.log` produces this
preview.

```sh
tail -n 50 -- "/var/log/my app.log"
wc -l -- "/var/log/my app.log"
```

Check the displayed terminal and the whole command before confirming. The
action you choose in the list determines what happens after confirmation.

- **Run in active terminal** pastes the command and sends Enter.
- **Insert without running** pastes without adding Enter. A shell with bracketed
  paste disabled may still execute embedded line breaks.
- **Copy to clipboard** works even without a terminal.

Cancel to discard your entries. Changing tabs, disconnecting or replacing a
terminal session cancels a pending run or insert, even if the new session has
the same tab name. Editing or deleting the saved command also cancels the
prompt when the change syncs.

Run and Insert count as uses once the terminal accepts the input. Copy and
cancellation leave the usage count unchanged. If a paste fails, check the
terminal before retrying because it might have received part of the input.

## Writing templates

- `{{name}}` requires a value. `{{name=default}}` starts with an editable value.
  Repeated names share the first non-empty default. All fields must be filled in.
- Names are case-sensitive. Start with a letter or underscore and continue with
  letters, digits, underscores or hyphens. Keep the braces next to the name.
- Use `\{{name}}` to emit `{{name}}` literally. Ordinary shell variables like
  `$HOME` and `${USER}`, and Docker formats like `{{.Names}}`, pass through.
- A snippet without parameters still runs in one click. Plain scripts keep
  existing tabs and line breaks. Parameterized commands can span multiple
  lines. Use spaces for indentation and remove control and text direction
  characters. A default cannot contain braces. For example, put `${HOME}`
  in the template outside the field instead of using `{{path=${HOME}}}`.
- Use each field for **one argument**. Plain words, flags, paths, Unicode names
  and common URLs are supported. Values containing spaces or URL punctuation
  get double quotes unless already inside single or double quotes. Put each
  argument in its own field if a command expects several arguments.
- Keep shell operators and quoting in the template. Fields reject line breaks,
  control characters, quotes, backslashes and shell expansions. Use forward
  slashes in paths. Percent signs require a two-digit hexadecimal escape and
  ampersands must separate query parameters.

Quoting follows common POSIX shell conventions. Check the preview carefully
for other interpreters. For example, Windows `cmd.exe` may expand percent
sequences even inside double quotes. Use trusted templates and review flags,
especially in command position or when passing a script to another interpreter.
Where supported, put `--` before file names to keep them from being interpreted
as options.

Quick Commands saves the template, including defaults, and can sync it. It
discards values entered at invocation when the prompt closes. The terminal,
shell history or system clipboard can still retain the resulting command.
Keep secrets out of snippets and their arguments.
