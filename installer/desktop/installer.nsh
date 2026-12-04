!include nsDialogs.nsh

Var DesktopPowerShell
!ifndef BUILD_UNINSTALLER
  Var DesktopShortcutChoice
  Var StartMenuShortcutChoice
  Var DesktopShortcutCheck
  Var StartMenuShortcutCheck
!endif

!define MUI_FINISHPAGE_RUN_NOTCHECKED
; Page templates need these references before addLangs loads the languages.
!ifdef BUILD_UNINSTALLER
  !define MUI_UNTEXT_COMPONENTS_TITLE "$(DesktopUninstallOptionsTitle)"
  !define MUI_UNTEXT_COMPONENTS_SUBTITLE "$(DesktopUninstallOptionsSubtitle)"
!else
  !define MUI_FINISHPAGE_RUN_TEXT "$(DesktopFinishRun)"
  Var DesktopDirectoryShown
!endif

!macro DesktopEnglishFallback LANG NAME TEXT
  !ifdef LANG_${LANG}
    LangString ${NAME} ${LANG_${LANG}} "${TEXT}"
  !endif
!macroend

!macro DesktopLangString NAME EN ZH
  ; NSIS warns about missing translations, so give each non-zh_CN language
  ; in electron-builder's bundled set the original English text explicitly.
  !insertmacro DesktopEnglishFallback English ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback German ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback French ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback SpanishInternational ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback TradChinese ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Japanese ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Korean ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Italian ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Dutch ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Danish ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Swedish ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Norwegian ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Finnish ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Russian ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Portuguese ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback PortugueseBR ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Polish ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Ukrainian ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Czech ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Slovak ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Hungarian ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Arabic ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Turkish ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Thai ${NAME} "${EN}"
  !insertmacro DesktopEnglishFallback Vietnamese ${NAME} "${EN}"
  !ifdef LANG_SIMPCHINESE
    LangString ${NAME} ${LANG_SIMPCHINESE} "${ZH}"
  !endif
!macroend

!macro SelectDesktopPowerShell
  StrCpy $DesktopPowerShell "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
    StrCpy $DesktopPowerShell "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
!macroend

!macro SetDesktopDefaultDirectory
  ; Preserve the v1.0.0 default and explicitly supplied silent-update paths.
  !insertmacro GetDParameter $R0
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R0 == ""
  ${AndIf} $0 == ""
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
  ${EndIf}
!macroend

!macro customInit
  ${If} $installMode != "CurrentUser"
  ${OrIf} ${isForAllUsers}
    SetErrorLevel 21
    Quit
  ${EndIf}
  !insertmacro SetDesktopDefaultDirectory
  ClearErrors
  ReadRegDWORD $0 HKCU "${INSTALL_REGISTRY_KEY}" DesktopShortcutChoice
  ${If} ${Errors}
    ClearErrors
    StrCpy $0 1
  ${EndIf}
  StrCpy $DesktopShortcutChoice $0
  ClearErrors
  ReadRegDWORD $0 HKCU "${INSTALL_REGISTRY_KEY}" StartMenuShortcutChoice
  ${If} ${Errors}
    ClearErrors
    StrCpy $0 1
  ${EndIf}
  StrCpy $StartMenuShortcutChoice $0
  SetOutPath "$TEMP"
!macroend

!macro customInstallMode
  ; The current runtime is not isolated between Windows accounts.
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customPageAfterChangeDir
  Function DesktopDirectoryPre
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 != ""
      Abort
    ${EndIf}
    ${If} $DesktopDirectoryShown != "1"
      !insertmacro SetDesktopDefaultDirectory
      StrCpy $DesktopDirectoryShown "1"
    ${EndIf}
  FunctionEnd

  Function DesktopOptionsPageCreate
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "$(DesktopOptionsTitle)" "$(DesktopOptionsSubtitle)"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    ${NSD_CreateCheckbox} 0 0 100% 12u "$(DesktopCreateDesktopShortcut)"
    Pop $DesktopShortcutCheck
    SendMessage $DesktopShortcutCheck ${BM_SETCHECK} $DesktopShortcutChoice 0
    ${NSD_CreateCheckbox} 0 22u 100% 12u "$(DesktopCreateStartMenuShortcut)"
    Pop $StartMenuShortcutCheck
    SendMessage $StartMenuShortcutCheck ${BM_SETCHECK} $StartMenuShortcutChoice 0
    nsDialogs::Show
  FunctionEnd

  Function DesktopOptionsPageLeave
    ${NSD_GetState} $DesktopShortcutCheck $DesktopShortcutChoice
    ${NSD_GetState} $StartMenuShortcutCheck $StartMenuShortcutChoice
  FunctionEnd

  !define MUI_PAGE_CUSTOMFUNCTION_PRE DesktopDirectoryPre
  !insertmacro MUI_PAGE_DIRECTORY
  Page custom DesktopOptionsPageCreate DesktopOptionsPageLeave
!macroend

!macro DesktopRestoreScript
  !insertmacro SelectDesktopPowerShell
  InitPluginsDir
  File /oname=$PLUGINSDIR\desktop-restore.ps1 "${PROJECT_DIR}\installer\desktop\restore.ps1"
!macroend

!macro DesktopRestore ARGS
  ; Keep the editable directory out of the PowerShell command line.
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::SetEnvironmentVariableW(w "ANYSWITCH_DESKTOP_INSTALL_ROOT", w r0)i.r1'
  ${If} $1 == 0
    SetErrorLevel 21
    Quit
  ${EndIf}
  nsExec::Exec /TIMEOUT=120000 '"$DesktopPowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\desktop-restore.ps1" -ReadInstallerRoot -Scope currentuser -AppGuid "${APP_GUID}" -UninstallFileName "${UNINSTALL_FILENAME}" ${ARGS}'
  Pop $0
!macroend

!macro customHeader
  ; electron-builder expands this after addLangs in both compilation passes.
  !ifdef BUILD_UNINSTALLER
    !insertmacro DesktopLangString DesktopUninstallOptionsTitle "Uninstall options" "卸载选项"
    !insertmacro DesktopLangString DesktopUninstallOptionsSubtitle "Choose whether to remove this account's application data." "选择是否删除本账户的应用数据。"
    !insertmacro DesktopLangString DesktopUninstallRemoveData "Remove current user's Anyswitch Desktop data on uninstall" "卸载时删除当前用户的 Anyswitch Desktop 数据"
  !else
    !insertmacro DesktopLangString DesktopFinishRun "Run Anyswitch Desktop" "运行 Anyswitch Desktop"
    !insertmacro DesktopLangString DesktopOptionsTitle "Installation options" "安装选项"
    !insertmacro DesktopLangString DesktopOptionsSubtitle "Choose shortcuts for your Windows account." "选择要为当前 Windows 账户创建的快捷方式。"
    !insertmacro DesktopLangString DesktopCreateDesktopShortcut "Create a desktop shortcut" "创建桌面快捷方式"
    !insertmacro DesktopLangString DesktopCreateStartMenuShortcut "Create a Start Menu shortcut" "创建开始菜单快捷方式"

    ; Runs after the wizard (or .onInit for /S) and before the builder's
    ; uninstallOldVersion. Every entry point must pass this same gate.
    Section "-DesktopPreflight"
      ${If} $installMode != "CurrentUser"
        SetErrorLevel 21
        Quit
      ${EndIf}
      !insertmacro DesktopRestoreScript
      !insertmacro DesktopRestore '-BeginInstall -SetupPath "$EXEPATH"'
      ${If} $0 != 0
        SetErrorLevel 22
        Quit
      ${EndIf}
    SectionEnd
  !endif
!macroend

!macro customCheckAppRunning
  ; The preflight checks the setup target. For uninstall, wait until the
  ; builder has initialized its registration and shell context.
!macroend

!macro customInstall
  StrCpy $launchLink "$appExe"
  File /oname=$PLUGINSDIR\setup-build.json "${PROJECT_DIR}\.stage-desktop\resources\desktop-build.json"
  !insertmacro DesktopRestore '-SaveSetup -SetupPath "$EXEPATH" -SetupBuildPath "$PLUGINSDIR\setup-build.json"'
  ${If} $0 != 0
    SetErrorLevel 23
    Quit
  ${EndIf}
  WriteRegDWORD HKCU "${INSTALL_REGISTRY_KEY}" DesktopShortcutChoice $DesktopShortcutChoice
  WriteRegDWORD HKCU "${INSTALL_REGISTRY_KEY}" StartMenuShortcutChoice $StartMenuShortcutChoice
  ${IfNot} ${Silent}
    !insertmacro DesktopRestore '-InstallEntries -DesktopShortcut $DesktopShortcutChoice -StartMenuShortcut $StartMenuShortcutChoice'
    ${If} $0 != 0
      SetErrorLevel 20
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstallSection
  Section /o "un.$(DesktopUninstallRemoveData)"
    ${IfNot} ${Silent}
    ${AndIfNot} ${isUpdated}
      !insertmacro DesktopRestoreScript
      !insertmacro DesktopRestore '-RemoveUserData'
      ${If} $0 != 0
        SetErrorLevel 24
        Quit
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend

!macro customUnInstall
  ; Only the uninstall component may request data deletion.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    SetErrorLevel 24
    Quit
  ${EndIf}
  ClearErrors
  ${If} $installMode != "CurrentUser"
    SetErrorLevel 24
    Quit
  ${EndIf}
  !insertmacro DesktopRestoreScript
  !insertmacro DesktopRestore '-CheckInstall'
  ${If} $0 != 0
    SetErrorLevel 24
    Quit
  ${EndIf}
  ${IfNot} ${isUpdated}
    !insertmacro DesktopRestore '-Uninstall'
    ${If} $0 != 0
      SetErrorLevel 24
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro RetainRecoveryFile NAME
  ${If} ${FileExists} "$PLUGINSDIR\old-install\${NAME}"
    ClearErrors
    Rename "$PLUGINSDIR\old-install\${NAME}" "$INSTDIR\${NAME}"
    ${If} ${Errors}
      Push ""
      Call un.restoreFiles
      SetErrorLevel 24
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customRemoveFiles
  SetOutPath $TEMP
  ${If} ${isUpdated}
    ; The builder invokes the previous uninstaller before new files are present.
    ; Keep the previous recovery EXE in place until the new setup replaces it.
    InitPluginsDir
    CreateDirectory "$PLUGINSDIR\old-install"
    Push ""
    Call un.atomicRMDir
    Pop $R0
    ${If} $R0 != 0
      Push ""
      Call un.restoreFiles
      SetErrorLevel 24
      Quit
    ${EndIf}
    !insertmacro RetainRecoveryFile "desktop-installed-setup.exe"
    !insertmacro RetainRecoveryFile "desktop-installed-setup.json"
  ${Else}
    RMDir /r "$INSTDIR"
    ; Close the install transaction only after the root is really gone, and
    ; only on a full uninstall: an update's transaction must survive the old
    ; uninstaller's move. Between the removal and this close, the transaction
    ; still names a root that no longer exists, which the installer treats
    ; as recoverable instead of leaving a claim nothing backs.
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      !insertmacro DesktopRestore '-CloseInstall'
    ${EndIf}
  ${EndIf}
!macroend
