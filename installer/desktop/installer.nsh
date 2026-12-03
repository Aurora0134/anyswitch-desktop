!macro AssertDesktopDirectory
  GetFullPathName $0 "$INSTDIR"
  ; GetFullPathName leaves the variable empty when the directory does not
  ; exist yet, which is the clean-first-install case: fall back to the raw
  ; install directory so the fixed location still passes before anything
  ; has created it.
  ${If} $0 == ""
    StrCpy $0 "$INSTDIR"
  ${EndIf}
  StrCmp $0 "$LOCALAPPDATA\Programs\${PRODUCT_NAME}" +3
    SetErrorLevel 21
    Quit
!macroend

!macro SelectDesktopPowerShell
  StrCpy $PowerShellPath "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
    StrCpy $PowerShellPath "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
!macroend

!macro customInit
  !insertmacro GetDParameter $R0
  ${If} $R0 == ""
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
  ${EndIf}
  !insertmacro AssertDesktopDirectory
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
  ${AndIf} $0 != "$INSTDIR"
    SetErrorLevel 21
    Quit
  ${EndIf}
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $0 != ""
  ${AndIf} $0 != '"$INSTDIR\${UNINSTALL_FILENAME}" /currentuser'
    SetErrorLevel 21
    Quit
  ${EndIf}
  ; Open the install ownership transaction before the builder writes any
  ; payload, so an interrupted extraction or setup replacement stays
  ; recognizable to every later install or uninstall entry point.
  ; Select the PowerShell host into a register here: the shared macro
  ; declares its variable later in the script than .onInit is compiled.
  StrCpy $R1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
    StrCpy $R1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  InitPluginsDir
  File /oname=$PLUGINSDIR\desktop-begin.ps1 "${PROJECT_DIR}\installer\desktop\restore.ps1"
  nsExec::Exec /TIMEOUT=30000 '"$R1" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\desktop-begin.ps1" -BeginInstall -InstallRoot "$INSTDIR" -SetupPath "$EXEPATH" -AppGuid "${APP_GUID}" -UninstallFileName "${UNINSTALL_FILENAME}"'
  Pop $0
  ${If} $0 != 0
    SetErrorLevel 22
    Quit
  ${EndIf}
!macroend

!macro customCheckAppRunning
  ; The default builder check can kill by name. This check is read-only.
  InitPluginsDir
  File /oname=$PLUGINSDIR\desktop-check.ps1 "${PROJECT_DIR}\installer\desktop\restore.ps1"
  !insertmacro SelectDesktopPowerShell
  retryDesktopCheck:
  nsExec::Exec /TIMEOUT=30000 '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\desktop-check.ps1" -CheckInstall -InstallRoot "$INSTDIR"'
  Pop $0
  ${If} $0 != 0
    IfSilent +2
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" IDRETRY retryDesktopCheck
    SetErrorLevel 22
    Quit
  ${EndIf}
!macroend

!macro customInstall
  ; Record the running setup bytes and its embedded build identity for rollback.
  InitPluginsDir
  File /oname=$PLUGINSDIR\setup-build.json "${PROJECT_DIR}\.stage-desktop\resources\desktop-build.json"
  !insertmacro SelectDesktopPowerShell
  nsExec::Exec '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer\restore.ps1" -SaveSetup -SetupPath "$EXEPATH" -SetupBuildPath "$PLUGINSDIR\setup-build.json" -InstallRoot "$INSTDIR"'
  Pop $0
  ${If} $0 != 0
    SetErrorLevel 23
    Quit
  ${EndIf}
  ${IfNot} ${Silent}
    nsExec::Exec '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer\restore.ps1" -InstallEntries -InstallRoot "$INSTDIR"'
    Pop $0
    ${If} $0 != 0
      SetErrorLevel 20
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  !insertmacro AssertDesktopDirectory
  ; Keep application data even when asked through the generic builder switch.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    SetErrorLevel 24
    Quit
  ${EndIf}
  ${IfNot} ${isUpdated}
    !insertmacro SelectDesktopPowerShell
    nsExec::Exec '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer\restore.ps1" -Uninstall -InstallRoot "$INSTDIR"'
    Pop $0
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
      Delete "$LOCALAPPDATA\Anyswitch Desktop\desktop-install\desktop-install-transaction.json"
      RMDir "$LOCALAPPDATA\Anyswitch Desktop\desktop-install"
    ${EndIf}
  ${EndIf}
!macroend
