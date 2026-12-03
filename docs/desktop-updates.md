# Anyswitch 桌面版更新发布

桌面版从安装包内的发布地址和公钥检查更新。未配置这两项的构建无法在线更新。

## 生成发布文件

1. 使用固定的 HTTPS 目录作为发布地址，保留末尾的斜杠。构建时配置此地址、Ed25519 公钥和本次构建 ID。构建 ID 用于识别具体安装包，版本号决定先后顺序。
2. 构建 Windows x64 安装包 `anyswitch-desktop-v<version>-win-x64-setup.exe`。任何会修改 EXE 的签名或后处理均在下一步前完成。
3. 在隔离的签名环境运行下列命令。密钥文件使用 Ed25519 PKCS#8 PEM 格式，保管在源代码库和发布目录之外。

```powershell
node tools/sign-desktop-update.mjs --installer '<setup.exe>' --feed-url '<HTTPS-directory/>' --channel stable --version '<version>' --build-id '<build-id>' --key-file '<private-key.pem>' --out-dir '<metadata-directory>'
```

命令写出 `stable.json` 和 `stable.json.sig`。预览通道传入 `--channel preview`，输出 `preview.json` 和 `preview.json.sig`。预览通道的索引也可指向正式版。公钥可在构建配置中使用 PEM SPKI、Base64 SPKI 或 Base64 原始 Ed25519 公钥。签名命令输出 Base64 SPKI，便于核对配置。

将 EXE 和对应的两个索引文件放在同一个发布目录。先上传 EXE，再同时更新索引与其签名。索引与签名应绕过长期 CDN 缓存，三个文件应从发布地址直接返回 HTTP 200。安装包文件名包含版本，不在同一文件名下重新发包。

## 格式与行为

签名覆盖 JSON 的原始 UTF-8 字节。签名文件是 Base64 文本，可带一个末尾换行。JSON 字段为 `schema`（整数 1）、`channel`、`platform`（`win-x64`）、`version`（SemVer）、`buildId`、`url`（发布目录中的完整 HTTPS 安装包地址）、`size`（文件字节数）和 `sha512`（Base64 摘要）。签名后保持索引字节不变。

后台按面板设置检查并下载。下载完成后，点击「应用更新」才启动安装流程。关闭窗口或正常退出时，待应用的安装包仍留待下次确认。安装器在安装目录保存当前安装包和版本、构建及摘要记录。应用更新前校验这一对文件，再保留离线副本。新构建安装或启动失败时，用该副本恢复并验证上一版本的启动结果。隔离运行时可以检查并下载更新，应用更新仅在正式运行时开放。

## 安装结果未确认时的离线恢复

更新获准后，若恢复程序退出时没有留下最终结果，面板会将安装结果标为未确认并拒绝再次应用。保留 `%LOCALAPPDATA%\Anyswitch Desktop\desktop-updates` 下的 `apply.json` 和对应事务目录。先按路径与进程编号确认该事务的恢复程序、PowerShell、安装器，以及关联的桌面程序、服务和终端宿主都已退出。

从 `apply.json` 取出 `transactionId`，进入 `transactions` 下对应的目录。用 `transaction.json` 中 `backup` 的字节数和 Base64 SHA-512 摘要核对 `previous-setup-retained.exe`。用原 Windows 用户将这份安装包静默安装到原来的每用户安装目录，参数为 `/S /currentuser /D=<原安装目录>`，`/D` 放在最后。安装返回成功并确认上一构建可以启动后，退出桌面程序，将原 `apply.json` 移出更新目录留档，再正常启动。
