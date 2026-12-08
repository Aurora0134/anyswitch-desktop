param(
  [Alias('Library')][switch]$RestoreLibrary,
  [Alias('Uninstall')][switch]$RestoreUninstall,
  [switch]$InstallEntries,
  [switch]$BeginInstall,
  [switch]$CheckInstall,
  [switch]$ValidateTarget,
  [switch]$ReadInstallerRoot,
  [switch]$SaveSetup,
  [switch]$CloseInstall,
  [switch]$RemoveUserData,
  [ValidateSet('currentuser')][string]$Scope = 'currentuser',
  [ValidateSet(-1,0,1)][int]$DesktopShortcut = -1,
  [ValidateSet(-1,0,1)][int]$StartMenuShortcut = -1,
  [string]$SetupPath,
  [string]$SetupBuildPath,
  [string]$AppGuid,
  [string]$UninstallFileName,
  [Alias('InstallRoot')][string]$RestoreInstallRoot
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function FullPath([string]$Path) {
  if ($Path -notmatch '^[A-Za-z]:[\\/]') { throw 'An absolute local path is required.' }
  return [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

$script:fileIdentityType = $null
function Get-DirectoryInstanceId([string]$Path) {
  # Keep the volume serial and full directory index returned by Windows.
  if (-not $script:fileIdentityType) {
    $script:fileIdentityType = Add-Type -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, System.IntPtr security, uint mode, uint flags, System.IntPtr template);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle hFile, byte[] info);
'@ -Name AnyswitchFileIdentity -Namespace Desktop -PassThru
  }
  $handle = $script:fileIdentityType::CreateFileW($Path, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
  if ($null -eq $handle -or $handle.IsInvalid) { return $null }
  try {
    $buffer = [byte[]]::new(52)
    if (-not $script:fileIdentityType::GetFileInformationByHandle($handle, $buffer)) { return $null }
    $volume = [BitConverter]::ToUInt32($buffer, 28)
    $fileId = ([uint64][BitConverter]::ToUInt32($buffer, 44) -shl 32) -bor [BitConverter]::ToUInt32($buffer, 48)
    return ('vol-' + $volume + '-file-' + $fileId)
  } finally { $handle.Dispose() }
}

function Assert-PlainPath([string]$Path) {
  for ($p = FullPath $Path; $p; $p = Split-Path -Parent $p) {
    if (Test-Path -LiteralPath $p) {
      if ((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'An installation path uses a reparse point.'
      }
    }
    if ($p -match '^[A-Za-z]:\\?$') { break }
  }
}

function Read-Json([string]$Path) {
  Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Record-Field($Record, [string]$Name) {
  if ($Record -is [Collections.IDictionary]) { return $Record[$Name] }
  $property = $Record.PSObject.Properties[$Name]
  if ($property) { return $property.Value }
}

function Write-Json([string]$Path, $Value) {
  $temp = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 14), [Text.UTF8Encoding]::new($false))
  try {
    if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temp, $Path, [NullString]::Value) }
    else { [IO.File]::Move($temp, $Path) }
  } finally { [IO.File]::Delete($temp) }
}

function Test-DesktopVersion($Value) {
  if ($Value -isnot [string] -or $Value.Length -gt 128) { return $false }
  $match = [regex]::Match($Value, '\A(0|[1-9][0-9]{0,14})\.(0|[1-9][0-9]{0,14})\.(0|[1-9][0-9]{0,14})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z')
  if (-not $match.Success) { return $false }
  foreach ($part in $match.Groups[4].Value.Split('.')) {
    if ($part -match '\A0[0-9]+\z') { return $false }
  }
  return $true
}

function Save-InstalledSetup([string]$Source, [string]$BuildPath) {
  $sourceFile = FullPath $Source
  $exe = Join-Path $script:root 'desktop-installed-setup.exe'
  $sidecar = Join-Path $script:root 'desktop-installed-setup.json'
  $installedBuild = Join-Path $script:root 'resources\desktop-build.json'
  foreach ($path in @($sourceFile,$BuildPath,$exe,$sidecar,$installedBuild)) { Assert-PlainPath $path }
  $build = Read-Json $BuildPath
  $installed = Read-Json $installedBuild
  if (-not (Test-DesktopVersion $build.version) -or $build.buildId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' -or
      $build.version -cne $installed.version -or $build.buildId -cne $installed.buildId) { throw 'Setup and installed build do not match.' }

  $stage = $exe + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  $previous = $stage + '.previous'
  try {
    # Read and hash the running installer while its bytes cannot change.
    $inputFile = [IO.File]::Open($sourceFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      $size = $inputFile.Length
      if ($size -le 0) { throw 'The running setup has no bytes.' }
      $dest = [IO.File]::Open($stage, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try { $inputFile.CopyTo($dest); $dest.Flush($true) }
      finally { $dest.Dispose() }
      $inputFile.Position = 0
      $hash = [Security.Cryptography.SHA512]::Create()
      try { $sha512 = [Convert]::ToBase64String($hash.ComputeHash($inputFile)) }
      finally { $hash.Dispose() }
    } finally { $inputFile.Dispose() }

    # Open the setup phase before the pair is touched: an interruption between
    # the EXE replacement and the receipt write must leave a transaction whose
    # recorded receipt still identifies the directory as ours.
    $oldIdentity = Read-SetupReceiptIdentity $sidecar
    $instance = Get-DirectoryInstanceId $script:root
    if (-not $instance) { throw 'The install directory identity is unavailable.' }
    Write-DesktopInstallTransaction @{ schema = 1; sid = $script:sid; installRoot = $script:root; instance = $instance; phase = 'setup'; old = $oldIdentity; new = [pscustomobject]@{ version = $build.version; buildId = $build.buildId; size = $size; sha512 = $sha512 } }

    if ([IO.File]::Exists($exe)) { [IO.File]::Replace($stage, $exe, $previous) }
    else { [IO.File]::Move($stage, $exe) }
    try {
      Write-Json $sidecar @{ schema = 1; version = $build.version; buildId = $build.buildId; size = $size; sha512 = $sha512 }
    } catch {
      if ([IO.File]::Exists($previous)) { [IO.File]::Replace($previous, $exe, [NullString]::Value) }
      else { [IO.File]::Delete($exe) }
      throw
    }
    [IO.File]::Delete($previous)
    # The pair is complete; the transaction closes. A record that survives a
    # failed delete stays inert: every entry point accepts a valid pair first.
    try { Close-DesktopInstallTransaction } catch { }
  } finally { [IO.File]::Delete($stage) }
}

function Test-PathWithin([string]$Path, [string]$Parent) {
  return $Path.Equals($Parent, [StringComparison]::OrdinalIgnoreCase) -or
    $Path.StartsWith($Parent + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Get-DesktopDataRoot {
  $local = FullPath ([Environment]::GetFolderPath('LocalApplicationData'))
  if ((FullPath $env:LOCALAPPDATA) -ne $local) { throw 'LOCALAPPDATA differs from the signed-in user folder.' }
  return Join-Path $local 'Anyswitch Desktop'
}

function Assert-DesktopPath([string]$Root, [string]$Data) {
  $canonical = FullPath $Root
  # Reject Win32 aliases that can bypass the path and ownership checks, and limit
  # the root length so that the bundled application can use ordinary Win32 paths.
  if ($canonical -ine $Root.TrimEnd('\') -or $canonical.Length -gt 160 -or
      $canonical -notmatch '^[A-Za-z]:\\.+' -or $canonical.Substring(2) -match '[\x00-\x1f<>:"/|?*]' -or
      @($canonical.Substring(3).Split('\') | Where-Object { $_ -match '[. ]$|~[0-9]+(?:\.|$)|\A(CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)' }).Count) {
    throw 'Unexpected Desktop installation path.'
  }
  if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($canonical)).DriveType -ne 'Fixed') {
    throw 'The Desktop installation requires a local fixed drive.'
  }
  foreach ($protected in @($Data, (Join-Path (Split-Path -Parent $Data) 'Anyswitch'), [Environment]::GetFolderPath('Windows'))) {
    if ((Test-PathWithin $canonical $protected) -or (Test-PathWithin $protected $canonical)) {
      throw 'The installation path overlaps a Windows or product data directory.'
    }
  }
  Assert-PlainPath $canonical
  foreach ($protected in @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86'), [Environment]::GetFolderPath('CommonApplicationData'))) {
    if ($protected -and ((Test-PathWithin $canonical $protected) -or (Test-PathWithin $protected $canonical))) {
      throw 'The current-user installation requires a private program folder.'
    }
  }
  return $canonical
}

function Initialize-Desktop([string]$Root) {
  if ($env:ANYSWITCH_DESKTOP_SANDBOX_ROOT -or $env:ANYSWITCH_DESKTOP_PANEL_PORT -or
      $env:ANYSWITCH_DESKTOP_RELAY_PORT -or $env:ANYSWITCH_DESKTOP_TERMINAL_PORT) {
    throw 'Desktop installer operations are unavailable in an isolated runtime environment.'
  }
  $script:data = Get-DesktopDataRoot
  $script:root = Assert-DesktopPath $Root $script:data
  $script:exe = Join-Path $script:root 'AnyswitchDesktop.exe'
  $script:sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $script:state = Join-Path $script:data 'desktop-install'
  $script:transaction = Join-Path $script:state 'desktop-install-transaction.json'
  $script:entryTask = 'Anyswitch Desktop Panel'
  $script:appGuid = $AppGuid.Trim('{}')
  $script:uninstallFileName = $UninstallFileName
  Assert-PlainPath $script:exe
  Assert-PlainPath $script:transaction
}


function Enter-DesktopInstall {
  $mutex = [Threading.Mutex]::new($false, ('Local\Anyswitch.Desktop.Install.' + $script:sid))
  try { $held = $mutex.WaitOne(0) }
  catch [Threading.AbandonedMutexException] { $held = $true }
  if (-not $held) { $mutex.Dispose(); throw 'A Desktop install operation is already in progress.' }
  return $mutex
}

function Get-Task([string]$Name) {
  $tasks = @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -eq '\' -and $_.TaskName -eq $Name })
  if ($tasks.Count -eq 1) { return $tasks[0] }
  if ($tasks.Count -gt 1) { throw 'More than one matching scheduled task.' }
}

function Is-CurrentUser([string]$User) {
  if ($User -eq $script:sid) { return $true }
  if (-not $User) { return $false }
  try { return [Security.Principal.NTAccount]::new($User).Translate([Security.Principal.SecurityIdentifier]).Value -eq $script:sid }
  catch [Security.Principal.IdentityNotMappedException] { return $false }
}

function Is-DesktopTask($Task) {
  if (-not $Task -or -not (Is-CurrentUser $Task.Principal.UserId)) { return $false }
  $actions = @($Task.Actions)
  return $actions.Count -eq 1 -and ([string]$actions[0].Execute).Trim('"') -eq $script:exe -and
    $actions[0].Arguments -eq '--tray' -and $actions[0].WorkingDirectory -eq $script:root
}

function Installed-TaskXml([string]$Text, [switch]$Pending) {
  $xml = [xml]$Text
  $root = $xml.DocumentElement
  $ns = [Xml.XmlNamespaceManager]::new($xml.NameTable)
  $ns.AddNamespace('t', $root.NamespaceURI)
  foreach ($node in $root.SelectNodes('t:Settings/t:Enabled', $ns)) { [void]$node.ParentNode.RemoveChild($node) }
  foreach ($group in @($root, $root.SelectSingleNode('t:Settings', $ns))) {
    if (-not $group) { continue }
    foreach ($child in @($group.ChildNodes | Sort-Object LocalName)) { [void]$group.AppendChild($child) }
  }
  if ($Pending) {
    $root.RemoveAttribute('version')
    $defaults = [ordered]@{
      't:RegistrationInfo/t:URI' = '\' + $script:entryTask
      't:RegistrationInfo/t:SecurityDescriptor' = ''
      't:Principals/t:Principal/t:RunLevel' = 'LeastPrivilege'
      't:Triggers/t:LogonTrigger/t:Enabled' = 'true'
      't:Settings/t:AllowHardTerminate' = 'true'
      't:Settings/t:StartWhenAvailable' = 'false'
      't:Settings/t:RunOnlyIfNetworkAvailable' = 'false'
      't:Settings/t:AllowStartOnDemand' = 'true'
      't:Settings/t:Hidden' = 'false'
      't:Settings/t:RunOnlyIfIdle' = 'false'
      't:Settings/t:DisallowStartOnRemoteAppSession' = 'false'
      't:Settings/t:WakeToRun' = 'false'
      't:Settings/t:Priority' = '7'
    }
    foreach ($path in $defaults.Keys) {
      foreach ($node in $root.SelectNodes($path, $ns)) {
        if ($node.InnerText -ceq $defaults[$path]) { [void]$node.ParentNode.RemoveChild($node) }
      }
    }
    $principals = $root.SelectNodes('t:Principals/t:Principal', $ns)
    $actions = $root.SelectSingleNode('t:Actions', $ns)
    if ($principals.Count -eq 1 -and $actions -and $principals[0].GetAttribute('id') -ceq 'Author' -and
        $actions.GetAttribute('Context') -ceq 'Author') {
      $principals[0].RemoveAttribute('id')
      $actions.RemoveAttribute('Context')
    }
    foreach ($user in $root.SelectNodes('t:Principals/t:Principal/t:UserId | t:Triggers/t:LogonTrigger/t:UserId', $ns)) {
      if (Is-CurrentUser $user.InnerText) { $user.InnerText = $script:sid }
    }
  }
  return $xml.DocumentElement.OuterXml
}

function New-DesktopTaskPlan {
  $action = New-ScheduledTaskAction -Execute $script:exe -Argument '--tray' -WorkingDirectory $script:root
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $script:sid
  $principal = New-ScheduledTaskPrincipal -UserId $script:sid -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
  $definition = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
  return ([xml](Export-ScheduledTask -InputObject $definition)).DocumentElement.OuterXml
}

function New-DesktopShortcutShell { New-Object -ComObject WScript.Shell }

function Get-StandaloneShortcutPaths {
  @(
    (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Anyswitch Desktop.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Anyswitch Desktop.lnk')
  )
}

function Is-DesktopShortcut($Lnk) {
  return [string]::Equals([string]$Lnk.TargetPath,$script:exe,[StringComparison]::OrdinalIgnoreCase) -and
    -not $Lnk.Arguments -and
    [string]::Equals([string]$Lnk.WorkingDirectory,$script:root,[StringComparison]::OrdinalIgnoreCase) -and
    [string]::Equals([string]$Lnk.IconLocation,"$($script:exe),0",[StringComparison]::OrdinalIgnoreCase) -and
    [string]$Lnk.Description -ceq 'Anyswitch Desktop' -and -not $Lnk.Hotkey -and [int]$Lnk.WindowStyle -eq 1
}

function Install-StandaloneEntries {
  Assert-PlainPath $script:exe
  if (-not (Test-Path -LiteralPath $script:exe -PathType Leaf)) { throw 'Desktop application executable is missing.' }
  $ws = New-DesktopShortcutShell
  $paths = @(Get-StandaloneShortcutPaths)
  $choices = @($DesktopShortcut, $StartMenuShortcut)
  for ($i = 0; $i -lt $paths.Count; $i++) {
    $path = $paths[$i]
    Assert-PlainPath $path
    if (Test-Path -LiteralPath $path) {
      if ($choices[$i] -eq 0 -and [IO.File]::Exists($path) -and (Is-DesktopShortcut ($ws.CreateShortcut($path)))) {
        [IO.File]::Delete($path)
      }
      continue
    }
    if ($choices[$i] -eq 0) { continue }
    $lnk = $ws.CreateShortcut($path)
    $lnk.TargetPath = $script:exe
    $lnk.Arguments = ''
    $lnk.WorkingDirectory = $script:root
    $lnk.IconLocation = "$($script:exe),0"
    $lnk.Description = 'Anyswitch Desktop'
    $lnk.Hotkey = ''
    $lnk.WindowStyle = 1
    $lnk.Save()
  }
}

function Uninstall-StandaloneEntries {
  try {
    $task = Get-Task $script:entryTask
    if ($task) {
      $current = Export-ScheduledTask -TaskName $script:entryTask -TaskPath '\'
      if ((Installed-TaskXml $current -Pending) -ceq (Installed-TaskXml (New-DesktopTaskPlan) -Pending) -and (Is-DesktopTask $task)) {
        Unregister-ScheduledTask -TaskName $script:entryTask -TaskPath '\' -Confirm:$false
      }
    }
  } catch { }
  try {
    $ws = New-DesktopShortcutShell
    foreach ($path in (Get-StandaloneShortcutPaths)) {
      try {
        Assert-PlainPath $path
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        $lnk = $ws.CreateShortcut($path)
        if (Is-DesktopShortcut $lnk) { [IO.File]::Delete($path) }
      } catch { }
    }
  } catch { }
}

function Read-SetupReceiptIdentity([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try { $receipt = Read-Json $Path } catch { return $null }
  $version = Record-Field $receipt 'version'
  $buildId = Record-Field $receipt 'buildId'
  $size = Record-Field $receipt 'size'
  $sha512 = Record-Field $receipt 'sha512'
  if ((Record-Field $receipt 'schema') -ne 1 -or -not (Test-DesktopVersion $version) -or
      $buildId -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' -or
      $size -isnot [ValueType] -or $size -le 0 -or $sha512 -isnot [string] -or -not $sha512) { return $null }
  return [pscustomobject]@{ version = [string]$version; buildId = [string]$buildId; size = [long]$size; sha512 = [string]$sha512 }
}


function Write-DesktopInstallTransaction($Value) {
  Assert-PlainPath $script:transaction
  $null = New-Item -ItemType Directory -Path $script:state -Force
  Write-Json $script:transaction $Value
}

function Close-DesktopInstallTransaction {
  Assert-PlainPath $script:transaction
  [IO.File]::Delete($script:transaction)
}

function Read-DesktopInstallTransaction {
  if (-not (Test-Path -LiteralPath $script:transaction -PathType Leaf)) { return $null }
  try { $tx = Read-Json $script:transaction } catch { return $null }
  if ((Record-Field $tx 'schema') -ne 1 -or (Record-Field $tx 'sid') -ne $script:sid -or
      (Record-Field $tx 'installRoot') -ne $script:root) { return $null }
  $phase = Record-Field $tx 'phase'
  if ($phase -notin @('installing','setup','rollback')) { return $null }
  if (-not (Test-Path -LiteralPath $script:root -PathType Container)) { return $null }
  $recordedInstance = Record-Field $tx 'instance'
  $currentInstance = Get-DirectoryInstanceId $script:root
  if (-not $recordedInstance -or -not $currentInstance -or
      -not [string]::Equals([string]$recordedInstance, [string]$currentInstance, [StringComparison]::Ordinal)) { return $null }
  return $tx
}

function Test-RetainedPair([string]$Exe, $Identity) {
  # The retained pair is self-consistent only when the receipt is valid and
  # the retained EXE still carries exactly the bytes it records.
  if ($null -eq $Identity -or -not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
  $file = [IO.File]::Open($Exe, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    if ($file.Length -ne $Identity.size) { return $false }
    $hash = [Security.Cryptography.SHA512]::Create()
    try { return $Identity.sha512 -ceq [Convert]::ToBase64String($hash.ComputeHash($file)) }
    finally { $hash.Dispose() }
  } finally { $file.Dispose() }
}

function Get-DesktopRegistry {
  if ($script:appGuid -notmatch '\A[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\z' -or
      $script:uninstallFileName -cne 'Uninstall AnyswitchDesktop.exe') {
    throw 'The installer registry identity is invalid.'
  }
  return @{
    install = "HKCU:\Software\$script:appGuid"
    uninstall = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$script:appGuid"
    command = '"' + (Join-Path $script:root $script:uninstallFileName) + '" /currentuser'
  }
}

function Assert-DesktopRegistration {
  $keys = Get-DesktopRegistry
  $location = [string](Get-ItemPropertyValue -LiteralPath $keys.install -Name InstallLocation -ErrorAction SilentlyContinue)
  $command = [string](Get-ItemPropertyValue -LiteralPath $keys.uninstall -Name UninstallString -ErrorAction SilentlyContinue)
  if (($location -and $location -ine $script:root) -or ($command -and $command -ine $keys.command) -or ($command -and -not $location)) {
    throw 'The Desktop registration does not match the installation folder.'
  }
  return [bool]$location
}

function Clear-PreviousInstall {
  $keys = Get-DesktopRegistry
  $installKey = $keys.install
  $uninstallKey = $keys.uninstall
  $expectedCommand = $keys.command
  if (Test-Path -LiteralPath $uninstallKey) {
    $uninstallString = [string](Get-ItemPropertyValue -LiteralPath $uninstallKey -Name UninstallString -ErrorAction SilentlyContinue)
    if ([string]::Equals($uninstallString, $expectedCommand, [StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $uninstallKey -Recurse -Force
    }
  }
  if (Test-Path -LiteralPath $installKey) {
    $location = [string](Get-ItemPropertyValue -LiteralPath $installKey -Name InstallLocation -ErrorAction SilentlyContinue)
    if ([string]::Equals($location, $script:root, [StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $installKey -Recurse -Force
    }
  }
  Get-ChildItem -LiteralPath $script:root -Force | Remove-Item -Recurse -Force
}

function Open-DesktopInstallTransaction([string]$SetupPath) {
  # Assert-DesktopInstallTree comes first: an unknown directory must never
  # gain the ownership credential. After that, the transaction is what makes
  # an interrupted payload write or setup replacement recognizable. The
  # transaction lives in the per-user Desktop install state directory, so the
  # previous version's uninstaller cannot move it away with the install root, and it
  # records the physical identity of the validated directory instance (the
  # volume serial and directory file ID), so a transaction left behind by an
  # interrupted removal expires when the original directory is deleted and
  # the path is reused for something new.
  Assert-DesktopInstallTree
  if (-not [IO.Directory]::Exists($script:root)) { $null = [IO.Directory]::CreateDirectory($script:root) }
  $instance = Get-DirectoryInstanceId $script:root
  if (-not $instance) { throw 'The install directory identity is unavailable.' }
  $receipt = Join-Path $script:root 'desktop-installed-setup.json'
  $exe = Join-Path $script:root 'desktop-installed-setup.exe'
  $identity = Read-SetupReceiptIdentity $receipt
  $tx = Read-DesktopInstallTransaction
  # Read-DesktopInstallTransaction is the single physical-instance check.
  $old = if ($tx) { Record-Field $tx 'old' } else { $null }
  if ($null -ne $old -and $SetupPath -and -not (Test-RetainedPair $exe $identity)) {
    # A previous version's uninstaller moved the pair away mid-update and
    # stopped, but the surviving transaction still proves this root is ours,
    # and the builder's update flow is about to invoke that uninstaller
    # again with a check that only accepts a self-consistent pair. Only a
    # retained EXE that still carries exactly the bytes the transaction's
    # recorded old identity names may re-establish that pair: the receipt it
    # writes then describes real old bytes, so an interruption before the
    # old uninstaller starts still leaves a truthful fallback. The running
    # setup may never be labelled as the old build: the updater snapshots
    # whatever the receipt names, and a rollback would run the wrong build.
    if (Test-RetainedPair $exe $old) {
      Assert-PlainPath $receipt
      Write-Json $receipt @{ schema = 1; version = (Record-Field $old 'version'); buildId = (Record-Field $old 'buildId'); size = (Record-Field $old 'size'); sha512 = (Record-Field $old 'sha512') }
      $identity = Read-SetupReceiptIdentity $receipt
    } else {
      # No truthful pair can be re-established: the retained EXE is gone or
      # its bytes are not the recorded old build, so the old uninstaller's
      # own check would refuse the directory the transaction proves is
      # ours. Retire the previous install under that claim instead; what
      # retiring removes is documented at Clear-PreviousInstall.
      Assert-DesktopStopped
      Clear-PreviousInstall
    }
  }
  # Keep the recorded credential when nothing replaces it: an interrupted
  # transaction's identity must not regress to none.
  if ($null -eq $identity) { $identity = $old }
  Write-DesktopInstallTransaction @{ schema = 1; sid = $script:sid; installRoot = $script:root; instance = $instance; phase = 'installing'; old = $identity; new = $null }
}

function Assert-DesktopInstallTree {
  if (-not (Test-Path -LiteralPath $script:root)) { return }
  if (-not (Test-Path -LiteralPath $script:root -PathType Container)) { throw 'The Desktop target is not a directory.' }
  if (-not (Get-ChildItem -LiteralPath $script:root -Force | Select-Object -First 1)) { return }
  if (Get-ChildItem -LiteralPath $script:root -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1) {
    throw 'The Desktop installation contains a reparse point.'
  }

  # A full registered install and a partially extracted update both retain
  # this pair. A registry entry alone does not identify a nonempty target.
  $retained = Join-Path $script:root 'desktop-installed-setup.exe'
  $receipt = Join-Path $script:root 'desktop-installed-setup.json'
  $identity = Read-SetupReceiptIdentity $receipt
  $tx = Read-DesktopInstallTransaction
  if ($tx) {
    $old = Record-Field $tx 'old'
    if ($null -ne $old) {
      # An install was opened against this root and has not completed, so
      # the transaction carries the ownership credential it recorded when
      # this directory passed validation. The claim still holds while the
      # recorded pair is wholly gone (a previous version's uninstaller moved
      # it away with the rest of the root) or while the surviving receipt is
      # the one this transaction was opened against (an interrupted setup
      # replacement whose retained EXE may no longer match it). Rerunning the
      # setup recovers either state.
      if ($null -eq $identity) { return }
      if ((Record-Field $old 'version') -ceq $identity.version -and (Record-Field $old 'buildId') -ceq $identity.buildId -and
          (Record-Field $old 'size') -eq $identity.size -and (Record-Field $old 'sha512') -ceq $identity.sha512) { return }
      if ((Record-Field $tx 'phase') -eq 'rollback') {
        # The incoming candidate setup may still own the receipt after the EXE was restored.
        $incoming = Record-Field $tx 'new'
        if ($incoming -and (Record-Field $incoming 'version') -ceq $identity.version -and
            (Record-Field $incoming 'buildId') -ceq $identity.buildId -and
            (Record-Field $incoming 'size') -eq $identity.size -and
            (Record-Field $incoming 'sha512') -ceq $identity.sha512) { return }
      }
      # A receipt from a later completed install does not extend this
      # leftover transaction's claim: a stale transaction must not adopt a
      # directory it cannot vouch for. The retained pair decides below.
    } elseif ($null -eq $identity) {
      # A first install interrupted before any pair was recorded.
      return
    }
  }
  if ($null -ne $identity) {
    $file = [IO.File]::Open($retained, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
      $hash = [Security.Cryptography.SHA512]::Create()
      try {
        if ($file.Length -ne $identity.size -or $identity.sha512 -cne [Convert]::ToBase64String($hash.ComputeHash($file))) {
          throw 'The retained Desktop installer does not match its installation record.'
        }
      } finally { $hash.Dispose() }
    } finally { $file.Dispose() }
    return
  }
  throw 'No valid Desktop installation record was found.'
}

function Assert-DesktopStopped {
  $prefix = $script:root + '\'
  $desktop = @(Get-CimInstance Win32_Process -Filter "Name = 'AnyswitchDesktop.exe' OR Name = 'node.exe'" |
    Where-Object {
      ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or
      (-not $_.ExecutablePath -and $_.Name -eq 'AnyswitchDesktop.exe')
    })
  if ($desktop.Count) { throw 'Desktop is still running.' }
}

function Remove-DesktopUserData {
  # Never recurse through a junction or a redirected profile root. Directory.Delete
  # removes reparse points inside the product directory without traversing them.
  $data = Get-DesktopDataRoot
  Assert-PlainPath $data
  if ([IO.Directory]::Exists($data)) { [IO.Directory]::Delete($data, $true) }
}

if ($RestoreLibrary) { return }
try {
  if ($env:ANYSWITCH_DESKTOP_SANDBOX_ROOT -or $env:ANYSWITCH_DESKTOP_PANEL_PORT -or
      $env:ANYSWITCH_DESKTOP_RELAY_PORT -or $env:ANYSWITCH_DESKTOP_TERMINAL_PORT) {
    throw 'Desktop installer operations are unavailable in an isolated runtime environment.'
  }
  if ($RemoveUserData) { Remove-DesktopUserData; exit 0 }
  if ($ReadInstallerRoot) {
    if ($RestoreInstallRoot -or -not $env:ANYSWITCH_DESKTOP_INSTALL_ROOT) { throw 'The installer target is unavailable.' }
    $RestoreInstallRoot = $env:ANYSWITCH_DESKTOP_INSTALL_ROOT
  }
  if (-not $RestoreInstallRoot) { $RestoreInstallRoot = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\Anyswitch Desktop' }
  Initialize-Desktop $RestoreInstallRoot
  if ($ValidateTarget -or $BeginInstall -or $CheckInstall -or $RestoreUninstall -or $CloseInstall) {
    $registered = Assert-DesktopRegistration
  }
  if ($ValidateTarget) { Assert-DesktopInstallTree; exit 0 }
  if ($CloseInstall) {
    if (-not [IO.Directory]::Exists($script:root)) { Close-DesktopInstallTransaction }
    exit 0
  }
  Assert-DesktopStopped
  if ($CheckInstall) {
    if (-not $registered) { throw 'The Desktop installation is not registered.' }
    Assert-DesktopInstallTree
    exit 0
  }
  $guard = Enter-DesktopInstall
  try {
    if ($BeginInstall) { Open-DesktopInstallTransaction $SetupPath; exit 0 }
    if ($SaveSetup) { Save-InstalledSetup $SetupPath $SetupBuildPath; exit 0 }
    if ($InstallEntries) { Install-StandaloneEntries; exit 0 }
    if ($RestoreUninstall) { Uninstall-StandaloneEntries; exit 0 }
    exit 0
  } finally { $guard.ReleaseMutex(); $guard.Dispose() }
} catch {
  Write-Error $_ -ErrorAction Continue
  exit 1
}
