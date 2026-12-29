; UTF-8 with BOM required for Unicode NSIS string literals.
; Custom install and uninstall hooks to localize Desktop and Start Menu shortcuts
; for Chinese locales ("IM.codes 爱码") while keeping "IM.codes" for non-Chinese locales.

!macro _pcAppDefReadShortcutTarget UN_PREFIX
Function ${UN_PREFIX}pcAppReadShortcutTarget
  Exch $0 ; input: LNK_PATH
  Push $1 ; IShellLinkW*
  Push $2 ; IPersistFile*
  Push $3 ; HRESULT
  Push $4 ; resolved target path
  StrCpy $4 ""
  ${If} ${FileExists} "$0"
    StrCpy $1 0
    StrCpy $2 0
    System::Call 'ole32::CoCreateInstance(g "{00021401-0000-0000-C000-000000000046}", p 0, i 1, g "{000214F9-0000-0000-C000-000000000046}", *p .r1) i .r3'
    ${If} $3 == 0
    ${AndIf} $1 != 0
      System::Call '$1->0(g "{0000010B-0000-0000-C000-000000000046}", *p .r2) i .r3'
      ${If} $3 == 0
      ${AndIf} $2 != 0
        System::Call '$2->5(w "$0", i 0) i .r3'
        ${If} $3 == 0
          System::Call '$1->3(w .r4, i ${NSIS_MAX_STRLEN}, p 0, i 0) i .r3'
          ${If} $3 != 0
            StrCpy $4 ""
          ${EndIf}
        ${EndIf}
        System::Call '$2->2()'
      ${EndIf}
      System::Call '$1->2()'
    ${EndIf}
  ${EndIf}
  StrCpy $0 "$4"
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
!macroend

!macro pcAppCleanupOwnedShortcut CHECK_FN LINK_PATH
  Push "${LINK_PATH}"
  Call ${CHECK_FN}
  Pop $R9
  ${If} $R9 != ""
    WinShell::UninstShortcut "${LINK_PATH}"
    Delete "${LINK_PATH}"
  ${EndIf}
!macroend

!macro _pcAppDefCheckOwnedShortcut UN_PREFIX
Function ${UN_PREFIX}pcAppCheckOwnedShortcut
  Exch $0
  Push $1
  ${If} ${FileExists} "$0"
    Push "$0"
    Call ${UN_PREFIX}pcAppReadShortcutTarget
    Pop $1
    ${If} $1 != "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      StrCpy $0 ""
    ${EndIf}
  ${Else}
    StrCpy $0 ""
  ${EndIf}
  Pop $1
  Exch $0
FunctionEnd
!macroend

!macro _pcAppDefTryMigrateShortcut
Function pcAppTryMigrateShortcut
  Exch $1 ; DST_PATH
  Exch
  Exch $0 ; SRC_PATH
  Push $2
  Push $3
  Push $4
  StrCpy $4 "absent"

  ${If} $0 == $1
    Push "$1"
    Call pcAppCheckOwnedShortcut
    Pop $2
    ${If} $2 != ""
      StrCpy $4 "existing"
    ${EndIf}
    Goto _pcAppMigrateDone
  ${EndIf}

  Push "$0"
  Call pcAppCheckOwnedShortcut
  Pop $3
  ${If} $3 != ""
    ${If} ${FileExists} "$1"
      Push "$1"
      Call pcAppReadShortcutTarget
      Pop $2
      ${If} $2 != "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ; Do not clobber an unrelated shortcut at DST_PATH.
        StrCpy $4 "failed"
        Goto _pcAppMigrateDone
      ${EndIf}
      ClearErrors
      Delete "$1"
    ${EndIf}

    ${If} ${FileExists} "$1"
      ; Destination still exists (Delete failed); reuse only because target is already verified.
      WinShell::SetLnkAUMI "$1" "${APP_ID}"
      WinShell::UninstShortcut "$0"
      Delete "$0"
      StrCpy $4 "reused"
    ${Else}
      ClearErrors
      Rename "$0" "$1"
      ${IfNot} ${Errors}
      ${AndIf} ${FileExists} "$1"
        WinShell::UninstShortcut "$0"
        WinShell::SetLnkAUMI "$1" "${APP_ID}"
        StrCpy $4 "migrated"
      ${Else}
        ClearErrors
        CreateShortCut "$1" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
        ${IfNot} ${Errors}
        ${AndIf} ${FileExists} "$1"
          WinShell::UninstShortcut "$0"
          Delete "$0"
          WinShell::SetLnkAUMI "$1" "${APP_ID}"
          StrCpy $4 "migrated"
        ${Else}
          ; Both Rename and CreateShortCut failed: keep original SRC_PATH intact.
          StrCpy $4 "failed"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${ElseIf} ${FileExists} "$1"
    Push "$1"
    Call pcAppCheckOwnedShortcut
    Pop $2
    ${If} $2 != ""
      StrCpy $4 "existing"
    ${EndIf}
  ${EndIf}

_pcAppMigrateDone:
  StrCpy $0 "$4"
  Pop $4
  Pop $3
  Pop $2
  Exch $0
  Exch
  Pop $1
FunctionEnd
!macroend

; Declare helper functions inside customHeader, after electron-builder loads LogicLib.nsh
; and declares $appExe, $launchLink, $oldDesktopLink, $oldStartMenuLink, and link vars.
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Var /GLOBAL pcAppBundledDaemonLockToken
    Var /GLOBAL pcAppBundledDaemonRestartEligible
    Var /GLOBAL pcAppBundledDaemonStopped
    ; Override electron-builder common.nsh (`ShowInstDetails nevershow`) so users
    ; keep the clean progress view by default while gaining the expandable Details button.
    ShowInstDetails hide
    !insertmacro _pcAppDefReadShortcutTarget ""
    !insertmacro _pcAppDefCheckOwnedShortcut ""
    !insertmacro _pcAppDefTryMigrateShortcut
    !insertmacro _pcAppDefReleaseOwnedUpgradeLock
  !else
    !insertmacro _pcAppDefReadShortcutTarget "un."
    !insertmacro _pcAppDefCheckOwnedShortcut "un."
  !endif
!macroend

!macro _pcAppDefReleaseOwnedUpgradeLock
Function pcAppReleaseOwnedUpgradeLock
  Push $0
  Push $1
  ${If} $pcAppBundledDaemonLockToken != ""
    ${If} ${FileExists} "$PROFILE\.imcodes\upgrade.lock"
      ClearErrors
      FileOpen $0 "$PROFILE\.imcodes\upgrade.lock" r
      ${IfNot} ${Errors}
        FileRead $0 $1
        FileClose $0
        ${If} $1 == $pcAppBundledDaemonLockToken
          Delete "$PROFILE\.imcodes\upgrade.lock"
        ${EndIf}
      ${EndIf}
    ${EndIf}
    StrCpy $pcAppBundledDaemonLockToken ""
  ${EndIf}

  ${If} $pcAppBundledDaemonRestartEligible == "1"
  ${AndIf} $pcAppBundledDaemonStopped == "1"
    nsExec::ExecToLog /TIMEOUT=5000 '"$SYSDIR\schtasks.exe" /Run /TN imcodes-daemon'
    Pop $0
  ${EndIf}
  StrCpy $pcAppBundledDaemonRestartEligible "0"
  StrCpy $pcAppBundledDaemonStopped "0"
  Pop $1
  Pop $0
FunctionEnd

Function .onInstFailed
  Call pcAppReleaseOwnedUpgradeLock
FunctionEnd

Function .onGUIEnd
  Call pcAppReleaseOwnedUpgradeLock
FunctionEnd
!macroend

!ifndef BUILD_UNINSTALLER

; Replace electron-builder's broad unbounded $INSTDIR prefix process killer with:
; 1. Exact-path shutdown of ONLY `$INSTDIR\${APP_EXECUTABLE_FILENAME}`.
; 2. Checking BOTH `daemon-runtime-upgrade.lock.d` and `upgrade.lock` first, then
;    atomically creating `upgrade.lock` via FileMode::CreateNew with a unique token
;    (never overwriting or racing another upgrade).
; 3. Stopping ONLY bundled daemon executables under `$INSTDIR\resources\daemon-runtime\`
;    (with trailing separator) or exact `$INSTDIR\resources\imcodes.exe`, and marking
;    restart-eligible ONLY when watchdog + scheduled task ownership is verified.
!macro customCheckAppRunning
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $R9

  StrCpy $pcAppBundledDaemonLockToken ""
  StrCpy $pcAppBundledDaemonRestartEligible "0"
  StrCpy $pcAppBundledDaemonStopped "0"

  InitPluginsDir
  StrCpy $R9 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$R9"
    StrCpy $R9 "powershell.exe"
  ${EndIf}

  ; Step 1: Close ONLY exact `$INSTDIR\${APP_EXECUTABLE_FILENAME}` (never sibling prefixes like IM.codes-dev).
  ${If} ${isUpdated}
    Sleep 1000
  ${EndIf}
  StrCpy $0 "$PLUGINSDIR\pc-app-close-main-exe.ps1"
  ClearErrors
  FileOpen $1 "$0" w
  ${IfNot} ${Errors}
    FileWrite $1 '$$ErrorActionPreference = "SilentlyContinue"$\r$\n'
    FileWrite $1 '$$appExe = [IO.Path]::GetFullPath($$env:IMCODES_NSIS_APP_EXE)$\r$\n'
    FileWrite $1 '$$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.Equals($$appExe, [StringComparison]::OrdinalIgnoreCase) })$\r$\n'
    FileWrite $1 'if ($$procs.Count -eq 0) { exit 0 }$\r$\n'
    FileWrite $1 'foreach ($$p in $$procs) { Stop-Process -Id $$p.ProcessId -ErrorAction SilentlyContinue }$\r$\n'
    FileWrite $1 'Start-Sleep -Milliseconds 500$\r$\n'
    FileWrite $1 '$$left = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.Equals($$appExe, [StringComparison]::OrdinalIgnoreCase) })$\r$\n'
    FileWrite $1 'foreach ($$p in $$left) { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue }$\r$\n'
    FileWrite $1 'for ($$i = 0; $$i -lt 10; $$i++) {$\r$\n'
    FileWrite $1 '  Start-Sleep -Milliseconds 200$\r$\n'
    FileWrite $1 '  $$still = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.Equals($$appExe, [StringComparison]::OrdinalIgnoreCase) })$\r$\n'
    FileWrite $1 '  if ($$still.Count -eq 0) { exit 0 }$\r$\n'
    FileWrite $1 '}$\r$\n'
    FileWrite $1 'exit 0$\r$\n'
    FileClose $1

    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_APP_EXE", t "$INSTDIR\${APP_EXECUTABLE_FILENAME}")'
    nsExec::ExecToLog /TIMEOUT=10000 '"$R9" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$0"'
    Pop $2
    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_APP_EXE", i 0)'
    Delete "$0"
  ${EndIf}

  ; Step 2 & 3: Respect active upgrades, acquire exclusive lock token BEFORE stopping daemon,
  ; and stop ONLY verified bundled daemon paths under `$INSTDIR\resources\daemon-runtime\` / `$INSTDIR\resources\imcodes.exe`.
  ${If} ${FileExists} "$INSTDIR\resources\daemon-runtime\*.*"
  ${OrIf} ${FileExists} "$INSTDIR\resources\imcodes.exe"
    ; Generate per-install unique token in NSIS so even a script timeout can safely clean up its own lock.
    StrCpy $4 ""
    System::Call 'ole32::CoCreateGuid(g .r4)'
    ${If} $4 == ""
      System::Call 'kernel32::GetTickCount() i .r2'
      StrCpy $4 "$2"
    ${EndIf}
    StrCpy $pcAppBundledDaemonLockToken "nsis-pc-app-upgrade:$4"

    StrCpy $0 "$PLUGINSDIR\pc-app-stop-bundled-daemon.ps1"
    ClearErrors
    FileOpen $1 "$0" w
    ${IfNot} ${Errors}
      FileWrite $1 '$$ErrorActionPreference = "SilentlyContinue"$\r$\n'
      FileWrite $1 '$$inst = [IO.Path]::GetFullPath($$env:IMCODES_NSIS_INSTDIR).TrimEnd("\")$\r$\n'
      FileWrite $1 '$$rtPrefix = "$$inst\resources\daemon-runtime\"$\r$\n'
      FileWrite $1 '$$seaExe = "$$inst\resources\imcodes.exe"$\r$\n'
      FileWrite $1 '$$profileDir = $$env:IMCODES_NSIS_PROFILE$\r$\n'
      FileWrite $1 '$$token = $$env:IMCODES_NSIS_LOCK_TOKEN$\r$\n'
      FileWrite $1 '$$restartEligible = $$false$\r$\n'
      FileWrite $1 'if ($$profileDir) {$\r$\n'
      FileWrite $1 '  $$stateDir = Join-Path $$profileDir ".imcodes"$\r$\n'
      FileWrite $1 '  $$dirLock = Join-Path $$stateDir "daemon-runtime-upgrade.lock.d"$\r$\n'
      FileWrite $1 '  $$fileLock = Join-Path $$stateDir "upgrade.lock"$\r$\n'
      FileWrite $1 '  if ((Test-Path -LiteralPath $$dirLock) -or (Test-Path -LiteralPath $$fileLock)) {$\r$\n'
      FileWrite $1 '    Write-Output "LOCK_BUSY=1"$\r$\n'
      FileWrite $1 '    exit 0$\r$\n'
      FileWrite $1 '  }$\r$\n'
      FileWrite $1 '  $$wd = Join-Path $$stateDir "daemon-watchdog.cmd"$\r$\n'
      FileWrite $1 '  $$vbs = Join-Path $$stateDir "daemon-launcher.vbs"$\r$\n'
      FileWrite $1 '  if (Test-Path -LiteralPath $$wd) {$\r$\n'
      FileWrite $1 '    $$wdText = Get-Content -LiteralPath $$wd -Raw -ErrorAction SilentlyContinue$\r$\n'
      FileWrite $1 '    if ($$wdText -and ($$wdText.IndexOf($$rtPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $$wdText.IndexOf($$seaExe, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {$\r$\n'
      FileWrite $1 '      try {$\r$\n'
      FileWrite $1 '        $$fs = [IO.File]::Open($$fileLock, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)$\r$\n'
      FileWrite $1 '        $$bytes = [Text.Encoding]::ASCII.GetBytes($$token)$\r$\n'
      FileWrite $1 '        $$fs.Write($$bytes, 0, $$bytes.Length)$\r$\n'
      FileWrite $1 '        $$fs.Close()$\r$\n'
      FileWrite $1 '        Write-Output "LOCK_CREATED=1"$\r$\n'
      FileWrite $1 '      } catch [IO.IOException] {$\r$\n'
      FileWrite $1 '        Write-Output "LOCK_BUSY=1"$\r$\n'
      FileWrite $1 '        exit 0$\r$\n'
      FileWrite $1 '      }$\r$\n'
      FileWrite $1 '      try {$\r$\n'
      FileWrite $1 '        $$svc = New-Object -ComObject "Schedule.Service"$\r$\n'
      FileWrite $1 '        $$svc.Connect()$\r$\n'
      FileWrite $1 '        $$task = $$svc.GetFolder("\").GetTask("imcodes-daemon")$\r$\n'
      FileWrite $1 '        $$acts = @($$task.Definition.Actions)$\r$\n'
      FileWrite $1 '        if ($$acts.Count -eq 1 -and $$task.Definition.Settings.Enabled) {$\r$\n'
      FileWrite $1 '          $$tp = if ($$acts[0].Path) { $$acts[0].Path.Trim().Trim([char]34) } else { "" }$\r$\n'
      FileWrite $1 '          $$ta = if ($$acts[0].Arguments) { $$acts[0].Arguments.Trim().Trim([char]34) } else { "" }$\r$\n'
      FileWrite $1 '          if (($$tp -match "(?i)wscript(\.exe)?$$") -and $$ta -and ([IO.Path]::GetFullPath($$ta).Equals([IO.Path]::GetFullPath($$vbs), [StringComparison]::OrdinalIgnoreCase))) {$\r$\n'
      FileWrite $1 '            $$restartEligible = $$true$\r$\n'
      FileWrite $1 '            Write-Output "RESTART_ELIGIBLE=1"$\r$\n'
      FileWrite $1 '          }$\r$\n'
      FileWrite $1 '        }$\r$\n'
      FileWrite $1 '      } catch { }$\r$\n'
      FileWrite $1 '    }$\r$\n'
      FileWrite $1 '  }$\r$\n'
      FileWrite $1 '}$\r$\n'
      FileWrite $1 '$$matched = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and ($$_.ExecutablePath.StartsWith($$rtPrefix, [StringComparison]::OrdinalIgnoreCase) -or $$_.ExecutablePath.Equals($$seaExe, [StringComparison]::OrdinalIgnoreCase)) })$\r$\n'
      FileWrite $1 'if ($$matched.Count -gt 0) {$\r$\n'
      FileWrite $1 '  foreach ($$proc in $$matched) { Stop-Process -Id $$proc.ProcessId -Force -ErrorAction SilentlyContinue }$\r$\n'
      FileWrite $1 '  if ($$restartEligible) { Write-Output "STOPPED=1" }$\r$\n'
      FileWrite $1 '  for ($$i = 0; $$i -lt 10; $$i++) {$\r$\n'
      FileWrite $1 '    Start-Sleep -Milliseconds 200$\r$\n'
      FileWrite $1 '    $$left = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and ($$_.ExecutablePath.StartsWith($$rtPrefix, [StringComparison]::OrdinalIgnoreCase) -or $$_.ExecutablePath.Equals($$seaExe, [StringComparison]::OrdinalIgnoreCase)) })$\r$\n'
      FileWrite $1 '    if ($$left.Count -eq 0) { break }$\r$\n'
      FileWrite $1 '  }$\r$\n'
      FileWrite $1 '}$\r$\n'
      FileClose $1

      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_INSTDIR", t "$INSTDIR")'
      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_PROFILE", t "$PROFILE")'
      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_LOCK_TOKEN", t "$pcAppBundledDaemonLockToken")'
      nsExec::ExecToStack /TIMEOUT=10000 '"$R9" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$0"'
      Pop $2 ; exit code (or "timeout")
      Pop $3 ; stdout
      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_INSTDIR", i 0)'
      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_PROFILE", i 0)'
      System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_LOCK_TOKEN", i 0)'
      Delete "$0"

      ${If} $2 == "0"
        DetailPrint "Bundled daemon pre-install check completed."
      ${ElseIf} $2 == "timeout"
        DetailPrint "Bundled daemon pre-install check timed out after 10s; continuing installation."
      ${Else}
        DetailPrint "Bundled daemon pre-install check skipped (exit=$2); continuing installation."
      ${EndIf}

      StrLen $1 "$3"
      ${If} $1 > 0
        StrCpy $2 0
        ${Do}
          StrCpy $1 $3 11 $2
          ${If} $1 == "LOCK_BUSY=1"
            StrCpy $pcAppBundledDaemonLockToken ""
            Pop $R9
            Pop $4
            Pop $3
            Pop $2
            Pop $1
            Pop $0
            DetailPrint "Another IM.codes daemon upgrade is in progress; deferring installation."
            SetErrorLevel 2
            Quit
          ${EndIf}
          ${If} $1 == ""
            ${Break}
          ${EndIf}
          IntOp $2 $2 + 1
        ${Loop}

        StrCpy $2 0
        ${Do}
          StrCpy $1 $3 18 $2
          ${If} $1 == "RESTART_ELIGIBLE=1"
            StrCpy $pcAppBundledDaemonRestartEligible "1"
            ${Break}
          ${EndIf}
          ${If} $1 == ""
            ${Break}
          ${EndIf}
          IntOp $2 $2 + 1
        ${Loop}

        StrCpy $2 0
        ${Do}
          StrCpy $1 $3 9 $2
          ${If} $1 == "STOPPED=1"
            StrCpy $pcAppBundledDaemonStopped "1"
            ${Break}
          ${EndIf}
          ${If} $1 == ""
            ${Break}
          ${EndIf}
          IntOp $2 $2 + 1
        ${Loop}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $R9
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro customInstall
  Push $0
  Push $1
  Push $2
  Push $3
  Push $R0
  Push $R1
  Push $R2
  Push $R4
  Push $R5
  Push $R9

  ; Re-enable Details list output (disabled by installSection.nsh `SetDetailsPrint none`)
  ; for interactive installs so users who expand Details see live milestones.
  ${IfNot} ${Silent}
    SetDetailsPrint listonly
    DetailPrint "Configuring Desktop and Start Menu shortcuts..."
  ${EndIf}

  ; Detect Chinese Windows UI language (primary language ID LANG_CHINESE = 0x04)
  ; or Chinese NSIS installer language ($LANGUAGE & 0x3FF == 4).
  StrCpy $0 "0"
  System::Call 'kernel32::GetUserDefaultUILanguage() i .r1'
  IntOp $2 $1 & 0x3FF
  ${If} $2 == 4
    StrCpy $0 "1"
  ${Else}
    IntOp $2 $LANGUAGE & 0x3FF
    ${If} $2 == 4
      StrCpy $0 "1"
    ${EndIf}
  ${EndIf}

  ${If} $0 == "1"
    StrCpy $R0 "IM.codes 爱码"
  ${Else}
    StrCpy $R0 "${SHORTCUT_NAME}"
  ${EndIf}

  !ifdef MENU_FILENAME
    StrCpy $R1 "$SMPROGRAMS\${MENU_FILENAME}\$R0.lnk"
  !else
    StrCpy $R1 "$SMPROGRAMS\$R0.lnk"
  !endif
  StrCpy $R2 "$DESKTOP\$R0.lnk"

  StrCpy $R4 "absent"
  StrCpy $R5 "absent"

  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    Push "$newStartMenuLink"
    Push "$R1"
    Call pcAppTryMigrateShortcut
    Pop $R4

    ; Recover from ShortcutName / MenuDirectory divergence on updates (keepShortcuts=true):
    ; if neither $newStartMenuLink nor $R1 existed as owned links, check alternate owned links.
    ${If} $R4 == "absent"
      ${If} $0 == "0"
        !ifdef MENU_FILENAME
          StrCpy $3 "$SMPROGRAMS\${MENU_FILENAME}\IM.codes 爱码.lnk"
        !else
          StrCpy $3 "$SMPROGRAMS\IM.codes 爱码.lnk"
        !endif
        Push "$3"
        Call pcAppCheckOwnedShortcut
        Pop $3
        ${If} $3 != ""
          !ifdef MENU_FILENAME
            CreateDirectory "$SMPROGRAMS\${MENU_FILENAME}"
            ClearErrors
          !endif
          Push "$3"
          Push "$R1"
          Call pcAppTryMigrateShortcut
          Pop $R4
        ${EndIf}
      ${EndIf}

      ${If} $R4 == "absent"
      ${AndIf} $oldMenuDirectory != ""
        Push "$SMPROGRAMS\$oldMenuDirectory\IM.codes 爱码.lnk"
        Call pcAppCheckOwnedShortcut
        Pop $3
        ${If} $3 == ""
          Push "$SMPROGRAMS\$oldMenuDirectory\${SHORTCUT_NAME}.lnk"
          Call pcAppCheckOwnedShortcut
          Pop $3
        ${EndIf}
        ${If} $3 != ""
          !ifdef MENU_FILENAME
            CreateDirectory "$SMPROGRAMS\${MENU_FILENAME}"
            ClearErrors
          !endif
          Push "$3"
          Push "$R1"
          Call pcAppTryMigrateShortcut
          Pop $R4
          !ifdef MENU_FILENAME
            ${If} $oldMenuDirectory != "${MENU_FILENAME}"
              RMDir "$SMPROGRAMS\$oldMenuDirectory"
            ${EndIf}
          !else
            RMDir "$SMPROGRAMS\$oldMenuDirectory"
          !endif
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ${If} $R4 == "migrated"
    ${OrIf} $R4 == "reused"
    ${OrIf} $R4 == "existing"
      ${If} $launchLink == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} $launchLink == $newStartMenuLink
        StrCpy $launchLink "$R1"
      ${EndIf}

      ${If} $0 == "0"
        !ifdef MENU_FILENAME
          StrCpy $3 "$SMPROGRAMS\${MENU_FILENAME}\IM.codes 爱码.lnk"
        !else
          StrCpy $3 "$SMPROGRAMS\IM.codes 爱码.lnk"
        !endif
        ${If} $3 != $R1
          !insertmacro pcAppCleanupOwnedShortcut "pcAppCheckOwnedShortcut" "$3"
        ${EndIf}
      ${EndIf}

      ${If} $oldMenuDirectory != ""
        StrCpy $3 "$SMPROGRAMS\$oldMenuDirectory\IM.codes 爱码.lnk"
        ${If} $3 != $R1
          !insertmacro pcAppCleanupOwnedShortcut "pcAppCheckOwnedShortcut" "$3"
        ${EndIf}
        StrCpy $3 "$SMPROGRAMS\$oldMenuDirectory\${SHORTCUT_NAME}.lnk"
        ${If} $3 != $R1
          !insertmacro pcAppCleanupOwnedShortcut "pcAppCheckOwnedShortcut" "$3"
        ${EndIf}
        !ifdef MENU_FILENAME
          ${If} $oldMenuDirectory != "${MENU_FILENAME}"
            RMDir "$SMPROGRAMS\$oldMenuDirectory"
          ${EndIf}
        !else
          RMDir "$SMPROGRAMS\$oldMenuDirectory"
        !endif
      ${EndIf}
    ${EndIf}
  !endif

  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    ${IfNot} ${isNoDesktopShortcut}
      Push "$newDesktopLink"
      Push "$R2"
      Call pcAppTryMigrateShortcut
      Pop $R5

      ; Recover from prior --no-desktop-shortcut / ShortcutName divergence in non-Chinese mode:
      ; if Desktop target IM.codes.lnk is absent, migrate existing owned IM.codes 爱码.lnk -> IM.codes.lnk.
      ${If} $R5 == "absent"
      ${AndIf} $0 == "0"
        Push "$DESKTOP\IM.codes 爱码.lnk"
        Call pcAppCheckOwnedShortcut
        Pop $3
        ${If} $3 != ""
          Push "$3"
          Push "$R2"
          Call pcAppTryMigrateShortcut
          Pop $R5
        ${EndIf}
      ${EndIf}

      ${If} $0 == "0"
      ${AndIf} $R5 != "failed"
      ${AndIf} $R5 != "absent"
        StrCpy $3 "$DESKTOP\IM.codes 爱码.lnk"
        ${If} $3 != $R2
          !insertmacro pcAppCleanupOwnedShortcut "pcAppCheckOwnedShortcut" "$3"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !endif

  ${If} $0 == "1"
    ${If} $R4 == "migrated"
    ${OrIf} $R4 == "reused"
    ${OrIf} $R4 == "existing"
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "$R0"
    ${ElseIf} $R4 == "absent"
      ${If} $R5 == "migrated"
      ${OrIf} $R5 == "reused"
      ${OrIf} $R5 == "existing"
        WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "$R0"
      ${Else}
        WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "${SHORTCUT_NAME}"
      ${EndIf}
    ${Else}
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "${SHORTCUT_NAME}"
    ${EndIf}
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName "IM.codes 爱码 ${VERSION}"
  ${Else}
    ${If} $R4 == "migrated"
    ${OrIf} $R4 == "reused"
    ${OrIf} $R4 == "existing"
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "${SHORTCUT_NAME}"
    ${ElseIf} $R4 == "failed"
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "IM.codes 爱码"
    ${ElseIf} $R5 == "failed"
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "IM.codes 爱码"
    ${Else}
      WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "${SHORTCUT_NAME}"
    ${EndIf}
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName "${UNINSTALL_DISPLAY_NAME}"
  ${EndIf}

  ; Ensure upstream launch step never executes a non-owned shortcut on failed migration or fallback.
  ${If} $launchLink != "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Push "$launchLink"
    Call pcAppCheckOwnedShortcut
    Pop $3
    ${If} $3 == ""
      StrCpy $launchLink "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${EndIf}
  ${EndIf}

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${IfNot} ${Silent}
    DetailPrint "Shortcuts configured (Start Menu=$R4, Desktop=$R5)."
  ${EndIf}

  ; Auto-deploy bundled controlled node anonymously & non-interactively with a bounded timeout,
  ; skipping completely when any pre-existing system/legacy credential.json is found without a
  ; protected HKLM pending marker so bound controlled nodes are never modified.
  ; Only the HKLM registry marker (unified 64-bit view) proves an unfinished deployment started by
  ; this installer; if persisting the marker fails, edge setup is skipped fail-closed. Failures and
  ; timeouts are logged and ignored so PC App installation never fails or rolls back.
  ${If} ${FileExists} "$INSTDIR\resources\controlled-node\imcodes-edge.exe"
    ${IfNot} ${Silent}
      DetailPrint "Checking controlled-node installation..."
    ${EndIf}
    Push $4
    SetRegView 64
    ReadEnvStr $2 "ProgramData"
    ${If} $2 == ""
      StrCpy $2 "C:\ProgramData"
    ${EndIf}
    ClearErrors
    ReadRegStr $4 HKLM "Software\IM.codes\ControlledNode" "EdgeInstallPending"
    ${If} ${Errors}
      StrCpy $4 ""
    ${EndIf}
    ${If} $4 != "1"
    ${AndIf} ${FileExists} "$2\IM.codes\node\credential.json"
      DetailPrint "Existing controlled-node credential detected; skipping controlled-node installation."
    ${ElseIf} $4 != "1"
    ${AndIf} ${FileExists} "$2\imcodes-node\credential.json"
      DetailPrint "Existing controlled-node credential detected; skipping controlled-node installation."
    ${Else}
      ClearErrors
      WriteRegStr HKLM "Software\IM.codes\ControlledNode" "EdgeInstallPending" "1"
      ${If} ${Errors}
        StrCpy $4 ""
      ${Else}
        ClearErrors
        ReadRegStr $4 HKLM "Software\IM.codes\ControlledNode" "EdgeInstallPending"
        ${If} ${Errors}
          StrCpy $4 ""
        ${EndIf}
      ${EndIf}
      ${If} $4 != "1"
        DetailPrint "Failed to persist controlled-node pending marker in HKLM; skipping controlled-node installation."
      ${Else}
        StrCpy $1 "https://app.im.codes"
        ${If} ${FileExists} "$INSTDIR\resources\controlled-node\locale-servers.ini"
          ClearErrors
          ReadINIStr $2 "$INSTDIR\resources\controlled-node\locale-servers.ini" "servers" "default"
          ${IfNot} ${Errors}
          ${AndIf} $2 != ""
            StrCpy $1 "$2"
          ${EndIf}

          StrCpy $2 ""
          System::Call 'kernel32::GetUserDefaultLocaleName(w .r2, i 85) i .r3'
          StrCpy $4 ""
          ${If} $3 > 0
          ${AndIf} $2 != ""
            ClearErrors
            ReadINIStr $4 "$INSTDIR\resources\controlled-node\locale-servers.ini" "servers" "$2"
            ${If} ${Errors}
              StrCpy $4 ""
            ${EndIf}
            ${If} $4 == ""
              StrCpy $3 0
              ${Do}
                StrCpy $R9 $2 1 $3
                ${If} $R9 == ""
                ${OrIf} $R9 == "-"
                ${OrIf} $R9 == "_"
                  ${Break}
                ${EndIf}
                IntOp $3 $3 + 1
              ${Loop}
              ${If} $3 > 0
                StrCpy $R9 $2 $3
                ClearErrors
                ReadINIStr $4 "$INSTDIR\resources\controlled-node\locale-servers.ini" "servers" "$R9"
                ${If} ${Errors}
                  StrCpy $4 ""
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${EndIf}
          ${If} $4 == ""
          ${AndIf} $0 == "1"
            ClearErrors
            ReadINIStr $4 "$INSTDIR\resources\controlled-node\locale-servers.ini" "servers" "zh"
            ${If} ${Errors}
              StrCpy $4 ""
            ${EndIf}
          ${EndIf}
          ${If} $4 != ""
            StrCpy $1 "$4"
          ${EndIf}
        ${EndIf}

        StrCpy $R9 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
        ${IfNot} ${FileExists} "$R9"
          StrCpy $R9 "powershell.exe"
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\resources\controlled-node\install-edge.ps1"
          ${IfNot} ${Silent}
            DetailPrint "Installing or verifying controlled-node service..."
          ${EndIf}
          nsExec::ExecToLog /TIMEOUT=45000 '"$R9" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\controlled-node\install-edge.ps1" -EdgeExe "$INSTDIR\resources\controlled-node\imcodes-edge.exe" -ServerUrl "$1" -TimeoutMs 30000'
          Pop $2
          ${If} $2 == "0"
            DeleteRegValue HKLM "Software\IM.codes\ControlledNode" "EdgeInstallPending"
            DeleteRegKey /ifempty HKLM "Software\IM.codes\ControlledNode"
            DeleteRegKey /ifempty HKLM "Software\IM.codes"
          ${ElseIf} $2 == "124"
          ${OrIf} $2 == "timeout"
            DetailPrint "Controlled node setup timed out after 30s; continuing PC App installation."
          ${Else}
            DetailPrint "Controlled node setup skipped or deferred (exit=$2); continuing PC App installation."
          ${EndIf}
        ${Else}
          DetailPrint "Controlled node runner script missing; skipping controlled-node installation."
        ${EndIf}
      ${EndIf}
    ${EndIf}
    SetRegView lastused
    ClearErrors
    Pop $4
  ${EndIf}

  ; Release our uniquely-tokenized upgrade.lock and restart only if verified watchdog+task owned the stopped daemon.
  Call pcAppReleaseOwnedUpgradeLock

  ${IfNot} ${Silent}
    DetailPrint "Installation steps completed."
  ${EndIf}

  Pop $R9
  Pop $R5
  Pop $R4
  Pop $R2
  Pop $R1
  Pop $R0
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
!endif

!ifdef BUILD_UNINSTALLER
; Also replace the uninstaller's broad unbounded $INSTDIR prefix killer with exact-path matching.
!macro customCheckAppRunning
  Push $0
  Push $1
  Push $2
  Push $R9

  InitPluginsDir
  StrCpy $R9 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$R9"
    StrCpy $R9 "powershell.exe"
  ${EndIf}

  StrCpy $0 "$PLUGINSDIR\pc-app-uninst-close-exact.ps1"
  ClearErrors
  FileOpen $1 "$0" w
  ${IfNot} ${Errors}
    FileWrite $1 '$$ErrorActionPreference = "SilentlyContinue"$\r$\n'
    FileWrite $1 '$$appExe = [IO.Path]::GetFullPath($$env:IMCODES_NSIS_APP_EXE)$\r$\n'
    FileWrite $1 '$$inst = [IO.Path]::GetFullPath($$env:IMCODES_NSIS_INSTDIR).TrimEnd("\")$\r$\n'
    FileWrite $1 '$$rtPrefix = "$$inst\resources\daemon-runtime\"$\r$\n'
    FileWrite $1 '$$seaExe = "$$inst\resources\imcodes.exe"$\r$\n'
    FileWrite $1 '$$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and ($$_.ExecutablePath.Equals($$appExe, [StringComparison]::OrdinalIgnoreCase) -or $$_.ExecutablePath.StartsWith($$rtPrefix, [StringComparison]::OrdinalIgnoreCase) -or $$_.ExecutablePath.Equals($$seaExe, [StringComparison]::OrdinalIgnoreCase)) })$\r$\n'
    FileWrite $1 'foreach ($$p in $$procs) { Stop-Process -Id $$p.ProcessId -Force -ErrorAction SilentlyContinue }$\r$\n'
    FileClose $1

    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_APP_EXE", t "$INSTDIR\${APP_EXECUTABLE_FILENAME}")'
    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_INSTDIR", t "$INSTDIR")'
    nsExec::ExecToLog /TIMEOUT=10000 '"$R9" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$0"'
    Pop $2
    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_APP_EXE", i 0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "IMCODES_NSIS_INSTDIR", i 0)'
    Delete "$0"
  ${EndIf}

  Pop $R9
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro customUnInstall
  ${IfNot} ${isKeepShortcuts}
    Push $R9
    !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
      !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$DESKTOP\${SHORTCUT_NAME}.lnk"
      !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$DESKTOP\IM.codes 爱码.lnk"
      ${If} $oldDesktopLink != ""
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$oldDesktopLink"
        ; Prevent upstream uninstaller.nsh from deleting an unowned shortcut with a matching name.
        StrCpy $oldDesktopLink ""
      ${EndIf}
    !endif
    !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
      !ifdef MENU_FILENAME
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\${MENU_FILENAME}\IM.codes 爱码.lnk"
      !else
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\IM.codes 爱码.lnk"
      !endif
      ${If} $oldMenuDirectory != ""
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\$oldMenuDirectory\${SHORTCUT_NAME}.lnk"
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$SMPROGRAMS\$oldMenuDirectory\IM.codes 爱码.lnk"
      ${EndIf}
      ${If} $oldStartMenuLink != ""
        !insertmacro pcAppCleanupOwnedShortcut "un.pcAppCheckOwnedShortcut" "$oldStartMenuLink"
        ; Prevent upstream uninstaller.nsh from deleting an unowned shortcut with a matching name.
        StrCpy $oldStartMenuLink ""
      ${EndIf}
    !endif
    Pop $R9
  ${EndIf}
!macroend
!endif

!ifndef BUILD_UNINSTALLER
; Auto-relaunch after non-silent assisted-installer auto-updates (`quitAndInstall(false, true)`)
; so the user sees the NSIS MUI_PAGE_INSTFILES progress bar without pausing on MUI_PAGE_FINISH.
!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  Function pcAppFinishPagePre
    ${if} ${isUpdated}
    ${andIf} ${isForceRun}
    ${andIfNot} ${Silent}
      HideWindow
      StrCpy $1 "--updated"
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
      !insertmacro quitSuccess
    ${endif}
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE pcAppFinishPagePre
  !insertmacro MUI_PAGE_FINISH
!macroend
!endif
