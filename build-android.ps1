$ErrorActionPreference = "Stop"

$Root = $PSScriptRoot
$RustDir = Join-Path $Root "rust"
$AndroidDir = Join-Path $Root "android"
$BuildDir = Join-Path $Root "build"

$Sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { Join-Path $env:LOCALAPPDATA "Android\Sdk" }
if (-not (Test-Path $Sdk)) { throw "Android SDK not found at $Sdk" }

$BuildToolsDir = Get-ChildItem (Join-Path $Sdk "build-tools") | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
$PlatformDir = Get-ChildItem (Join-Path $Sdk "platforms") | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
$NdkDir = Get-ChildItem (Join-Path $Sdk "ndk") | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName

if (-not $BuildToolsDir) { throw "Android build-tools not found in $Sdk\build-tools" }
if (-not $PlatformDir) { throw "Android platform not found in $Sdk\platforms" }
if (-not $NdkDir) { throw "Android NDK not found in $Sdk\ndk" }

$AndroidJar = Join-Path $PlatformDir "android.jar"
$Aapt2 = Join-Path $BuildToolsDir "aapt2.exe"
$D8 = Join-Path $BuildToolsDir "d8.bat"
$ZipAlign = Join-Path $BuildToolsDir "zipalign.exe"
$ApkSigner = Join-Path $BuildToolsDir "apksigner.bat"
$NdkBin = Join-Path $NdkDir "toolchains\llvm\prebuilt\windows-x86_64\bin"

# Locate JDK (javac + keytool)
$JdkDir = Get-ChildItem "C:\Program Files\Java" -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName "bin\javac.exe") } |
    Sort-Object Name |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $JdkDir) { throw "No JDK with javac.exe found in C:\Program Files\Java" }
$Javac = Join-Path $JdkDir "bin\javac.exe"
$Keytool = Join-Path $JdkDir "bin\keytool.exe"

Write-Host "Using SDK: $Sdk"
Write-Host "Using Build-Tools: $BuildToolsDir"
Write-Host "Using Platform: $PlatformDir"
Write-Host "Using NDK: $NdkDir"
Write-Host "Using JDK: $JdkDir"

# 1. Cross-compile Rust library for arm64-v8a and x86_64
$Targets = @(
    @{ Triple = "aarch64-linux-android"; Abi = "arm64-v8a"; Clang = "aarch64-linux-android24-clang.cmd" },
    @{ Triple = "x86_64-linux-android";  Abi = "x86_64";    Clang = "x86_64-linux-android24-clang.cmd" }
)

New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
$JniLibsDir = Join-Path $BuildDir "jniLibs"
New-Item -ItemType Directory -Force -Path $JniLibsDir | Out-Null

$env:AR_aarch64_linux_android = Join-Path $NdkBin "llvm-ar.exe"
$env:AR_x86_64_linux_android = Join-Path $NdkBin "llvm-ar.exe"

foreach ($t in $Targets) {
    $triple = $t.Triple
    $abi = $t.Abi
    $clang = Join-Path $NdkBin $t.Clang
    if (-not (Test-Path $clang)) { throw "NDK clang not found: $clang" }

    $tripleUpper = $triple.ToUpper().Replace("-", "_")
    $tripleUnder = $triple.Replace("-", "_")
    Set-Item -Path "Env:CARGO_TARGET_${tripleUpper}_LINKER" -Value $clang
    Set-Item -Path "Env:CC_${tripleUnder}" -Value $clang

    Write-Host "`n==> Compiling Rust core for $triple ($abi)..."
    & cargo build --manifest-path (Join-Path $RustDir "Cargo.toml") --release --target $triple --lib
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed for $triple" }

    $soSrc = Join-Path $RustDir "target\$triple\release\libvellum_reader.so"
    $abiOut = Join-Path $JniLibsDir $abi
    New-Item -ItemType Directory -Force -Path $abiOut | Out-Null
    Copy-Item -Force $soSrc (Join-Path $abiOut "libvellum_reader.so")
}

# 2. Compile Android resources with aapt2
Write-Host "`n==> Compiling Android resources..."
$ResFlatDir = Join-Path $BuildDir "res_flat"
$GenDir = Join-Path $BuildDir "gen"
$ClassesDir = Join-Path $BuildDir "classes"
$DexDir = Join-Path $BuildDir "dex"
foreach ($d in @($ResFlatDir, $GenDir, $ClassesDir, $DexDir)) {
    if (Test-Path $d) { Remove-Item -Recurse -Force $d }
    New-Item -ItemType Directory -Force -Path $d | Out-Null
}

& $Aapt2 compile --dir (Join-Path $AndroidDir "res") -o (Join-Path $ResFlatDir "resources.zip")
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

$UnalignedApk = Join-Path $BuildDir "vellum-unaligned.apk"
if (Test-Path $UnalignedApk) { Remove-Item -Force $UnalignedApk }

& $Aapt2 link `
    -o $UnalignedApk `
    -I $AndroidJar `
    --manifest (Join-Path $AndroidDir "AndroidManifest.xml") `
    --java $GenDir `
    --min-sdk-version 24 `
    --target-sdk-version 35 `
    (Join-Path $ResFlatDir "resources.zip")
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

# 3. Compile Java sources
Write-Host "`n==> Compiling Java sources..."
$JavaFiles = @(
    Get-ChildItem -Recurse -Filter "*.java" (Join-Path $AndroidDir "java") | Select-Object -ExpandProperty FullName
    Get-ChildItem -Recurse -Filter "*.java" $GenDir | Select-Object -ExpandProperty FullName
)
& $Javac --release 17 -classpath $AndroidJar -d $ClassesDir @JavaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

# 4. Dex classes with d8 (release-mode bytecode optimization)
Write-Host "`n==> Dexing bytecode with d8 (--release)..."
$ClassFiles = Get-ChildItem -Recurse -Filter "*.class" $ClassesDir | Select-Object -ExpandProperty FullName
$env:JAVA_HOME = $JdkDir
& $D8 --release --min-api 24 --lib $AndroidJar --output $DexDir @ClassFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

# 5. Add classes.dex and native .so libraries into the APK
Write-Host "`n==> Packaging classes.dex and native Rust libraries into APK..."
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$zip = [System.IO.Compression.ZipFile]::Open($UnalignedApk, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    $dexPath = Join-Path $DexDir "classes.dex"
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $dexPath, "classes.dex", [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null

    foreach ($t in $Targets) {
        $abi = $t.Abi
        $soFile = Join-Path $JniLibsDir "$abi\libvellum_reader.so"
        # Store .so uncompressed so zipalign -p 4 page-aligns it cleanly for Android
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $soFile, "lib/$abi/libvellum_reader.so", [System.IO.Compression.CompressionLevel]::NoCompression) | Out-Null
    }
} finally {
    $zip.Dispose()
}

# 6. Zipalign APK
Write-Host "`n==> Aligning APK..."
$AlignedApk = Join-Path $BuildDir "vellum-aligned.apk"
if (Test-Path $AlignedApk) { Remove-Item -Force $AlignedApk }
& $ZipAlign -f -p 4 $UnalignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

# 7. Sign APK
Write-Host "`n==> Signing APK..."
$Keystore = Join-Path $Root "vellum-signing.keystore"
if (-not (Test-Path $Keystore)) {
    & $Keytool -genkeypair -v `
        -keystore $Keystore `
        -storepass "vellum123" `
        -keypass "vellum123" `
        -alias "vellum" `
        -keyalg RSA `
        -keysize 2048 `
        -validity 10000 `
        -dname "CN=Vellum Reader, OU=Mobile, O=Vellum, L=Local, ST=Local, C=US"
    if ($LASTEXITCODE -ne 0) { throw "keytool failed" }
}

$FinalApk = Join-Path $Root "Vellum.apk"
if (Test-Path $FinalApk) { Remove-Item -Force $FinalApk }
& $ApkSigner sign `
    --ks $Keystore `
    --ks-key-alias "vellum" `
    --ks-pass "pass:vellum123" `
    --key-pass "pass:vellum123" `
    --out $FinalApk `
    $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "apksigner sign failed" }

& $ApkSigner verify --print-certs $FinalApk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

$apkInfo = Get-Item $FinalApk
Write-Host "`nSUCCESS! Built $($apkInfo.FullName) ($([Math]::Round($apkInfo.Length / 1MB, 2)) MB)"
