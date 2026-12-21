# ByteOS

ByteOS is a small Windows-and-Linux-style operating system written in Fusion.
It runs on the Fusion virtual machine as FUS2 bytecode. It ships no native
binaries: the kernel, filesystem, shell and utilities are one Fusion source
file.

The single source image is [`../fusion/examples/byteos.fusion`](../fusion/examples/byteos.fusion).
The earlier duplicate at `os/byteos.fusion` was merged into it and removed.

## Install

ByteOS needs Python 3.10 or newer. The repository installers copy the
dependency-free Fusion package, the ByteOS image and its host runner, compile
`byteos.fbc` and write three launchers: `byteos` for POSIX shells, `byteos.ps1`
for PowerShell and `byteos.cmd` for Windows Command Prompt.

### pip and pipx

The Python package defines a `byteos` console command and includes the ByteOS
image (`fusion/examples/byteos.fusion`) as package data. Install a wheel,
source archive, or the published package with pip or pipx; no repository
checkout is needed:

```sh
python -m pip install /path/to/fusion_lang-*.whl
# or in an isolated environment:
pipx install /path/to/fusion_lang-*.whl
byteos
```

If the package is available from an index, install it by name instead:
`python -m pip install fusion-lang` or `pipx install fusion-lang`.

### Linux and macOS

```sh
sh os/install.sh
byteos
```

The default install directory is `~/.local/share/byteos` (or
`$XDG_DATA_HOME/byteos`) and the launcher goes in `~/.local/bin`. The installer
adds that directory to your shell PATH with one marked block. Open a new
terminal after install.

### PowerShell

```powershell
pwsh os/install.ps1
# or Windows PowerShell 5.1:
powershell -ExecutionPolicy Bypass -File .\os\install.ps1
```

### Windows Command Prompt

```bat
os\install.cmd
```

On Windows the default install directory is `%LOCALAPPDATA%\ByteOS` and the
launchers are in `%LOCALAPPDATA%\ByteOS\bin`. The PowerShell and CMD installers
call the same `os/install.py` script and add that directory to the user PATH.

From PowerShell on Windows, `byteos.cmd` also works when script execution is
restricted. Run `byteos.ps1` directly only when your execution policy allows
local scripts, or use `powershell -ExecutionPolicy Bypass -File byteos.ps1`.

### Installer options

| Option | Meaning |
| --- | --- |
| `--prefix DIR` | Set the install directory. `-Prefix` in PowerShell. |
| `--bin-dir DIR` | Set the launcher directory. `-BinDir` in PowerShell. |
| `--python PATH` | Put this Python interpreter in the launchers. `-Python` in PowerShell. |
| `--no-path` | Do not change the user PATH. `-NoPathUpdate` in PowerShell. |

Examples:

```sh
sh os/install.sh --prefix "$HOME/byteos" --bin-dir "$HOME/byteos/bin" --no-path
pwsh os/install.ps1 -Prefix C:\ByteOS -BinDir C:\ByteOS\bin -NoPathUpdate
```

Set `BYTEOS_SOURCE=1` to run the `.fusion` source instead of `byteos.fbc`.
This is useful when editing the image.

## Run from the repository

```sh
python3 -m fusion fusion/examples/byteos.fusion
sh os/run.sh
python3 os/byteos.py

# Compile once, then run the bytecode on any Fusion VM runner:
python3 -m fusion fusion/examples/byteos.fusion --emit-bytecode build/byteos.fbc
python3 -m fusion --verify build/byteos.fbc
python3 -m fusion --run-bytecode build/byteos.fbc
```

Use `sh os/run.sh` or `python3 os/byteos.py` for `--state FILE` and
`--version`.  The plain `python3 -m fusion` commands run the image without the
host runner.

## Persist state in a file

Pass `--state FILE` to keep the virtual filesystem between sessions:

```sh
byteos --state ~/.byteos.state
sh os/run.sh --state state.txt
```

On Windows, pass the same option to either launcher:

```bat
byteos.cmd --state state.txt
```

```powershell
byteos.ps1 --state state.txt
```

The host runner loads `FILE` when it exists and saves the state when ByteOS
exits.  The state is saved on normal exit: `exit`/`quit`/`logout` or end of
input (Ctrl-D).  The restored session skips the boot demo.  The file holds one
`SAVE:` line and is replaced atomically.  If `FILE` is missing, ByteOS starts
fresh.  If `FILE` is invalid, ByteOS prints an error and leaves `FILE`
unchanged.  Ctrl-C does not save state.

`save` and `load <state>` still work inside the shell.  With `--state`, you do
not need to copy the `SAVE:` line.

## Shell

Commands are case-insensitive. Both Linux-style and Windows-style names work.
Type `help` for the full list.

| Area | Commands |
| --- | --- |
| Files | `ls`/`dir`, `cd`/`chdir`, `cat`/`type`, `cp`/`copy`, `mv`/`move`, `rm`/`del`/`erase`, `mkdir`/`md`, `touch`, `stat`, `grep`/`findstr` |
| Text | `echo <text>`, `echo <text> > <file>`, `echo <text> >> <file>` |
| System | `pwd`, `whoami`, `hostname`, `uname [-a]`, `env`, `date`, `ver`/`version`, `ps`/`tasklist`, `kill <pid>` |
| Session | `help`, `clear`/`cls`, `history`, `save`, `load <state>`, `exit` |

Paths accept `/` and `\`, repeated slashes, `.` and `..`. `copy` and `move`
accept a directory as the destination. `grep` searches one file or every file
under a directory.

`save` writes the complete session as one `SAVE:...` line. `load <state>`
restores it. A saved line piped on standard input also restores the session
before later commands run:

```sh
printf 'SAVE:...\ncat note.txt\nexit\n' | byteos
```

An empty line keeps the shell running. End of input (Ctrl-D) exits the shell.

## Files

- `fusion/examples/byteos.fusion` — the single ByteOS source image.
- `fusion/byteos.py` — host runner and `byteos` console entry point.
- `os/byteos.py` — repository wrapper for `fusion/byteos.py`.
- `os/install.py` — cross-platform installer, shared by all three wrappers.
- `os/install.sh` — installer for Linux, macOS and Git Bash.
- `os/install.ps1` — installer for Windows PowerShell 5.1 and PowerShell 7.
- `os/install.cmd` — installer for Windows Command Prompt.
- `os/run.sh` — run the source image from a repository checkout.
- `os/README.md` — this file.

## Limits

- ByteOS is a simulation. Its filesystem, processes and clock live in memory;
  only `save`, `load` and `--state FILE` persist state.
- ByteOS does not access the host filesystem, network or real processes.  The
  host runner owns the `--state FILE` file.
- Paths use one virtual root. There are no drive letters or user accounts.
- Directories are removed recursively by `rm`; `mv`/`move` works on files only.
