# Anyswitch 桌面版更新发布

桌面版通过固定的 GitHub Releases 仓库发现版本。每个 Release 同时发布 Windows x64 安装包、频道 manifest 和 Ed25519 detached signature。manifest 的签名是安装器授权依据；GitHub API 的资产 SHA-256 与签名内 SHA-512/文件大小用于交叉校验。

## 发布更新

1. 在隔离的签名环境生成或读取 Ed25519 PKCS#8 私钥。私钥不得进入源码仓、构建产物或 GitHub Release；公钥以 SPKI PEM 配置到构建环境的 `ANYSWITCH_DESKTOP_PUBLIC_KEY_FILE`。发布安装包时未配置公钥，构建会失败。
2. 构建 Windows x64 安装包 `anyswitch-desktop-v<version>-win-x64-setup.exe`。任何会修改 EXE 的签名或后处理必须在生成 manifest 前完成。
3. 使用与构建公钥配对的私钥为稳定版签名：

```powershell
node tools/sign-desktop-update.mjs --installer '<setup.exe>' --channel stable --version '<version>' --build-id '<build-id>' --key-file '<private-key.pem>' --out-dir '<metadata-directory>'
```

命令输出 `stable.json` 和 `stable.json.sig`。若发布预览版，传入 `--channel preview`，输出 `preview.json` 和 `preview.json.sig`。公钥可以 PEM SPKI、Base64 SPKI 或 Base64 原始 Ed25519 公钥形式写入构建配置。

4. 将对应频道的两个签名附件和安装器一起上传到同一 GitHub Release，标签必须为 `v<version>`。Release 资产名必须精确为 `stable.json` / `stable.json.sig` 或 `preview.json` / `preview.json.sig`，安装器使用上述版本化文件名。不得在已有 Release 上替换同名安装器；签名附件、tag、版本、安装器 URL、文件大小与摘要必须相互匹配。

## 格式与迁移

签名覆盖 manifest 的原始 UTF-8 字节，签名文件为 Base64 文本，可带一个末尾换行。manifest 字段为 `schema`（整数 1）、`channel`、`platform`（`win-x64`）、`version`（SemVer）、`buildId`、`url`（该 tag 下版本化安装器的 GitHub 下载 URL）、`size` 和 Base64 `sha512`。

稳定频道只接受正式 Release；预览频道只接受 prerelease。客户端按 GitHub API 的 ETag 和分页结果选取最高适用版本，随后验证签名附件、Release/tag 与资产关系，再下载并交叉校验 GitHub API 提供的 SHA-256。下载完成后仍需用户点击「应用更新」；应用阶段沿用现有安装器验证、健康检查和失败恢复流程。

1.1.2 及更早的安装包没有内置 GitHub 更新公钥或该 Release 更新链路，不能安全地自动更新到新机制。首次迁移需要用户手动安装一个内置公钥的桥接版本；桥接版本之后可从 GitHub Releases 自动检查和更新。隔离运行时可以检查并下载，应用更新仅在正式运行时开放。

## 安装结果未确认时的离线恢复

更新获准后，若恢复程序退出时没有留下最终结果，面板会将安装结果标为未确认并拒绝再次应用。保留 `%LOCALAPPDATA%\Anyswitch Desktop\desktop-updates` 下的 `apply.json` 和对应事务目录。先按路径与进程编号确认该事务的恢复程序、PowerShell、安装器，以及关联的桌面程序、服务和终端宿主都已退出。

从 `apply.json` 取出 `transactionId`，进入 `transactions` 下对应的目录。用 `transaction.json` 中 `backup` 的字节数和 Base64 SHA-512 摘要核对 `previous-setup-retained.exe`。用原 Windows 用户将这份安装包静默安装到原来的每用户安装目录，参数为 `/S /currentuser /D=<原安装目录>`，`/D` 放在最后。安装返回成功并确认上一构建可以启动后，退出桌面程序，将原 `apply.json` 移出更新目录留档，再正常启动。
