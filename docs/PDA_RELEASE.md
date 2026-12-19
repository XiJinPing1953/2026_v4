# PDA 正式发布

每版同时交付签名完整 APK 和同版 WGT，即使只修改页面也要构建完整包。线上入口为支付宝云空间 `env-00jxuffegf2n` 的 `pda-updates/apk-latest.json` 和 `pda-updates/latest.json`。旧的 1.0.90 基线脚本仅供历史预览。USB 工具不用随业务版本重新分发。

## 发布机准备

在 Mac 上启动并登录 HBuilderX，导入本次已关联正式空间、有完整 nativeplugins 和依赖的独立 PDA 工程。核对发布源码、版本号和 versionCode、原生插件与签名。按本批实际范围验收云函数、数据库依赖和 PDA 功能。不要直接采用其他分支的旧版本配置。

沿用正式 WGT 构建，将未上线的 `latest.json` 与其 file 指向的 WGT 放在同一目录。清单包含 schema、appid、platform、version、minNativeVersion、maxNativeVersion、file、size、sha1、sha256、source 和 notes。source 记录实际提交及补丁，版本范围须包含本次 APK，保留仍兼容的旧底包。WGT 文件名为 crm-pda-版本号-SHA256前12位.wgt。

```bash
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
export PATH="$HOME/Library/Android/sdk/build-tools/34.0.0:$JAVA_HOME/bin:$PATH"

# 构建正式云证书 APK 并预检，未带 --publish 时不修改线上分发
npm run release:pda -- --dir "$WGT_DIR" --project "$PDA_PROJECT"

# 使用上一步核验的签名 APK，避免重复云打包
npm run release:pda -- --dir "$WGT_DIR" --apk "$SIGNED_APK" --publish

# 也可一次构建并发布
npm run release:pda -- --dir "$WGT_DIR" --project "$PDA_PROJECT" --publish
```

预检输出目录的 stage-Xintuo-CRM-*.apk 子目录中有可复用的签名 APK。校验正式云初始化、包名、证书、原生模块、版本、业务资源与 WGT 一致性。若 app-service.js 不同，先检查空间关联和编译输入，重新生成同源产物。不能用旧底包替代。

## 切换与恢复

同一时间只运行一批。命令会备份两个旧清单，上传缺少的不可变版本文件，双域下载核对后先切换完整包清单，再切换热更新清单。相同版本相同内容可续跑，冲突、降级或双域不一致时停止。两次清单切换并非原子操作。中断时检查两个域名现状及 outputs/trust-audit/pda-full-版本-时间 下的 before.json、上传日志，确认未有新版本抢先发布，待两域同步后用原产物重跑。若需撤回，先核实受影响版本及已安装设备，另行执行经授权的恢复；不可用卸载、清数据或强制降级恢复。正式发布完成以 release-readback.json 和双端版本一致为准。

## 现场验收

电脑使用[自动更新工具](../release/pda-usb-installer/1.0.106/Xintuo-PDA-USB-Auto-1.0.106.zip)。联网运行下载到 cache，再断网运行验证可用。只连接一台测试 PDA，保存单据并比对原账号、草稿、设备首次安装时间和安装后首页版本，记录验证结果后再批量操作。新原生能力另做硬件验收。

如需重制工具，使用 `python3 scripts/pda-usb-installer/offline/build.py "$SIGNED_APK" "$WGT" "$WGT_SHA256" --auto`，需保留原 1.0.90 目录的 Windows ADB 三件套。PowerShell 模拟测试见同目录 test_offline.py、test_auto.py，后者加 --live 会读取正式服务器；测试使用模拟 ADB，不控制真机。
