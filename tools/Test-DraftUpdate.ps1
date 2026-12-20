param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or !$IsWindows) {
    throw 'This integration test requires a disposable GitHub-hosted Windows runner.'
}
if ($env:EXPECTED_APP_SHA256 -notmatch '^[a-fA-F0-9]{64}$') { throw 'Invalid application hash' }

$folder = (Get-Item -LiteralPath $Directory).FullName
$install = Join-Path $folder 'installed'
$previous = Join-Path $folder 'LauncherPlaySpace-2.4.0-Setup.exe'
$options = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/SP-', '/NORESTART',
    '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS', ('/DIR="' + $install + '"'),
    ('/LOG="' + (Join-Path $folder 'install-2.4.0.log') + '"'))
$setup = Start-Process -FilePath $previous -ArgumentList $options -WindowStyle Hidden -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "2.4.0 setup failed with code $($setup.ExitCode)" }
if ((Get-Item -LiteralPath (Join-Path $install 'LauncherPlaySpace.exe')).VersionInfo.ProductVersion -ne '2.4.0') {
    throw '2.4.0 installer did not produce the released client.'
}
Write-Output ("Previous Setup succeeded. Interactive={0}, Session={1}, Explorer sessions={2}" -f
    [Environment]::UserInteractive, (Get-Process -Id $PID).SessionId,
    ((Get-Process -Name explorer -ErrorAction SilentlyContinue | Select-Object -ExpandProperty SessionId) -join ','))

# The live feed URL in the old binary is fixed. Give the fixture its own,
# short-lived CA and send only the test application's HTTPS through it.
$expiry = (Get-Date).AddHours(2)
$ca = New-SelfSignedCertificate -Subject 'CN=PlaySpace disposable release test' -Type Custom -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyUsage CertSign,CRLSign,DigitalSignature -TextExtension '2.5.29.19={critical}{text}ca=1&pathlength=0' -CertStoreLocation 'Cert:\LocalMachine\My' -NotAfter $expiry
$leaf = $null
$pfx = Join-Path $folder 'test-fixture.pfx'
try {
    $leaf = New-SelfSignedCertificate -DnsName 'github.com' -Signer $ca -Type SSLServerAuthentication -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -CertStoreLocation 'Cert:\LocalMachine\My' -NotAfter $expiry.AddMinutes(-1)
    Export-Certificate -Cert $ca -FilePath (Join-Path $folder 'fixture-root.cer') | Out-Null
    Import-Certificate -FilePath (Join-Path $folder 'fixture-root.cer') -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
    $env:PLAYSPACE_FIXTURE_PFX_PASSWORD = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
    $password = ConvertTo-SecureString $env:PLAYSPACE_FIXTURE_PFX_PASSWORD -AsPlainText -Force
    Export-PfxCertificate -Cert $leaf -FilePath $pfx -Password $password -ChainOption EndEntityCertOnly -CryptoAlgorithmOption AES256_SHA256 | Out-Null
    & node.exe (Join-Path $PSScriptRoot 'verify-draft-update.cjs') $folder
    if ((Get-Item -LiteralPath (Join-Path $install 'LauncherPlaySpace.exe')).VersionInfo.ProductVersion -ne '2.4.1') {
        throw 'Updated executable version differs from 2.4.1.'
    }
} finally {
    Remove-Item -LiteralPath Env:PLAYSPACE_FIXTURE_PFX_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $pfx -ErrorAction SilentlyContinue
    if ($leaf) { Remove-Item -LiteralPath "Cert:\LocalMachine\My\$($leaf.Thumbprint)" -DeleteKey -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$($ca.Thumbprint)" -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "Cert:\LocalMachine\My\$($ca.Thumbprint)" -DeleteKey -ErrorAction SilentlyContinue
}
