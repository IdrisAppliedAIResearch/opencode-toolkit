$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$researchSecret = Read-Host 'Exa API key (hidden)' -AsSecureString
$researchPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($researchSecret)
try {
    $researchText = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($researchPointer)
    if ([string]::IsNullOrWhiteSpace($researchText)) { throw 'Key cannot be empty.' }
    $researchBytes = [Text.Encoding]::UTF8.GetBytes($researchText.Trim())
    $researchEncrypted = [Security.Cryptography.ProtectedData]::Protect($researchBytes,$null,[Security.Cryptography.DataProtectionScope]::LocalMachine)
    $researchPath = Join-Path $PSScriptRoot 'exa-key.dpapi'
    [IO.File]::WriteAllBytes($researchPath,$researchEncrypted)
    $researchAcl = New-Object System.Security.AccessControl.FileSecurity
    $researchAcl.SetAccessRuleProtection($true,$false)
    $researchSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $researchAcl.SetOwner($researchSid)
    $researchAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($researchSid,'FullControl','Allow')))
    $researchAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule('SYSTEM','FullControl','Allow')))
    Set-Acl -LiteralPath $researchPath -AclObject $researchAcl
    [Array]::Clear($researchBytes,0,$researchBytes.Length)
    Write-Output 'Key saved with Windows machine encryption and account-restricted file permissions. No restart needed.'
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($researchPointer)
    $researchText = $null
}
