[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('protect', 'unprotect')][string]$Operation,
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')][string]$ProviderId
)

# Anyswitch Desktop DPAPI helper.
# Scope is CurrentUser: ciphertext is bound to this Windows user account.
# Every byte buffer is zeroed in the finally block. stderr never echoes payload.

$ErrorActionPreference = 'Stop'
$null = Add-Type -AssemblyName System.Security
$requestBytes = $null
$payload = $null
$entropy = $null
$result = $null

function Clear-Bytes {
  param([byte[]]$Bytes)
  if ($null -ne $Bytes) { [Array]::Clear($Bytes, 0, $Bytes.Length) }
}

try {
  $requestText = [Console]::In.ReadToEnd()
  $request = $requestText | ConvertFrom-Json
  $requestBytes = [Text.Encoding]::UTF8.GetBytes($requestText)
  $payload = [Convert]::FromBase64String([string]$request.payloadBase64)

  $entropy = [Text.Encoding]::UTF8.GetBytes("AnyswitchDesktop|DPAPI|$ProviderId")

  if ($Operation -eq 'protect') {
    $result = [Security.Cryptography.ProtectedData]::Protect($payload, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  } else {
    $result = [Security.Cryptography.ProtectedData]::Unprotect($payload, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  }

  [Console]::Out.Write((@{ ok = $true; payloadBase64 = [Convert]::ToBase64String($result) } | ConvertTo-Json -Compress))
} catch {
  [Console]::Error.Write('DPAPI operation failed.')
  exit 1
} finally {
  Clear-Bytes $requestBytes
  Clear-Bytes $payload
  Clear-Bytes $entropy
  Clear-Bytes $result
}
