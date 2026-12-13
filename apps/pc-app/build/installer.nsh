; UTF-8 with BOM required for Unicode NSIS string literals.
; Custom install hook to localize Desktop and Start Menu shortcuts for Chinese locales
; ("IM.codes 爱码") while keeping "IM.codes" for non-Chinese locales.
!ifndef BUILD_UNINSTALLER
!macro customInstall
  Push $0
  Push $1
  Push $2
  Push $3
  Push $R0
  Push $R1
  Push $R2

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

  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${If} $newStartMenuLink != $R1
      ${If} ${FileExists} "$newStartMenuLink"
        ${If} ${FileExists} "$R1"
          WinShell::UninstShortcut "$R1"
          Delete "$R1"
        ${EndIf}
        ClearErrors
        Rename "$newStartMenuLink" "$R1"
        ${If} ${Errors}
          ClearErrors
          CreateShortCut "$R1" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
          WinShell::UninstShortcut "$newStartMenuLink"
          Delete "$newStartMenuLink"
        ${Else}
          WinShell::UninstShortcut "$newStartMenuLink"
        ${EndIf}
        WinShell::SetLnkAUMI "$R1" "${APP_ID}"
        ${If} $launchLink == $newStartMenuLink
          StrCpy $launchLink "$R1"
        ${EndIf}
      ${EndIf}
    ${Else}
      !ifdef MENU_FILENAME
        StrCpy $3 "$SMPROGRAMS\${MENU_FILENAME}\IM.codes 爱码.lnk"
      !else
        StrCpy $3 "$SMPROGRAMS\IM.codes 爱码.lnk"
      !endif
      ${If} $3 != $R1
      ${AndIf} ${FileExists} "$3"
        WinShell::UninstShortcut "$3"
        Delete "$3"
      ${EndIf}
    ${EndIf}
  !endif

  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
    ${IfNot} ${isNoDesktopShortcut}
      ${If} $newDesktopLink != $R2
        ${If} ${FileExists} "$newDesktopLink"
          ${If} ${FileExists} "$R2"
            WinShell::UninstShortcut "$R2"
            Delete "$R2"
          ${EndIf}
          ClearErrors
          Rename "$newDesktopLink" "$R2"
          ${If} ${Errors}
            ClearErrors
            CreateShortCut "$R2" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
            WinShell::UninstShortcut "$newDesktopLink"
            Delete "$newDesktopLink"
          ${Else}
            WinShell::UninstShortcut "$newDesktopLink"
          ${EndIf}
          WinShell::SetLnkAUMI "$R2" "${APP_ID}"
        ${EndIf}
      ${Else}
        StrCpy $3 "$DESKTOP\IM.codes 爱码.lnk"
        ${If} $3 != $R2
        ${AndIf} ${FileExists} "$3"
          WinShell::UninstShortcut "$3"
          Delete "$3"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !endif

  ${If} $0 == "1"
    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "$R0"
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName "IM.codes 爱码 ${VERSION}"
  ${Else}
    WriteRegStr SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" ShortcutName "${SHORTCUT_NAME}"
    WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayName "${UNINSTALL_DISPLAY_NAME}"
  ${EndIf}

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'

  Pop $R2
  Pop $R1
  Pop $R0
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend
!endif
