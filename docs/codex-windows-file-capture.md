# Capture Codex file edits on Windows

This optional Stop hook covers native file edits nested inside Codex Code Mode when Windows Codex Desktop does not deliver the corresponding PostToolUse event. It reads completed file changes for the current turn and records one observation per changed file in the configured Claude-Mem server. The observation can appear in the next session's startup context.

The hook requires Bun, the Claude-Mem 17.4.1 marketplace checkout, and an existing HTTPS server configuration. It uses Claude-Mem's project selection, exclusions, and redaction. Its inputs are successful structured additions and updates from Codex. Shell commands that only appear as command executions have no structured diff for this hook to capture.

## Install

From this checkout, copy the script to your Codex hook directory.

```powershell
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$hookDirectory = Join-Path $codexHome 'hooks'
New-Item -ItemType Directory -Force -Path $hookDirectory | Out-Null
Copy-Item -LiteralPath 'scripts/codex-windows-file-capture.mjs' -Destination $hookDirectory
```

In the existing `hooks.json` in your Codex home, append this group to the `hooks.Stop` array. Use the actual Bun executable path if Bun was installed outside the default location.

```json
{
  "hooks": [
    {
      "type": "command",
      "command": "bun --no-install run \"$HOME/.codex/hooks/codex-file-capture.mjs\"",
      "commandWindows": "& (Join-Path $env:USERPROFILE '.bun/bin/bun.exe') --no-install run (Join-Path $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }) 'hooks/codex-file-capture.mjs')",
      "statusMessage": "Saving Codex file changes to Claude Mem",
      "timeout": 30
    }
  ]
}
```

Review and trust the new hook in Codex. To verify it, update a disposable file using Codex Desktop's native edit tool with a unique, harmless value. After the turn completes, check the project's Claude-Mem observation for the file and value. Remove the disposable file, then start a new session in the same project and ask for the value using startup context alone.

To uninstall, remove this hook group and the copied script.
