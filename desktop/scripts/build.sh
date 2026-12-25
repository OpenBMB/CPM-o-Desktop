#!/usr/bin/env bash
# ============================================================
# build.sh —— 构建 CPM-o Desktop 桌面包（缺省 macOS Apple 芯片 darwin-arm64 DMG；--target 出其它平台，见 docs/multiplatform.md）
#
#   pnpm desktop:build -- --version 0.1.0              # 正式包：签名 + 双公证 + 门禁
#   bash desktop/scripts/build.sh --version 0.1.0 --adhoc          # 本机试用：ad-hoc 签名，最快
#   bash desktop/scripts/build.sh --version 0.1.0 --no-notarize    # Developer ID 签名、不公证
#   bash desktop/scripts/build.sh --version 0.1.0 --target darwin-amd64     # Intel Mac（本机交叉，签名 + 双公证，Rosetta 下验证）
#   bash desktop/scripts/build.sh --version 0.1.0 --target linux-amd64      # 只能在 Linux 构建镜像里跑（desktop/ci/），出 .deb + .tar.gz
#   bash desktop/scripts/build.sh --version 0.1.0 --target windows-amd64    # 同上（cargo-xwin 交叉 + makensis），出 -setup.exe
#
# 参数：
#   --version X.Y.Z   必填；同步写 src-tauri/tauri.conf.json、src-tauri/Cargo.toml、desktop/package.json 并逐一校验
#   --target <平台>   darwin-arm64（缺省）| darwin-amd64 | linux-amd64 | windows-amd64（= depot 渠道名）
#   --from-worktree   按 `git ls-files -co --exclude-standard` 拷当前工作区构建（调试用，含未提交改动）；
#                     默认用 `git archive HEAD`：不带未提交改动与被忽略文件
#   --no-notarize     只签名不公证（包只能本机自测，别发出去）
#   --adhoc           ad-hoc 签名（不需要证书），不公证、DMG 不签名
#   --skip-payload    复用上次构建好的 payload（只改壳 / 启动页时省掉 pnpm 那几分钟）
#   --payload-only    只构建 payload（+ 冒烟），不打 .app
#   --keep-stage      保留中间目录（构建树、组装目录）便于排查——组装目录里的 .app 是中间产物，别从那里打开
#   --require-smoke   packages/admin-server/dist/desktop.js 不存在时报错（默认只警告并跳过冒烟）
#
# 产物：desktop/out/cpm-o-desktop-<ver>-<平台>.dmg（macOS）/ .deb + .tar.gz（Linux）/ -setup.exe（Windows），各带 .sha256
# 中间目录：~/.cache/cpm-harness-desktop/（Node / Python / wheel / 模型缓存、stage/；非缺省平台用 stage-<平台>/）
#
# payload 除了 Node 服务本身，还带三样随包依赖（固定版本 + 哈希见 lib.sh，全部随签名 / 公证走）：
#   runtime/python  独立 CPython（calculate 工具；Shell 工具的兜底 python3）  runtime/npm + runtime/bin（兜底 node/npm/npx/python3）
#   models/         唤醒词 + VAD 模型（sidecar 启动时补进数据目录；人脸模型非商用许可，不打包）
#
# 中间产物不留痕：tauri build 在 target/ 下产出的只是壳（缺 cpm-node 与 Resources/app），会被 Spotlight 收录，
# 用户从 Spotlight / 启动台点开就是「找不到内置 Node 运行时」。所以壳一出来就「移」进 stage 的 *.noindex 组装目录
# 并从 LaunchServices 注销原路径；DMG 做完、门禁过后删掉组装目录里的 .app；收尾再清一遍 LaunchServices 的过期登记。
#
# 为什么这样拆（踩过的坑，详见 desktop/README.md「排障」）：
#   - Tauri 只出 .app（--bundles app）：它自带的 DMG 打包器用 AppleScript 摆 Finder 窗口，没授权会卡死；
#   - node 与 payload 在 tauri build 之后才拷进 .app：Tauri 复制 resources 时会跟随/展开 pnpm 软链；
#   - 签名全部由本脚本做（tauri.conf.json 不写 signingIdentity、tauri build 时去掉 APPLE_* 环境变量，
#     否则 Tauri 检测到公证凭据会自己去公证）；
#   - .app 单独公证并装订，再装进 DMG，DMG 自己再公证装订：只公证 DMG 的话，
#     用户把 app 拖进「应用程序」后 app 身上没有票，断网首启会被 Gatekeeper 拦。
# ============================================================
set -euo pipefail
# shellcheck source=lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

VERSION=""; TARGET_ARG=""; FROM_WORKTREE=0; NOTARIZE=1; ADHOC=0; SKIP_PAYLOAD=0; PAYLOAD_ONLY=0; KEEP_STAGE=0; REQUIRE_SMOKE=0
# 公开源码不固定发行方元数据。官方构建可通过环境变量或 release.env 注入，第三方构建留空即可。
CPM_PUBLISHER="${CPM_PUBLISHER-$(release_env_value CPM_PUBLISHER)}"
CPM_COPYRIGHT="${CPM_COPYRIGHT-$(release_env_value CPM_COPYRIGHT)}"
# 产品链接同理：发行方专属，走环境变量或 release.env（`${VAR-…}` 而不是 `${VAR:-…}`——显式设成空串就是空，
# 不去读文件）。都没给时更新源为空（= 没有更新源），产品首页与使用文档由 sidecar 回落公开缺省
# （packages/admin-server/src/app-info.ts 的 PUBLIC_PRODUCT_LINKS）：
#   产品首页 → 公开仓的 Releases；使用文档 → 公开仓里那份开源版使用手册（docs/user-guide.zh-CN.md）。
# 官方发行这两条走内部地址（产品首页是内部下载页、使用文档是内部手册），所以 release.env 里要各有
# 一行；不给就落到公开缺省——内部包会把用户导去公开仓，预检会提醒。
CPM_UPDATE_BASE="${CPM_UPDATE_BASE-$(release_env_value CPM_UPDATE_BASE)}"
CPM_HOMEPAGE_URL="${CPM_HOMEPAGE_URL-$(release_env_value CPM_HOMEPAGE_URL)}"
CPM_USER_GUIDE_URL="${CPM_USER_GUIDE_URL-$(release_env_value CPM_USER_GUIDE_URL)}"
# 必须 export：壳的「打开下载页」是 Rust 的 option_env!("CPM_HOMEPAGE_URL")，在 `tauri build` 那一刻从**环境**里读；
# 只当 shell 变量的话，从 release.env 读来的值进得了 app-version.json、却进不了壳，两处会不一致。
export CPM_UPDATE_BASE CPM_HOMEPAGE_URL CPM_USER_GUIDE_URL
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) VERSION="${2:-}"; shift ;;
    --version=*) VERSION="${1#--version=}" ;;
    --from-worktree) FROM_WORKTREE=1 ;;
    --no-notarize) NOTARIZE=0 ;;
    --adhoc) ADHOC=1; NOTARIZE=0 ;;
    --skip-payload) SKIP_PAYLOAD=1 ;;
    --payload-only) PAYLOAD_ONLY=1 ;;
    --keep-stage) KEEP_STAGE=1 ;;
    --require-smoke) REQUIRE_SMOKE=1 ;;
    --) ;;
    --target) TARGET_ARG="${2:-}"; shift ;;
    --target=*) TARGET_ARG="${1#--target=}" ;;
    -h|--help) sed -n '2,/^# =\{20,\}$/p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "未知参数：$1（--help 看用法）" ;;
  esac
  shift
done
VERSION="${VERSION#v}"
[ -n "${VERSION}" ] || die "必须指定 --version X.Y.Z"
grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' <<<"${VERSION}" || die "版本号不是 semver：${VERSION}"
select_target "${TARGET_ARG:-darwin-arm64}"
IS_DARWIN=0; [ "${TARGET_OS}" = "darwin" ] && IS_DARWIN=1

# 缺省平台沿用 stage/；其它平台各用 stage-<平台>/（互不覆盖，可以和 darwin-arm64 的构建同时跑）
if [ "${TARGET}" = "darwin-arm64" ]; then
  STAGE="${CPM_DESKTOP_STAGE:-${CACHE_DIR}/stage}"
else
  STAGE="${CPM_DESKTOP_STAGE:-${CACHE_DIR}/stage-${TARGET}}"
fi
SRC="${STAGE}/src"            # 构建树（git archive 解出 / 工作区拷贝），在这里 pnpm install + build
PAYLOAD="${STAGE}/payload"    # 生产 payload（= .app/Contents/Resources/app）
STAMP="${STAGE}/payload.json" # payload 的来源记录（commit / dirty / 随包依赖版本）
# 组装 .app / 打 DMG 的目录都叫 *.noindex：Spotlight 不收录 .noindex 目录，中间产物不会出现在 Spotlight / 启动台里
ASSEMBLE="${STAGE}/assemble.noindex"
DMG_ROOT="${STAGE}/dmg-root.noindex"
DMG_NAME="${ARTIFACT_SLUG}-${VERSION}-${DEPOT_PLATFORM}.dmg"
DMG="${OUT_DIR}/${DMG_NAME}"
NOTARY_LOGS="${OUT_DIR}/notary"
APP="${ASSEMBLE}/${APP_NAME}"
# tauri build 的原始产物（只有壳）：出来就移走，不在 target/ 里留（带 --target 时 tauri 放在 target/<triple>/ 下）
if [ "${TARGET}" = "darwin-arm64" ]; then
  BUILT="${SRC_TAURI}/target/release/bundle/macos/${APP_NAME}"
else
  BUILT="${SRC_TAURI}/target/${RUST_TRIPLE}/release/bundle/macos/${APP_NAME}"
fi
# Linux / Windows：组装目录（= 装好后的安装根）与产物
PORTABLE_ROOT="${STAGE}/assemble/${LINUX_PKG_NAME}"
DEB="${OUT_DIR}/$(package_file "${VERSION}" linux-amd64)"
LINUX_TGZ="${OUT_DIR}/${ARTIFACT_SLUG}-${VERSION}-${TARGET}.tar.gz"
WIN_SETUP="${OUT_DIR}/$(package_file "${VERSION}" windows-amd64)"
BUILD_PATHS=(package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json packages apps)
PAYLOAD_PACKAGES=(packages/protocol packages/core packages/admin-server)
PY_MINOR="${PY_VERSION%.*}"   # 3.12

CAFFEINATE_PID=""
# 不管成功、失败还是被打断：卸载门禁挂载的卷，注销所有中间产物路径（失败时组装目录留着排查）
on_exit() {
  local rc=$?
  if [ -n "${CAFFEINATE_PID}" ]; then kill "${CAFFEINATE_PID}" 2>/dev/null || true; fi
  gate_cleanup
  ls_unregister "${BUILT}" "${APP}" "${DMG_ROOT}/${APP_NAME}"
  if [ "${rc}" -ne 0 ] && [ -d "${APP}" ]; then
    warn "构建失败，组装目录留着便于排查：${APP}（这是中间产物，别从这里打开）"
  fi
}
trap on_exit EXIT
# macOS 的缺省电源设置下，熄屏 2 分钟就会立刻锁屏；锁屏后登录钥匙串对命令行进程不可读，
# 公证那一步 notarytool 会把「读不到」报成「No Keychain password item found」，看起来像凭据丢了（其实还在）。
# 整次构建约 10 分钟，用 caffeinate 跟着本脚本进程保活：构建期间不熄屏、不休眠，公证时钥匙串仍是解锁的。
# CPM_NO_CAFFEINATE=1 可关掉（不需要公证、或已有别的防休眠手段时）。
if [ "${IS_DARWIN}" = "1" ] && [ "${CPM_NO_CAFFEINATE:-0}" != "1" ] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -dimsu -w "$$" &
  CAFFEINATE_PID=$!
fi

if [ "${ADHOC}" = "1" ]; then
  SIGN_ID="-"; SIGN_MODE="ad-hoc"
else
  SIGN_ID="${SIGN_IDENTITY}"; SIGN_MODE="Developer ID"
fi

# ── 1. 预检 ─────────────────────────────────────────────────
# 官方发行的两条产品链接有没有注入（在**读过 release.env 之后**判断，见文件开头那几行赋值）。
# 只警告不中断：出开源包 / 测试包的人本来就该拿公开缺省，硬失败会挡路；`--adhoc` 那条路径干脆不提醒
# （和签名预检用的是同一个「正式包 vs 本机试用」判据）。漏注入不会报错、只会静默把用户导去公开仓，
# 所以这两条提醒必须显眼——尤其是「使用文档」：内部手册和开源手册是两份不同的文档。
check_product_links() {
  [ "${ADHOC}" = "0" ] || return 0
  local missing=0
  if [ -z "${CPM_HOMEPAGE_URL}" ]; then
    missing=1
    warn "产品首页没注入（空 = 没注入）：CPM_HOMEPAGE_URL=\"${CPM_HOMEPAGE_URL}\""
    warn "  这个包关于页「产品首页」会落到公开缺省（公开仓的 Releases 页）。"
  fi
  if [ -z "${CPM_USER_GUIDE_URL}" ]; then
    missing=1
    warn "使用文档没注入（空 = 没注入）：CPM_USER_GUIDE_URL=\"${CPM_USER_GUIDE_URL}\""
    warn "  这个包关于页「使用文档」会落到公开缺省（公开仓里的开源版使用手册）。"
  fi
  [ "${missing}" = "0" ] && return 0
  warn "  官方发行要在 ${RELEASE_ENV_FILE} 补上缺的这几行，见 desktop/SIGNING.md §4；只出开源包 / 测试包的话忽略即可。"
}

preflight() {
  step "预检（目标 ${TARGET}：$(platform_label)）"
  check_product_links
  if [ "${IS_DARWIN}" != "1" ]; then preflight_portable; return 0; fi
  [ "$(uname -s)" = "Darwin" ] || die "只能在 macOS 上构建 ${TARGET}"
  [ "$(uname -m)" = "arm64" ] || die "请在 Apple Silicon 上原生运行（当前 $(uname -m)，Rosetta 下也不行）"
  if [ "${TARGET}" = "darwin-amd64" ]; then
    # x64 的 Node / Python / 原生模块要在本机真跑（装依赖、冒烟、签名后核验）：靠 Rosetta 2
    arch -x86_64 /usr/bin/true 2>/dev/null || die "没装 Rosetta 2（softwareupdate --install-rosetta --agree-to-license）：darwin-amd64 的验证要在 Rosetta 下跑"
    rustup target list --installed 2>/dev/null | grep -qx x86_64-apple-darwin \
      || { info "rustup target add x86_64-apple-darwin"; rustup target add x86_64-apple-darwin >/dev/null || die "rustup target add x86_64-apple-darwin 失败"; }
    ok "Rosetta 2 可用 · rust target x86_64-apple-darwin 已装"
  fi
  xcode-select -p >/dev/null 2>&1 || die "缺少 Xcode 命令行工具：xcode-select --install"
  local t
  for t in codesign stapler notarytool; do
    xcrun --find "${t}" >/dev/null 2>&1 || die "xcrun 找不到 ${t}（装 Xcode 或新版命令行工具；若报许可未同意，见 README 排障）"
  done
  need git "Xcode 命令行工具自带"
  need python3 "Xcode 命令行工具自带"
  need curl "系统自带"
  need hdiutil "系统自带"
  need ditto "系统自带"
  need pnpm "npm i -g pnpm@11（仓库 packageManager=pnpm@11.7.0）"
  need npm "Node 18+ 自带（只用来装 desktop/ 下的 Tauri CLI）"
  need cargo "https://rustup.rs"
  grep -q '^host: aarch64-apple-darwin' <<<"$(rustc -vV 2>/dev/null)" || die "Rust 工具链不是 aarch64-apple-darwin（rustup default stable-aarch64-apple-darwin）"
  ok "macOS $(sw_vers -productVersion) arm64 · $(rustc -V | awk '{print $1" "$2}') · pnpm $(pnpm -v) · $(xcrun notarytool --version 2>/dev/null | head -1 | sed 's/^/notarytool /')"

  if [ "${ADHOC}" = "0" ]; then
    # 没有签名身份就在这里停下：绝不静默退化成 ad-hoc（那会出一个看着像正式包、别人机器上打不开的东西）
    [ -n "${SIGN_IDENTITY}" ] || die "没有签名身份：正式包要你自己的 Developer ID 证书。设 CPM_SIGN_IDENTITY='Developer ID Application: <名字> (<TeamID>)'，或写进 ${RELEASE_ENV_FILE}（chmod 600）；只想本机试用加 --adhoc"
    grep -qF "\"${SIGN_IDENTITY}\"" <<<"$(security find-identity -v -p codesigning 2>/dev/null)" \
      || die "登录钥匙串里没有签名身份「${SIGN_IDENTITY}」（见 desktop/SIGNING.md §1；只想本机试用可加 --adhoc）"
    ok "签名身份：${SIGN_IDENTITY}"
  else
    warn "ad-hoc 签名：包只能在本机试用，别发出去"
  fi
  if [ "${NOTARIZE}" = "1" ]; then
    load_notary_creds || die "$(notary_missing_hint)（或加 --no-notarize 只签名不公证）"
    ok "公证凭据：${NOTARY_MODE}"
  fi

  local avail_kb
  mkdir -p "${CACHE_DIR}" "${OUT_DIR}"
  avail_kb="$(df -Pk "${CACHE_DIR}" | awk 'NR==2{print $4}')"
  [ "${avail_kb}" -ge $((6 * 1024 * 1024)) ] || die "磁盘剩余 $((avail_kb / 1024)) MB，至少要 6 GB（${CACHE_DIR}）"
  ok "磁盘剩余 $((avail_kb / 1024 / 1024)) GB"
}

# ── 2. 版本号 ───────────────────────────────────────────────
sync_version() {
  step "同步版本号 ${VERSION}"
  python3 - "${VERSION}" "${SRC_TAURI}/tauri.conf.json" "${DESKTOP_DIR}/package.json" "${SRC_TAURI}/Cargo.toml" <<'PY'
import json, re, sys
ver, conf, pkg, cargo = sys.argv[1:5]
def sub_first(path, pattern, repl):
    s = open(path, encoding="utf-8").read()
    n = re.sub(pattern, repl, s, count=1, flags=re.M)
    if n == s and not re.search(pattern, s, flags=re.M):
        sys.exit("找不到版本字段：%s" % path)
    open(path, "w", encoding="utf-8").write(n)
sub_first(conf, r'^(\s*"version"\s*:\s*")[^"]*(")', r'\g<1>%s\g<2>' % ver)
sub_first(pkg, r'^(\s*"version"\s*:\s*")[^"]*(")', r'\g<1>%s\g<2>' % ver)
# Cargo.toml：只改 [package] 段里的 version
s = open(cargo, encoding="utf-8").read()
m = re.search(r'(?ms)^\[package\]\s*$(.*?)(?=^\[)', s)
if not m:
    sys.exit("Cargo.toml 没有 [package] 段")
body = re.sub(r'(?m)^version\s*=\s*"[^"]*"', 'version = "%s"' % ver, m.group(1), count=1)
open(cargo, "w", encoding="utf-8").write(s[:m.start(1)] + body + s[m.end(1):])
PY
  [ "$(json_get "${SRC_TAURI}/tauri.conf.json" 'd["version"]')" = "${VERSION}" ] || die "tauri.conf.json 版本没写进去"
  [ "$(json_get "${DESKTOP_DIR}/package.json" 'd["version"]')" = "${VERSION}" ] || die "desktop/package.json 版本没写进去"
  grep -Eq "^version = \"${VERSION//./\\.}\"$" "${SRC_TAURI}/Cargo.toml" || die "Cargo.toml 版本没写进去"
  ok "tauri.conf.json / Cargo.toml / desktop/package.json = ${VERSION}"
}

# ── 3. Node 运行时 ──────────────────────────────────────────
# 两份 Node：
#   NODE_HOME / NODE22    构建机上能原生跑的那份（pnpm、tsc、vite、node-gyp 都用它）
#   TNODE_HOME / TNODE    装进包里的那份（目标平台的官方 Node）；darwin-arm64 / linux-amd64 两者是同一份
#   RUN_NODE              在构建机上能跑的「目标平台 Node」：装生产依赖、校验原生模块、冒烟都用它，保证原生模块按目标平台选
#                         （darwin-amd64 = x64 Node 走 Rosetta；windows-amd64 跑不了，留空，相应检查改成静态检查）
NODE_HOME=""; NODE22=""; TNODE_HOME=""; TNODE=""; RUN_NODE=""
FETCHED_NODE_HOME=""
# fetch_node <平台>：下载（镜像优先，只认 lib.sh 写死的哈希）、与官方 SHASUMS256.txt 交叉核对、解压；结果放在 FETCHED_NODE_HOME
fetch_node() {
  local plat="$1" dist name ext sha dir tgz base got=0 home exe
  dist="$(node_dist "${plat}")" || die "lib.sh 里没有 ${plat} 的 Node 压缩包"
  name="$(awk '{print $1}' <<<"${dist}")"; ext="$(awk '{print $2}' <<<"${dist}")"; sha="$(awk '{print $3}' <<<"${dist}")"
  dir="${CACHE_DIR}/node"
  tgz="${dir}/${name}.${ext}"
  mkdir -p "${dir}"
  if [ ! -f "${tgz}" ] || [ "$(sha256_of "${tgz}")" != "${sha}" ]; then
    rm -f "${tgz}" "${tgz}.part"
    for base in ${NODE_DIST_MIRRORS}; do
      info "下载 ${base}/v${NODE_VERSION}/${name}.${ext}"
      if curl -fL --retry 3 --connect-timeout 15 --max-time 900 -sS -o "${tgz}.part" "${base}/v${NODE_VERSION}/${name}.${ext}"; then
        got=1; break
      fi
      warn "下载失败，换下一个源"
    done
    [ "${got}" = "1" ] || die "Node 运行时下载失败（NODE_DIST_MIRRORS=${NODE_DIST_MIRRORS}）"
    [ "$(sha256_of "${tgz}.part")" = "${sha}" ] || { rm -f "${tgz}.part"; die "Node 压缩包哈希对不上（被篡改或镜像出错）：${name}.${ext}"; }
    mv "${tgz}.part" "${tgz}"
    # 与官方 SHASUMS256.txt 交叉核对写死的哈希（连不上官网只警告：写死的哈希本来就取自它）
    local sums
    if sums="$(curl -fsSL --max-time 20 "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" 2>/dev/null)"; then
      grep -q "^${sha}  ${name}.${ext}$" <<<"${sums}" || die "官方 SHASUMS256.txt 里没有这个哈希——lib.sh 的 ${name} 哈希写错了？"
      ok "官方 SHASUMS256.txt 交叉核对通过"
    else
      warn "连不上 nodejs.org，跳过 SHASUMS256.txt 交叉核对（已按写死的哈希校验）"
    fi
  fi
  ok "${name}.${ext} sha256 = ${sha}"
  home="${dir}/${name}"
  case "${ext}" in zip) exe="${home}/node.exe" ;; *) exe="${home}/bin/node" ;; esac
  if [ ! -f "${exe}" ]; then
    rm -rf "${home}"
    case "${ext}" in
      tar.gz) tar -xzf "${tgz}" -C "${dir}" ;;
      tar.xz) tar -xJf "${tgz}" -C "${dir}" ;;
      zip) (cd "${dir}" && unzip -q -o "${tgz}") ;;
    esac
  fi
  [ -f "${exe}" ] || die "解压 ${name}.${ext} 后没有 ${exe#${dir}/}"
  FETCHED_NODE_HOME="${home}"
}

ensure_node() {
  step "Node 运行时 v${NODE_VERSION}"
  local host_plat
  # 构建机：macOS 目标在 Apple 芯片上构建；Linux / Windows 目标在 Linux 构建镜像（x86_64）里构建
  if [ "${IS_DARWIN}" = "1" ]; then host_plat="darwin-arm64"; else host_plat="linux-amd64"; fi
  fetch_node "${host_plat}"
  NODE_HOME="${FETCHED_NODE_HOME}"
  NODE22="${NODE_HOME}/bin/node"
  [ "$("${NODE22}" --version)" = "v${NODE_VERSION}" ] || die "解出来的 node 版本不对"
  if [ "${IS_DARWIN}" = "1" ] && grep -Eq '/opt/homebrew|/usr/local/' <<<"$(otool -L "${NODE22}")"; then
    die "node 动态链接了 Homebrew 的库，不能打进包"
  fi
  ok "${NODE22}（$(file -b "${NODE22}" | sed 's/Mach-O 64-bit //' | cut -c1-80)）"
  if [ "${host_plat}" = "${TARGET}" ]; then
    TNODE_HOME="${NODE_HOME}"; TNODE="${NODE22}"; RUN_NODE="${NODE22}"
    return 0
  fi
  info "目标平台的 Node（装进包里）：${TARGET}"
  fetch_node "${TARGET}"
  TNODE_HOME="${FETCHED_NODE_HOME}"
  case "${TARGET}" in
    darwin-amd64)
      TNODE="${TNODE_HOME}/bin/node"; RUN_NODE="${TNODE}"
      file -b "${TNODE}" | grep -q 'x86_64' || die "${TNODE} 不是 x86_64 可执行文件"
      [ "$(arch -x86_64 "${TNODE}" --version)" = "v${NODE_VERSION}" ] || die "x64 的 node 在 Rosetta 下跑不起来"
      grep -Eq '/opt/homebrew|/usr/local/' <<<"$(otool -L "${TNODE}")" && die "x64 node 动态链接了 Homebrew 的库"
      ok "${TNODE}（x86_64，Rosetta 下 $(arch -x86_64 "${TNODE}" --version)）" ;;
    windows-amd64)
      TNODE="${TNODE_HOME}/node.exe"; RUN_NODE=""
      file -b "${TNODE}" | grep -q 'PE32+ executable.*x86-64' || die "${TNODE} 不是 PE32+ x86-64：$(file -b "${TNODE}")"
      ok "${TNODE}（$(file -b "${TNODE}" | cut -c1-60)；构建机上跑不了，原生模块只做静态检查）" ;;
    *) die "ensure_node：没有处理 ${TARGET}" ;;
  esac
}

# pnpm / node-gyp / prebuild-install 统一用 node22：better-sqlite3 绑定 Node ABI，
# 用别的 node 跑安装脚本会装出错的 ABI（启动时报 NODE_MODULE_VERSION 不匹配）。
node22_env() {
  local s3_mirror
  export PATH="${NODE_HOME}/bin:${PATH}"
  export npm_config_nodedir="${NODE_HOME}"       # node-gyp 直接用压缩包里的头文件，不再联网下载
  # 预编译件的下载源：不设 = 走 npmmirror 镜像（见 README「随包依赖的下载源」）；
  # **显式设成空串 = 不覆盖**，用 better-sqlite3 自己声明的上游（GitHub Releases）
  s3_mirror="${BETTER_SQLITE3_MIRROR-https://npmmirror.com/mirrors/better-sqlite3}"
  [ -n "${s3_mirror}" ] && export npm_config_better_sqlite3_binary_host_mirror="${s3_mirror}"
  export SHARP_IGNORE_GLOBAL_LIBVIPS=1           # 不链接本机 Homebrew 的 libvips
  export ONNXRUNTIME_NODE_INSTALL=skip           # postinstall 只下 CUDA 等非捆绑 EP；CPU/CoreML 已随 npm 包
  export ONNXRUNTIME_NODE_INSTALL_CUDA=skip      # 同上，老版本（@huggingface/transformers 带的 1.20.1）认这个名字；Linux x64 上不设会去 GitHub 下 CUDA 包
  export CI=true                                 # tauri CLI 只认 true/false；pnpm 也认
  export COREPACK_ENABLE_STRICT=0
  [ "$(node --version)" = "v${NODE_VERSION}" ] || die "PATH 里的 node 不是 v${NODE_VERSION}"
}

# target_node_env：之后的 node / pnpm 换成目标平台的 Node（只用于 darwin-amd64：x64 Node 走 Rosetta）——
# pnpm 是 #!/usr/bin/env node 脚本，跟着 PATH 里的 node 跑，process.arch=x64，可选依赖与安装脚本（prebuild-install 等）
# 天然按 x64 选，原生模块校验 / 冒烟也在 x64 下真跑。tauri CLI 不受影响（build_shell 里显式换回构建机的 Node）。
target_node_env() {
  [ "${TNODE_HOME}" != "${NODE_HOME}" ] && [ -n "${RUN_NODE}" ] || return 0
  export PATH="${TNODE_HOME}/bin:${PATH}"
  export npm_config_nodedir="${TNODE_HOME}"
  [ "$(node -p 'process.arch')" = "x64" ] || die "切到目标平台 Node 后 process.arch 不是 x64"
  ok "生产依赖 / 校验 / 冒烟改用目标平台 Node：$(command -v node)（process.arch=$(node -p process.arch)）"
}

# run_in <目录> <日志名> <命令…>：输出进 stage/logs/<日志名>.log，失败时贴最后 40 行
run_in() {
  local dir="$1" log="${STAGE}/logs/$2.log"
  shift 2
  mkdir -p "${STAGE}/logs"
  if ! (cd "${dir}" && "$@") >"${log}" 2>&1; then
    tail -40 "${log}" | sed 's/^/    /' >&2
    warn "完整输出：${log}"
    return 1
  fi
  dim "  $(tail -1 "${log}" | cut -c1-120)（完整输出：${log}）"
}

# ── 4. payload ──────────────────────────────────────────────
SRC_COMMIT=""; SRC_DIRTY="false"
fetch_sources() {
  rm -rf "${SRC}"; mkdir -p "${SRC}"
  git -C "${REPO_ROOT}" rev-parse --git-dir >/dev/null 2>&1 || die "${REPO_ROOT} 不是 git 仓库"
  # CPM_SOURCE_COMMIT：源码不是本仓库检出时（流水线常把源码打成 tar 快照、里面没有 .git，
  # 容器里临时 git init 出来的提交没有意义）由调用方告知真实提交
  SRC_COMMIT="${CPM_SOURCE_COMMIT:-$(git -C "${REPO_ROOT}" rev-parse HEAD)}"
  local paths=("${BUILD_PATHS[@]}")
  git -C "${REPO_ROOT}" ls-files --error-unmatch .npmrc >/dev/null 2>&1 && paths+=(.npmrc)
  if [ "${FROM_WORKTREE}" = "1" ]; then
    info "从工作区拷贝源码（git ls-files -co --exclude-standard，含未提交改动）"
    [ -n "$(git -C "${REPO_ROOT}" status --porcelain -- "${paths[@]}")" ] && SRC_DIRTY="true"
    (cd "${REPO_ROOT}" && git ls-files -z -co --exclude-standard -- "${paths[@]}") \
      | python3 -c '
import os, sys
root = sys.argv[1]
names = [n for n in sys.stdin.buffer.read().split(b"\0") if n]
keep = [n for n in names if os.path.lexists(os.path.join(root.encode(), n))]
sys.stdout.buffer.write(b"\0".join(keep) + (b"\0" if keep else b""))
' "${REPO_ROOT}" \
      | (cd "${REPO_ROOT}" && tar -cf - --null -T -) | tar -xf - -C "${SRC}"
  else
    info "git archive HEAD（${SRC_COMMIT:0:12}，不含未提交改动与被忽略文件）"
    if [ -n "$(git -C "${REPO_ROOT}" status --porcelain -- "${paths[@]}")" ]; then
      warn "工作区有未提交改动，本次构建不包含它们（要包含请加 --from-worktree）"
    fi
    git -C "${REPO_ROOT}" archive --format=tar HEAD -- "${paths[@]}" | tar -xf - -C "${SRC}"
  fi
  # 密钥 / 运行期数据护栏：这些东西绝不能进包（data/harness.db 里有明文密钥）
  local leaked
  leaked="$(cd "${SRC}" && find . -path ./node_modules -prune -o \( -name '.env' -o -name '.env.*' -o -name '*.db' -o -name '*.db-wal' -o -name '*.db-shm' -o -path './data/*' -o -path './tools/dynamic/*' \) -print | head -20)"
  [ -z "${leaked}" ] || die "源码树里出现了不该进包的文件：
${leaked}"
  ok "源码就位：$(cd "${SRC}" && find . -type f | wc -l | tr -d ' ') 个文件"
}

verify_natives() { # verify_natives <含 packages/core 的根目录> <标签>
  local root="$1" label="$2"
  (cd "${root}/packages/core" && CPM_VERIFY_TARGET="${TARGET}" node - <<'JS'
const assert = require('node:assert');
const path = require('node:path');
const out = [];
const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec('create table t (x integer)');
db.prepare('insert into t values (?)').run(42);
assert.strictEqual(db.prepare('select x from t').get().x, 42);
out.push(`better-sqlite3 ok（ABI ${process.versions.modules}）`);
require('sqlite-vec').load(db);
out.push(`sqlite-vec ${db.prepare('select vec_version() v').get().v}`);
const fts = db.prepare("select sqlite_compileoption_used('ENABLE_FTS5') f").get().f;
assert.strictEqual(fts, 1, 'better-sqlite3 未启用 FTS5');
out.push('FTS5 ok');
db.close();
const jieba = require('@node-rs/jieba');
assert.ok(jieba.Jieba || jieba.cut, '@node-rs/jieba 导出不对');
out.push('@node-rs/jieba ok');
if (process.env.CPM_VERIFY_TARGET === 'darwin-amd64') {
  // core 直接依赖的 onnxruntime-node 1.29（人脸识别）不再提供 macOS x64 预编译件 → Intel Mac 上人脸识别不可用（face-engine 加载失败会降级）；
  // 本机 Embedding 走 @huggingface/transformers 自带的那份（1.20.1，有 darwin/x64）——校验它
  const tf = require.resolve('@huggingface/transformers');
  const ortDir = path.dirname(require.resolve('onnxruntime-node/package.json', { paths: [path.dirname(tf)] }));
  const ort = require(ortDir);
  assert.ok(ort.InferenceSession, 'transformers 的 onnxruntime-node 缺 InferenceSession');
  out.push(`onnxruntime-node ok（transformers 的 ${require(path.join(ortDir, 'package.json')).version}；core 的版本无 macOS x64 件，人脸识别不可用）`);
} else {
  const ort = require('onnxruntime-node');
  assert.ok(ort.InferenceSession, 'onnxruntime-node 缺 InferenceSession');
  out.push(`onnxruntime-node ok`);
}
const sharp = require('sharp');
out.push(`sharp ok（libvips ${sharp.versions.vips}）`);
const sherpa = require('sherpa-onnx-node');
assert.ok(sherpa.KeywordSpotter || Object.keys(sherpa).length > 0, 'sherpa-onnx-node 导出为空');
// 本机语音转写（plugins/asr）用离线识别：KeywordSpotter 之外 OfflineRecognizer / Vad 也得在（同一个 native addon）
assert.strictEqual(typeof sherpa.OfflineRecognizer, 'function', 'sherpa-onnx-node 缺 OfflineRecognizer（本机语音转写要用）');
assert.strictEqual(typeof sherpa.Vad, 'function', 'sherpa-onnx-node 缺 Vad');
out.push('sherpa-onnx-node ok（KWS + 离线识别）');
console.log(out.join(' · '));
JS
  ) || return 1
  ok "原生模块（${label}，node $(node --version)）全部可用"
}

# ── 4a'. Windows 的生产依赖（在 Linux 构建镜像里交叉装） ─────────────
# Windows 的 payload 不能有软链（安装器会把软链解引用；普通用户在 Windows 上也建不了软链），所以：
#   - pnpm node-linker=hoisted（扁平 node_modules，没有 .pnpm 软链森林）；
#   - 可选依赖按 win32/x64 选（supportedArchitectures）：sharp / sherpa-onnx / jieba / sqlite-vec 的 Windows 预编译包；
#   - --ignore-scripts：安装脚本会按构建机（Linux）去下 / 编原生模块，不能跑；better-sqlite3 的 Windows 绑定用
#     prebuild-install --platform win32 --arch x64 显式拉取（镜像 npm_config_better_sqlite3_binary_host_mirror）；
#   - 工作区包（@cpmo/core 等）hoisted 下仍是软链：换成实体目录（只有 package.json + dist，体积很小）；.bin 目录整个删掉。
install_prod_windows() {
  cat >>"${PAYLOAD}/pnpm-workspace.yaml" <<'YAML'

# ── desktop/scripts/build.sh 追加（windows-amd64 的 payload）：扁平 node_modules、按 win32/x64 选可选依赖 ──
nodeLinker: hoisted
supportedArchitectures:
  os: [win32]
  cpu: [x64]
YAML
  run_in "${PAYLOAD}" pnpm-install-prod pnpm install --prod --frozen-lockfile --filter '!@cpmo/admin-web' \
      --config.confirmModulesPurge=false --prefer-offline --ignore-scripts || die "生产依赖安装失败（windows-amd64）"
  rm -f "${PAYLOAD}/pnpm-lock.yaml"
  local bs="${PAYLOAD}/node_modules/better-sqlite3" pbi="${PAYLOAD}/node_modules/prebuild-install/bin.js"
  [ -d "${bs}" ] || die "生产依赖里没有 node_modules/better-sqlite3（hoisted 布局不对？）"
  [ -f "${pbi}" ] || die "生产依赖里没有 node_modules/prebuild-install（better-sqlite3 的依赖）"
  run_in "${bs}" prebuild-win32 "${NODE22}" "${pbi}" --platform=win32 --arch=x64 --runtime=node --target="${NODE_VERSION}" --verbose \
    || die "better-sqlite3 的 Windows 预编译绑定下载失败（日志 ${STAGE}/logs/prebuild-win32.log）"
  # 工作区包的软链 → 实体目录；.bin（全是软链）删掉；最后再按收敛循环清掉嵌套软链
  python3 - "${PAYLOAD}" <<'PYW' || die "payload 里的软链处理失败"
import os, shutil, sys
root = os.path.realpath(sys.argv[1])
pk = os.path.join(root, "packages") + os.sep
fixed, removed = [], 0
# 1) 指向 packages/<包> 的软链（工作区依赖）→ 实体目录。
#    copytree(symlinks=False) 很关键：工作区包自己的 node_modules 里还可能有嵌套工作区软链，
#    只复制第一层会留下「packages/admin-server/node_modules/@cpmo/core/node_modules/@cpmo/protocol」这一类残留。
for _ in range(8):
    changed = False
    for dirpath, dirnames, filenames in os.walk(root):
        for name in list(dirnames) + filenames:
            p = os.path.join(dirpath, name)
            if not os.path.islink(p):
                continue
            real = os.path.realpath(p)
            if real.startswith(pk) and os.path.isdir(real) and os.path.basename(dirpath) != ".bin":
                os.unlink(p)
                shutil.copytree(real, p, symlinks=False)
                fixed.append(os.path.relpath(p, root) + " <- " + os.path.relpath(real, root))
                if name in dirnames:
                    dirnames.remove(name)
                changed = True
    if not changed:
        break
else:
    raise SystemExit("工作区包软链实体化超过 8 轮，可能存在循环")
# 2) .bin 目录（命令行入口，运行期用不到，全是软链）整个删掉
for d, dirnames, _ in os.walk(root):
    if ".bin" in dirnames:
        target = os.path.join(d, ".bin")
        if os.path.islink(target):
            os.unlink(target)
        else:
            shutil.rmtree(target)
        dirnames.remove(".bin"); removed += 1
# 3) 还剩软链就是失败
bad = []
for dirpath, dirnames, filenames in os.walk(root):
    for name in dirnames + filenames:
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            bad.append("%s -> %s" % (os.path.relpath(p, root), os.readlink(p)))
for f in fixed:
    print("  工作区包实体化：" + f)
print("  删掉 .bin 目录 %d 个" % removed)
if bad:
    print("\n".join(bad[:30]))
    sys.exit("还有 %d 个软链（Windows payload 不能有软链）" % len(bad))
print("  payload 里没有软链")
PYW
  # 原生模块的静态核对放在瘦身之后（现在 onnxruntime-node 还带着全平台的绑定）
}

# verify_natives_static <payload 根> <标签>：Windows 的原生模块在构建机上跑不了，只核对「该有的文件都在、都是 PE32+ x86-64」
verify_natives_static() {
  python3 - "$1" <<'PYV' || die "$2：Windows 原生模块不全或架构不对"
import glob, os, struct, sys
root = sys.argv[1]
nm = os.path.join(root, "node_modules")
def pe_machine(path):
    with open(path, "rb") as f:
        head = f.read(4096)
    if head[:2] != b"MZ":
        return None
    off = struct.unpack_from("<I", head, 0x3C)[0]
    if head[off:off + 4] != b"PE\0\0":
        return None
    return struct.unpack_from("<H", head, off + 4)[0]
need = {
    "better-sqlite3": "better-sqlite3/build/Release/better_sqlite3.node",
    "sqlite-vec": "sqlite-vec-windows-x64/vec0.dll",
    "@node-rs/jieba": "@node-rs/jieba-win32-x64-msvc/*.node",
    "onnxruntime-node": "onnxruntime-node/bin/napi-v*/win32/x64/onnxruntime_binding.node",
    "sharp": "@img/sharp-win32-x64/lib/*.node",
    "sherpa-onnx-node": "sherpa-onnx-win-x64/*.node",
}
bad = []
for mod, pat in need.items():
    hits = glob.glob(os.path.join(nm, pat)) + glob.glob(os.path.join(nm, "*", "node_modules", pat)) + glob.glob(os.path.join(nm, "@*", "*", "node_modules", pat))
    if not hits:
        bad.append("%s：找不到 %s" % (mod, pat)); continue
    for h in hits:
        m = pe_machine(h)
        if m != 0x8664:
            bad.append("%s：%s 不是 PE32+ x86-64（machine=%s）" % (mod, os.path.relpath(h, root), hex(m) if m else "不是 PE"))
n = 0
for dirpath, _d, files in os.walk(root):
    for f in files:
        if f.endswith(".node"):
            n += 1
            p = os.path.join(dirpath, f)
            m = pe_machine(p)
            if m != 0x8664:
                bad.append("%s 不是 PE32+ x86-64" % os.path.relpath(p, root))
if bad:
    print("\n".join("    " + b for b in bad[:30]))
    sys.exit(1)
print("  %d 个 .node 全部是 PE32+ x86-64；%s 齐全" % (n, "、".join(need)))
PYV
  ok "原生模块（$2，静态检查：Windows 上才跑得起来）"
}

build_payload() {
  step "payload：源码"
  fetch_sources
  node22_env

  step "payload：pnpm install（构建依赖）"
  run_in "${SRC}" pnpm-install pnpm install --frozen-lockfile --config.confirmModulesPurge=false || die "pnpm install 失败"

  step "payload：构建 protocol / core / admin-server / admin-web / coding-web"
  local p
  for p in @cpmo/protocol @cpmo/core @cpmo/admin-server @cpmo/admin-web @cpmo/coding-web; do
    info "pnpm --filter ${p} run build"
    run_in "${SRC}" "build-${p#@cpmo/}" pnpm --filter "${p}" run build || die "${p} 构建失败"
  done
  [ -f "${SRC}/apps/admin-web/dist/index.html" ] || die "admin-web 没有产出 dist/index.html"
  [ -f "${SRC}/apps/coding-web/dist/index.html" ] || die "coding-web 没有产出 dist/index.html"

  step "payload：生产依赖"
  rm -rf "${PAYLOAD}"; mkdir -p "${PAYLOAD}"
  cp "${SRC}/package.json" "${SRC}/pnpm-workspace.yaml" "${SRC}/pnpm-lock.yaml" "${PAYLOAD}/"
  [ -f "${SRC}/.npmrc" ] && cp "${SRC}/.npmrc" "${PAYLOAD}/"
  for p in "${PAYLOAD_PACKAGES[@]}"; do
    mkdir -p "${PAYLOAD}/${p}"
    cp "${SRC}/${p}/package.json" "${PAYLOAD}/${p}/"
    copy_tree "${SRC}/${p}/dist" "${PAYLOAD}/${p}/dist"
  done
  mkdir -p "${PAYLOAD}/apps/admin-web"
  cp "${SRC}/apps/admin-web/package.json" "${PAYLOAD}/apps/admin-web/"
  copy_tree "${SRC}/apps/admin-web/dist" "${PAYLOAD}/apps/admin-web/dist"
  # Coding 前台（本机服务挂在 /coding-front/，admin-server defaultCodingWebDist = admin-web dist 的兄弟目录）：只要 dist，
  # 不放 package.json——工作区 apps/* 里没有 package.json 的目录 pnpm 不当成包，生产依赖安装不用再排除它
  mkdir -p "${PAYLOAD}/apps/coding-web"
  copy_tree "${SRC}/apps/coding-web/dist" "${PAYLOAD}/apps/coding-web/dist"
  if [ "${TARGET}" = "windows-amd64" ]; then
    install_prod_windows
  else
    target_node_env
    # 干净目录里只装生产依赖：admin-web 只要 dist，它的依赖（React/antd/vite…）一个都不进包
    run_in "${PAYLOAD}" pnpm-install-prod pnpm install --prod --frozen-lockfile --filter '!@cpmo/admin-web' \
        --config.confirmModulesPurge=false --prefer-offline || die "生产依赖安装失败"
    rm -f "${PAYLOAD}/pnpm-lock.yaml"
    if ! verify_natives "${PAYLOAD}" "生产依赖"; then
      warn "原生模块校验失败，按 node22 重建 better-sqlite3 后重试"
      run_in "${PAYLOAD}" pnpm-rebuild pnpm rebuild better-sqlite3 || die "pnpm rebuild better-sqlite3 失败"
      verify_natives "${PAYLOAD}" "生产依赖（重建后）" || die "原生模块仍不可用"
    fi
  fi

  step "payload：瘦身"
  local size_before
  size_before="$(du -sk "${PAYLOAD}" | awk '{print $1}')"
  prune_payload
  if [ "${TARGET}" = "windows-amd64" ]; then
    verify_natives_static "${PAYLOAD}" "瘦身后"
  else
    verify_natives "${PAYLOAD}" "瘦身后" || die "瘦身把运行时要用的东西删掉了"
  fi

  step "payload：内置 Python（runtime/python）"
  bundle_python
  step "payload：npm / npx（runtime/npm、runtime/bin）"
  bundle_npm
  write_runtime_bin
  step "payload：唤醒词 + VAD 模型（models/）"
  bundle_models

  step "payload：校验"
  check_symlinks
  verify_runtime "${PAYLOAD}" "payload"
  payload_report "${size_before}"
  python3 - "${STAMP}" "${SRC_COMMIT}" "${SRC_DIRTY}" "${FROM_WORKTREE}" "${PY_SOURCE}" "${NPM_VERSION}" "${MODELS_BUNDLED}" <<'PY'
import json, sys, datetime
path, commit, dirty, wt, python, npm, models = sys.argv[1:8]
json.dump({"commit": commit, "dirty": dirty == "true", "fromWorktree": wt == "1",
           "builtAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
           "python": python, "npm": npm, "models": models.split()},
          open(path, "w"), ensure_ascii=False, indent=2)
PY
}

# ── 4b. 随包依赖：Python / npm / 模型（进 payload，随签名 / 公证走；固定版本与哈希在 lib.sh） ─────
# fetch_pinned <输出文件> <sha256> <URL…>：按顺序试各个源，只认这个哈希；成功返回 0（文件已就位）
fetch_pinned() {
  local out="$1" sha="$2" url
  shift 2
  if [ -f "${out}" ] && [ "$(sha256_of "${out}")" = "${sha}" ]; then return 0; fi
  rm -f "${out}" "${out}.part"
  mkdir -p "$(dirname "${out}")"
  for url in "$@"; do
    info "下载 ${url}"
    if curl -fL --retry 2 --connect-timeout 15 --max-time 900 -sS -o "${out}.part" "${url}"; then
      if [ "$(sha256_of "${out}.part")" = "${sha}" ]; then
        mv "${out}.part" "${out}"
        return 0
      fi
      warn "哈希对不上（镜像出错或被篡改），换下一个源"
    else
      warn "下载失败，换下一个源"
    fi
    rm -f "${out}.part"
  done
  return 1
}

PY_SRC=""; PY_SOURCE=""
# ensure_python：备好 python-build-standalone 的 python/ 目录（PY_SRC）。
# 固定的压缩包：镜像 → GitHub，只认 lib.sh 里写死的哈希，并与该发布的 SHA256SUMS 交叉核对；
# 都下不来且本机有 uv 时，用 uv 兜底（uv 按它自带的清单校验哈希，但构建号跟 uv 走——只适合本机自测，正式包等镜像恢复重打）。
ensure_python() {
  local dir="${CACHE_DIR}/python" tgz base urls=() sums=""
  tgz="${dir}/${PY_TARBALL}"
  for base in ${PY_DIST_MIRRORS}; do urls+=("${base}/${PY_BUILD_TAG}/${PY_TARBALL}"); done
  local fresh=1
  [ -f "${tgz}" ] && [ "$(sha256_of "${tgz}")" = "${PY_TARBALL_SHA256}" ] && fresh=0
  if fetch_pinned "${tgz}" "${PY_TARBALL_SHA256}" "${urls[@]}"; then
    if [ "${fresh}" = "1" ]; then
      for base in ${PY_DIST_MIRRORS}; do
        sums="$(curl -fsSL --connect-timeout 10 --max-time 60 "${base}/${PY_BUILD_TAG}/SHA256SUMS" 2>/dev/null)" && break
      done
      if [ -n "${sums}" ]; then
        grep -qF "${PY_TARBALL_SHA256}  ${PY_TARBALL}" <<<"${sums}" \
          || die "发布 ${PY_BUILD_TAG} 的 SHA256SUMS 里没有这个哈希——lib.sh 的 PY_TARBALL_SHA256 写错了？"
        ok "与 ${PY_BUILD_TAG}/SHA256SUMS 交叉核对通过"
      else
        warn "取不到 SHA256SUMS，跳过交叉核对（已按写死的哈希校验）"
      fi
    fi
    rm -rf "${STAGE}/python-src"; mkdir -p "${STAGE}/python-src"
    tar -xzf "${tgz}" -C "${STAGE}/python-src" || die "解压 ${PY_TARBALL} 失败"
    PY_SRC="${STAGE}/python-src/python"
    PY_SOURCE="python-build-standalone ${PY_VERSION}+${PY_BUILD_TAG}"
    ok "${PY_TARBALL}（sha256 ${PY_TARBALL_SHA256:0:16}…）"
    return 0
  fi
  [ "${TARGET}" = "darwin-arm64" ] || die "内置 Python（${PY_TARBALL}）下载失败（PY_DIST_MIRRORS=${PY_DIST_MIRRORS}）"
  command -v uv >/dev/null 2>&1 || die "内置 Python 下载失败（PY_DIST_MIRRORS=${PY_DIST_MIRRORS}），本机也没有 uv 可兜底"
  warn "各个下载源都失败，改用 uv 安装 cpython-${PY_VERSION}（构建号跟 uv 走，未必是 ${PY_BUILD_TAG}；正式包请等镜像恢复后重打）"
  rm -rf "${STAGE}/python-src"; mkdir -p "${STAGE}/python-src"
  run_in "${STAGE}" uv-python uv python install --no-config --no-bin --install-dir "${STAGE}/python-src" \
    "cpython-${PY_VERSION}-macos-aarch64-none" || die "uv python install 也失败了"
  PY_SRC="${STAGE}/python-src/cpython-${PY_VERSION}-macos-aarch64-none"
  [ -x "${PY_SRC}/bin/python${PY_MINOR}" ] || die "uv 装出来的目录里没有 bin/python${PY_MINOR}：${STAGE}/python-src"
  PY_SOURCE="uv $(uv --version | awk '{print $2}') 安装的 cpython-${PY_VERSION}（未固定构建号，只能自测）"
}

bundle_python() {
  ensure_python
  if [ "${TARGET_OS}" = "windows" ]; then bundle_python_windows; return 0; fi
  local py="${PAYLOAD}/runtime/python" stdlib before after links
  stdlib="${py}/lib/python${PY_MINOR}"
  rm -rf "${py}"; mkdir -p "${PAYLOAD}/runtime"
  copy_tree "${PY_SRC}" "${py}"
  rm -rf "${STAGE}/python-src"
  [ -d "${stdlib}" ] && [ -x "${py}/bin/python${PY_MINOR}" ] || die "Python 目录结构不对（没有 bin/python${PY_MINOR} 或 lib/python${PY_MINOR}）"
  before="$(du -sk "${py}" | awk '{print $1}')"
  if [ "${IS_DARWIN}" = "1" ]; then
    links="$(otool -L "${py}/bin/python${PY_MINOR}")"
    # python-build-standalone 的解释器静态链接 libpython：确认后才能删 lib/libpython*.dylib（17 MB，只给嵌入用）
    ! grep -q 'libpython' <<<"${links}" || die "bin/python${PY_MINOR} 动态链接了 libpython——构建方式变了，先别删 lib/libpython*.dylib"
    ! grep -Eq '/opt/homebrew|/usr/local/|/install/' <<<"${links}" || die "python 链接了系统以外的库：${links}"
    rm -f "${py}/lib/libpython${PY_MINOR}.dylib"
  else
    # Linux：解释器若动态链接 libpython（经 $ORIGIN/../lib），libpython*.so 必须留着
    links="$(readelf -d "${py}/bin/python${PY_MINOR}" 2>/dev/null | grep -E 'NEEDED|RPATH|RUNPATH' || true)"
    if grep -q 'libpython' <<<"${links}"; then
      dim "  bin/python${PY_MINOR} 动态链接 libpython：保留 lib/libpython${PY_MINOR}.so*"
    else
      rm -f "${py}/lib/libpython${PY_MINOR}"*.so*
    fi
  fi
  # 裁剪：GUI（tkinter / IDLE / turtle 与 Tcl/Tk）、测试、头文件与构建配置、安装器
  # （pip / ensurepip 往 .app 里装包会破坏签名；要装包请用户自己装 Python 或建 venv）
  rm -rf "${py}/include" "${py}/share" "${py}/lib/pkgconfig" \
    "${py}/lib/"itcl* "${py}/lib/"tcl* "${py}/lib/"tk* "${py}/lib/"thread* "${py}/lib/"libtcl* "${py}/lib/"libtk*
  rm -rf "${stdlib}/idlelib" "${stdlib}/tkinter" "${stdlib}/turtledemo" "${stdlib}/turtle.py" "${stdlib}/test" \
    "${stdlib}/ensurepip" "${stdlib}/lib2to3" "${stdlib}/pydoc_data" "${stdlib}/config-${PY_MINOR}-"* \
    "${stdlib}/site-packages/pip" "${stdlib}/site-packages/"pip-*.dist-info "${stdlib}/lib-dynload/"_tkinter*
  find "${py}/bin" -mindepth 1 -maxdepth 1 ! -name "python${PY_MINOR}" ! -name python3 -exec rm -rf {} +
  [ -L "${py}/bin/python3" ] || ln -sf "python${PY_MINOR}" "${py}/bin/python3"
  find "${py}" -name __pycache__ -type d -prune -exec rm -rf {} +
  find "${py}" -name '.DS_Store' -delete
  install_py_wheels "${stdlib}/site-packages"
  # 预编译 stdlib 与随包 wheel：unchecked-hash 的 .pyc 永远不回头比对源码（mtime 变了也不重写），
  # 运行期 Python 不会尝试往带签名的 .app 里写字节码缓存（calculate 以 -I 运行，PYTHONDONTWRITEBYTECODE 对它无效）。
  # -B：compileall 自己启动时 import 的几十个模块不许先写出 timestamp 版 .pyc（否则 compileall 当它们已是最新而跳过）；
  # -f：已有的 .pyc 一律按 unchecked-hash 重写
  run_in "${py}" py-compileall "${py}/bin/python3" -I -B -m compileall -f -q -j 0 -o 0 --invalidation-mode unchecked-hash "${stdlib}" \
    || die "compileall 失败"
  verify_pyc "${py}/bin/python3" "${stdlib}"
  after="$(du -sk "${py}" | awk '{print $1}')"
  ok "runtime/python：$(human_size $((before * 1024))) → $(human_size $((after * 1024)))（${PY_SOURCE}）"
}

# Windows：python-build-standalone 的 Windows 布局（python.exe、Lib\、DLLs\，没有 bin/）。
# python.exe 在构建机上跑不了：预编译改用同一版本 CPython 的 Linux 构建（字节码与平台无关，magic 只认 3.12）。
HOST_PY=""
bundle_python_windows() {
  local py="${PAYLOAD}/runtime/python" stdlib="${PAYLOAD}/runtime/python/Lib" before after hp hsha htgz
  rm -rf "${py}"; mkdir -p "${PAYLOAD}/runtime"
  copy_tree "${PY_SRC}" "${py}"
  rm -rf "${STAGE}/python-src"
  [ -f "${py}/python.exe" ] && [ -d "${stdlib}" ] || die "Windows Python 目录结构不对（没有 python.exe 或 Lib/）"
  file -b "${py}/python.exe" | grep -q 'PE32+ executable.*x86-64' || die "python.exe 不是 PE32+ x86-64"
  before="$(du -sk "${py}" | awk '{print $1}')"
  rm -rf "${py}/include" "${py}/libs" "${py}/Scripts" "${py}/tcl" \
    "${stdlib}/idlelib" "${stdlib}/tkinter" "${stdlib}/turtledemo" "${stdlib}/turtle.py" "${stdlib}/test" \
    "${stdlib}/ensurepip" "${stdlib}/lib2to3" "${stdlib}/pydoc_data" \
    "${stdlib}/site-packages/pip" "${stdlib}/site-packages/"pip-*.dist-info \
    "${py}/DLLs/_tkinter.pyd" "${py}/DLLs/"tcl*.dll "${py}/DLLs/"tk*.dll
  find "${py}" -name __pycache__ -type d -prune -exec rm -rf {} +
  install_py_wheels "${stdlib}/site-packages"
  # 构建机能跑的同版本解释器（固定的 linux-amd64 压缩包，哈希见 lib.sh py_dist）
  hp="$(py_dist linux-amd64)"
  htgz="${CACHE_DIR}/python/cpython-${PY_VERSION}+${PY_BUILD_TAG}-${hp%% *}-install_only_stripped.tar.gz"
  hsha="${hp##* }"
  local urls=() base
  for base in ${PY_DIST_MIRRORS}; do urls+=("${base}/${PY_BUILD_TAG}/$(basename "${htgz}")"); done
  fetch_pinned "${htgz}" "${hsha}" "${urls[@]}" || die "下载预编译用的 Linux Python 失败"
  rm -rf "${STAGE}/python-host"; mkdir -p "${STAGE}/python-host"
  tar -xzf "${htgz}" -C "${STAGE}/python-host"
  HOST_PY="${STAGE}/python-host/python/bin/python${PY_MINOR}"
  [ "$("${HOST_PY}" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')" = "${PY_VERSION}" ] || die "预编译用的 Python 版本不是 ${PY_VERSION}"
  run_in "${py}" py-compileall "${HOST_PY}" -I -B -m compileall -f -q -j 0 -o 0 --invalidation-mode unchecked-hash "${stdlib}" \
    || die "compileall 失败"
  verify_pyc "${HOST_PY}" "${stdlib}"
  after="$(du -sk "${py}" | awk '{print $1}')"
  ok "runtime/python（Windows）：$(human_size $((before * 1024))) → $(human_size $((after * 1024)))（${PY_SOURCE}；用 Linux 同版本解释器预编译）"
}

# install_py_wheels <site-packages>：固定版本的纯 Python wheel 直接解进 site-packages（wheel 就是按 site-packages 布局的 zip）
install_py_wheels() {
  local sp="$1" entry rel sha name whl base urls wheels=("${PY_WHEELS[@]}")
  [ "${IS_DARWIN}" = "1" ] || wheels+=("${PY_WHEELS_PORTABLE[@]}")
  for entry in "${wheels[@]}"; do
    rel="${entry%% *}"; sha="${entry##* }"; name="${rel##*/}"
    whl="${CACHE_DIR}/python/wheels/${name}"
    urls=()
    for base in ${PYPI_MIRRORS}; do urls+=("${base}/${rel}"); done
    fetch_pinned "${whl}" "${sha}" "${urls[@]}" || die "下载 ${name} 失败（PYPI_MIRRORS=${PYPI_MIRRORS}）"
    /usr/bin/unzip -q -o "${whl}" -d "${sp}" || die "解压 ${name} 失败"
    ok "${name}（sha256 ${sha:0:16}…）"
  done
}

# verify_pyc <python 可执行文件> <stdlib 目录>：每个 .py 都要有 unchecked-hash 的 .pyc，否则运行期会有 Python 试着往 .app 里写缓存
verify_pyc() {
  "$1" -I -B - "$2" <<'PY' || die "预编译不完整"
import importlib.util, os, sys
root, bad, n = sys.argv[1], [], 0
for d, dirs, files in os.walk(root):
    dirs[:] = [x for x in dirs if x != "__pycache__"]
    for f in files:
        if not f.endswith(".py"):
            continue
        n += 1
        src = os.path.join(d, f)
        try:
            with open(importlib.util.cache_from_source(src), "rb") as fh:
                flags = int.from_bytes(fh.read(8)[4:8], "little")
        except OSError:
            bad.append("缺 .pyc：" + os.path.relpath(src, root))
            continue
        if flags != 0b01:  # PEP 552：bit0=按哈希校验，bit1=运行时比对源码；unchecked-hash 只置 bit0
            bad.append("不是 unchecked-hash（flags=%d）：%s" % (flags, os.path.relpath(src, root)))
if bad:
    print("\n".join("    " + b for b in bad[:20]))
    sys.exit("%d/%d 个 .py 没有可用的预编译字节码" % (len(bad), n))
print("  %d 个 .py 均有 unchecked-hash 的 .pyc" % n)
PY
}

NPM_VERSION=""
bundle_npm() {
  local npm="${PAYLOAD}/runtime/npm" src="${TNODE_HOME}/lib/node_modules/npm"
  [ "${TARGET_OS}" = "windows" ] && src="${TNODE_HOME}/node_modules/npm"   # Windows 的 zip 里 npm 在 node_modules/npm
  [ -f "${src}/bin/npx-cli.js" ] || die "Node 压缩包里没有 npm（${src#${TNODE_HOME}/}）"
  rm -rf "${npm}"; mkdir -p "${PAYLOAD}/runtime"
  copy_tree "${src}" "${npm}"
  # 文档 / man 页（npm help 用，~2.5 MB）与 Windows 启动脚本不要
  rm -rf "${npm}/docs" "${npm}/man"
  find "${npm}" -type f \( -name '*.cmd' -o -name '*.ps1' \) -delete
  NPM_VERSION="$(json_get "${npm}/package.json" 'd["version"]')"
  ok "runtime/npm：npm ${NPM_VERSION}（取自 node-v${NODE_VERSION} 压缩包，$(du -sh "${npm}" | awk '{print $1}')）"
}

# runtime/bin/node 软链的目标（相对 runtime/bin）：macOS 往上 4 级是 .app/Contents，Linux 往上 4 级是安装根
node_link_target() {
  if [ "${IS_DARWIN}" = "1" ]; then echo "../../../../MacOS/${NODE_BINARY}"; else echo "../../../../${NODE_BINARY}"; fi
}

# runtime/bin：sidecar 追加到 PATH 末尾的兜底命令（用户自己装了 node / python 时优先用用户的）
write_runtime_bin() {
  local bin="${PAYLOAD}/runtime/bin"
  rm -rf "${bin}"; mkdir -p "${bin}"
  if [ "${TARGET_OS}" = "windows" ]; then write_runtime_bin_windows "${bin}"; return 0; fi
  # node：相对软链到壳旁边的 cpm-node（macOS：Resources/app/runtime/bin 往上 4 级是 Contents；Linux：往上 4 级是安装根）。
  # 在 stage 里是断的，组装后才通
  ln -s "$(node_link_target)" "${bin}/node"
  write_npm_wrapper "${bin}/npm" npm-cli.js
  write_npm_wrapper "${bin}/npx" npx-cli.js
  write_python_wrapper "${bin}/python3"
  chmod 755 "${bin}/npm" "${bin}/npx" "${bin}/python3"
  ok "runtime/bin：node → $(node_link_target)、npm、npx、python3"
}

# Windows：没有软链，全是 .cmd 包装（%~dp0 = runtime\bin\，往上 4 级是安装根，cpm-node.exe 在那里）。
# .cmd 只用 ASCII：cmd.exe 按系统代码页（中文系统是 GBK）读批处理，UTF-8 中文注释可能把下一行吃掉。
write_runtime_bin_windows() {
  local bin="$1" f
  # npm 生成的 .cmd 会通过 PATH 调用 "node"。带引号的裸命令名会让顶层 %~dp0 指向当前目录，
  # 在子程序里取到的才是脚本目录。只 CALL 取目录的标签，避免对用户参数 %* 做二次展开。
  local -a node_prelude=(
    'setlocal EnableExtensions DisableDelayedExpansion'
    'goto :start'
    ':find_bin'
    'set "_CPM_BIN=%~dp0"'
    'exit /b 0'
    ':start'
    'call :find_bin'
  )
  {
    printf '@echo off\r\n'
    printf 'rem CPM-o Desktop bundled node (Node %s). Generated by desktop/scripts/build.sh, do not edit.\r\n' "${NODE_VERSION}"
    printf '%s\r\n' "${node_prelude[@]}"
    printf '"%%_CPM_BIN%%..\\..\\..\\..\\%s.exe" %%*\r\n' "${NODE_BINARY}"
    printf 'exit /b %%ERRORLEVEL%%\r\n'
  } >"${bin}/node.cmd"
  for f in npm npx; do
    {
      printf '@echo off\r\n'
      printf 'rem CPM-o Desktop bundled %s (Node %s + npm %s). Generated by desktop/scripts/build.sh, do not edit.\r\n' "${f}" "${NODE_VERSION}" "${NPM_VERSION}"
      printf 'rem The sidecar appends runtime\\bin to the END of PATH: a user-installed node / npm wins.\r\n'
      printf '%s\r\n' "${node_prelude[@]}"
      printf 'rem Packages with #!node shims must find node: append this directory to PATH.\r\n'
      printf 'set "PATH=%%PATH%%;%%_CPM_BIN%%"\r\n'
      # 随包 npm 的兜底 registry：只有构建方给了 CPM_BUNDLED_NPM_REGISTRY 才写这一段，
      # 否则什么都不写 = 用 npm 自己的默认源（别把用户的包安装悄悄导去某个镜像）
      if [ -n "${CPM_BUNDLED_NPM_REGISTRY:-}" ]; then
        printf 'rem No registry configured (env or user .npmrc): fall back to the registry chosen at build time.\r\n'
        printf 'if not defined NPM_CONFIG_REGISTRY (\r\n'
        printf '  findstr /r /i /c:"^ *registry *=" "%%USERPROFILE%%\\.npmrc" >nul 2>&1 || set "NPM_CONFIG_REGISTRY=%s"\r\n' "${CPM_BUNDLED_NPM_REGISTRY}"
        printf ')\r\n'
      fi
      printf 'if not defined NPM_CONFIG_UPDATE_NOTIFIER set "NPM_CONFIG_UPDATE_NOTIFIER=false"\r\n'
      printf '"%%_CPM_BIN%%..\\..\\..\\..\\%s.exe" "%%_CPM_BIN%%..\\npm\\bin\\%s-cli.js" %%*\r\n' "${NODE_BINARY}" "${f}"
      printf 'exit /b %%ERRORLEVEL%%\r\n'
    } >"${bin}/${f}.cmd"
  done
  for f in python3 python; do
    {
      printf '@echo off\r\n'
      printf 'rem CPM-o Desktop bundled Python (%s, stdlib precompiled). Generated by desktop/scripts/build.sh, do not edit.\r\n' "${PY_SOURCE}"
      printf 'setlocal\r\n'
      printf 'set "PYTHONNOUSERSITE=1"\r\n'
      printf 'set "PYTHONDONTWRITEBYTECODE=1"\r\n'
      printf '"%%~dp0..\\python\\python.exe" %%*\r\n'
      printf 'exit /b %%ERRORLEVEL%%\r\n'
    } >"${bin}/${f}.cmd"
  done
  ok "runtime\\bin：node.cmd → ..\\..\\..\\..\\${NODE_BINARY}.exe、npm.cmd、npx.cmd、python3.cmd、python.cmd"
}

# 两个包装脚本共用的开头：解析自身真实位置（可能经软链调用）
RUNTIME_WRAPPER_PRELUDE='self="$0"
while [ -L "${self}" ]; do
  link="$(readlink "${self}")"
  case "${link}" in /*) self="${link}" ;; *) self="$(dirname "${self}")/${link}" ;; esac
done
bin="$(cd "$(dirname "${self}")" && pwd -P)" || exit 1
runtime="$(dirname "${bin}")"'

write_npm_wrapper() { # write_npm_wrapper <输出文件> <npm-cli.js|npx-cli.js>
  local name
  name="$(basename "$1")"
  {
    printf '#!/bin/sh\n'
    printf '# CPM-o Desktop 内置 %s（随包 Node %s + npm %s）。由 desktop/scripts/build.sh 生成，别手改。\n' "${name}" "${NODE_VERSION}" "${NPM_VERSION}"
    printf '# sidecar 把 runtime/bin 追加在 PATH 末尾：用户自己装了 node / npm 时优先用用户的。\n'
    printf '%s\n' "${RUNTIME_WRAPPER_PRELUDE}"
    cat <<'SH'

# 被拉起的包大多是 #!/usr/bin/env node：保证 PATH 里找得到 node（追加在末尾，用户自己的 node 仍然优先）
case ":${PATH:-}:" in
  *":${bin}:"*) ;;
  *) PATH="${PATH:+${PATH}:}${bin}"; export PATH ;;
esac
# .app 里的文件带签名：node-gyp 之类拉起的 Python 不许往里写 .pyc
PYTHONDONTWRITEBYTECODE=1; export PYTHONDONTWRITEBYTECODE

# 用户级 .npmrc 或项目 .npmrc 里配过 <key> 吗。项目级按 npm 自己的找法：从当前目录往上，
# 第一个含 package.json 或 node_modules 的目录里的 .npmrc（一个都没有时就是当前目录的 .npmrc）
npmrc_has() {
  pattern="^[[:space:]]*$1[[:space:]]*="
  rc="${NPM_CONFIG_USERCONFIG:-${npm_config_userconfig:-${HOME:-}/.npmrc}}"
  if [ -f "${rc}" ] && grep -Eq "${pattern}" "${rc}" 2>/dev/null; then return 0; fi
  here="$(pwd -P 2>/dev/null)" || return 1
  dir="${here}"; project="${here}"
  while [ -n "${dir}" ]; do
    if [ -e "${dir}/package.json" ] || [ -d "${dir}/node_modules" ]; then project="${dir}"; break; fi
    [ "${dir}" = "/" ] && break
    dir="$(dirname "${dir}")"
  done
  [ -f "${project}/.npmrc" ] && grep -Eq "${pattern}" "${project}/.npmrc" 2>/dev/null
}
SH
    # 没配 registry 时的兜底源：只有构建方给了 CPM_BUNDLED_NPM_REGISTRY 才写这一段，
    # 否则什么都不写 = 用 npm 自己的默认源（别把用户的包安装悄悄导去某个镜像）
    if [ -n "${CPM_BUNDLED_NPM_REGISTRY:-}" ]; then
      printf '# 没配 registry：走构建时选定的镜像（registry.npmjs.org 在部分网络下常超时）\n'
      printf 'if [ -z "${NPM_CONFIG_REGISTRY:-}${npm_config_registry:-}" ] && ! npmrc_has registry; then\n'
      printf '  NPM_CONFIG_REGISTRY="%s"; export NPM_CONFIG_REGISTRY\n' "${CPM_BUNDLED_NPM_REGISTRY}"
      printf 'fi\n'
    fi
    cat <<'SH'
# 没配 prefix：npm 默认把全局安装（npm i -g）放在 node 可执行文件的上两级——也就是 .app/Contents 里，会破坏签名
if [ -z "${NPM_CONFIG_PREFIX:-}${npm_config_prefix:-}" ] && ! npmrc_has prefix; then
  NPM_CONFIG_PREFIX="${CPMO_HOME:-${CPM_HARNESS_HOME:-${HOME:-/tmp}/.cpm-harness}}/npm-global"; export NPM_CONFIG_PREFIX
fi
# 随包 npm 跟着 Node 版本走：别提示「npm install -g npm@新版」（装到全局目录也不会被这个包装用上，只会误导）
if [ -z "${NPM_CONFIG_UPDATE_NOTIFIER:-}${npm_config_update_notifier:-}" ] && ! npmrc_has update-notifier; then
  NPM_CONFIG_UPDATE_NOTIFIER=false; export NPM_CONFIG_UPDATE_NOTIFIER
fi
SH
    printf 'exec "${bin}/node" "${runtime}/npm/bin/%s" "$@"\n' "$2"
  } >"$1"
}

write_python_wrapper() { # write_python_wrapper <输出文件>
  {
    printf '#!/bin/sh\n'
    printf '# CPM-o Desktop 内置 python3（%s，stdlib 已预编译）。由 desktop/scripts/build.sh 生成，别手改。\n' "${PY_SOURCE}"
    printf '# sidecar 把 runtime/bin 追加在 PATH 末尾：用户自己装了 Python 时优先用用户的。\n'
    printf '%s\n' "${RUNTIME_WRAPPER_PRELUDE}"
    cat <<'SH'

# 只对内置解释器生效：不读 ~/.local 里给别的 Python 装的包；不往带签名的 .app 里写 .pyc
PYTHONNOUSERSITE=1; export PYTHONNOUSERSITE
PYTHONDONTWRITEBYTECODE=1; export PYTHONDONTWRITEBYTECODE
exec "${runtime}/python/bin/python3" "$@"
SH
  } >"$1"
}

MODELS_BUNDLED=""
# bundle_models：scripts/download-models.mjs 下到缓存（ModelScope 优先，自带体积 + SHA256 校验，已下过的跳过），
# 再按脚本里写死的哈希逐个复核后拷进 payload/models/。
bundle_models() {
  local cache="${CACHE_DIR}/models" dst="${PAYLOAD}/models" list rel
  mkdir -p "${cache}"
  # shellcheck disable=SC2086
  run_in "${REPO_ROOT}" download-models "${NODE22}" "${REPO_ROOT}/scripts/download-models.mjs" --dir "${cache}" ${BUNDLED_MODEL_UNITS} \
    || die "模型下载失败（日志 ${STAGE}/logs/download-models.log；网络不通时按脚本打印的指引手动放进 ${cache}）"
  # 输出写文件而不是 $(…)：bash 3.2 解析命令替换里的 here-doc 会被正则里的括号 / 引号带偏
  # shellcheck disable=SC2086
  python3 - "${REPO_ROOT}/scripts/download-models.mjs" "${cache}" ${BUNDLED_MODEL_UNITS} >"${STAGE}/models.list" <<'PY' || die "模型缓存校验失败"
import hashlib, os, re, sys
script, cache, units = sys.argv[1], sys.argv[2], set(sys.argv[3:])
text = open(script, encoding="utf-8").read()
# download-models.mjs 的 UNITS 表：id → files[{rel,size,sha256}]；按出现位置把文件归到它前面最近的 id
ids = [(m.start(), m.group(1)) for m in re.finditer(r"\bid:\s*'([^']+)'", text)]
files = {}
for m in re.finditer(r"rel:\s*'([^']+)',\s*size:\s*(\d+),\s*(?://[^\n]*\n\s*)*sha256:\s*'([0-9a-f]{64})'", text):
    owner = [i for pos, i in ids if pos < m.start()]
    if owner:
        files.setdefault(owner[-1], []).append((m.group(1), int(m.group(2)), m.group(3)))
missing = units - set(files)
if missing:
    sys.exit("download-models.mjs 里找不到这些单元的文件清单：%s" % " ".join(sorted(missing)))
for unit in sorted(units):
    for rel, size, sha in files[unit]:
        p = os.path.join(cache, rel)
        if not os.path.isfile(p) or os.path.getsize(p) != size:
            sys.exit("%s 缺失或大小不对（应为 %d 字节）" % (rel, size))
        h = hashlib.sha256()
        with open(p, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        if h.hexdigest() != sha:
            sys.exit("%s 的 SHA256 与 download-models.mjs 不符（缓存损坏？删掉 %s 重下）" % (rel, p))
        print(rel)
PY
  list="$(cat "${STAGE}/models.list")"
  rm -f "${STAGE}/models.list"
  rm -rf "${dst}"; mkdir -p "${dst}"
  MODELS_BUNDLED=""
  while IFS= read -r rel; do
    [ -n "${rel}" ] || continue
    mkdir -p "$(dirname "${dst}/${rel}")"
    cp -p "${cache}/${rel}" "${dst}/${rel}"
    MODELS_BUNDLED="${MODELS_BUNDLED}${MODELS_BUNDLED:+ }${rel}"
    dim "  models/${rel}（$(human_size "$(file_size "${dst}/${rel}")")）"
  done <<<"${list}"
  [ -n "${MODELS_BUNDLED}" ] || die "一个模型文件都没拷进 payload"
  [ ! -e "${dst}/face" ] || die "payload/models 里出现了人脸模型（insightface 权重非商用许可，不能打包）"
  ok "models/：${BUNDLED_MODEL_UNITS}（$(du -sh "${dst}" | awk '{print $1}')，SHA256 与 download-models.mjs 一致）"
}

# calc_check <python> <calculate-worker.py> <标签>：按 calculate-tool.ts 的调用约定真算三题——
# `python -I worker.py`，stdin 一个 {"expression"} JSON，stdout 一行 JSON；cwd 是临时目录，环境只留 PATH 等少数几个变量
calc_check() {
  python3 - "$1" "$2" <<'PY' || die "$3：calculate worker 结果不对"
import json, subprocess, sys, tempfile, time
py, worker = sys.argv[1:3]
cases = [
    ("(1 + 2) * 3 / 7", lambda r: r["type"] == "number" and r["value"] == "1.285714285714285714285714286"),
    ('datetime.datetime(2026, 1, 1, 12, 0, tzinfo=zoneinfo.ZoneInfo("Asia/Shanghai"))',
     lambda r: r["type"] == "datetime" and r["utc_offset"] == "+08:00"),
    ("datetime.date(2026, 1, 31) + relativedelta(months=1)", lambda r: r["type"] == "date" and r["iso"] == "2026-02-28"),
]
with tempfile.TemporaryDirectory() as cwd:
    for expr, check in cases:
        t0 = time.monotonic()
        p = subprocess.run([py, "-I", worker], input=json.dumps({"expression": expr}), capture_output=True, text=True,
                           cwd=cwd, env={"PYTHONIOENCODING": "utf-8", "PATH": "/usr/bin:/bin"}, timeout=30)
        ms = (time.monotonic() - t0) * 1000
        try:
            out = json.loads(p.stdout)
        except ValueError:
            sys.exit("worker 输出不是 JSON（退出码 %s）：%s %s" % (p.returncode, p.stdout[:200], p.stderr[-400:]))
        if not out.get("ok") or not check(out["result"]):
            sys.exit("%s → %s" % (expr, json.dumps(out, ensure_ascii=False)))
        print("  calculate %s → %s（%.0f ms）" % (expr, json.dumps(out["result"], ensure_ascii=False)[:80], ms))
        if ms > 900:
            print("  ! 超过 900 ms：calculate 工具默认 1 秒超时，真机上可能判超时", file=sys.stderr)
PY
}

# verify_runtime <payload 根> <标签>：随包 Python 能算、常用模块齐；npm 能跑（stage 里 runtime/bin/node 是断链，直接用 node22）
verify_runtime() {
  if [ "${TARGET_OS}" = "windows" ]; then verify_runtime_windows "$@"; return 0; fi
  local root="$1" label="$2" py="$1/runtime/python/bin/python3" v
  [ -x "${py}" ] || die "${label}：没有 runtime/python/bin/python3"
  calc_check "${py}" "${root}/packages/core/dist/plugins/brain/calculate-worker.py" "${label}"
  "${py}" -I -c 'import ssl, sqlite3, ctypes, zoneinfo, decimal, lzma, bz2, zlib, hashlib, json, uuid, readline, dateutil.relativedelta; zoneinfo.ZoneInfo("Asia/Shanghai")' \
    || die "${label}：内置 Python 缺标准库模块"
  v="$("${NODE22}" "${root}/runtime/npm/bin/npm-cli.js" --version 2>/dev/null)" || die "${label}：npm 跑不起来"
  [ "${v}" = "$(json_get "${root}/runtime/npm/package.json" 'd["version"]')" ] || die "${label}：npm --version 输出不对：${v}"
  ok "${label}：内置 Python 算对三题（十进制 / 时区 / relativedelta）、标准库齐；npm ${v} 可用"
}

# Windows：python.exe 跑不了，只核对结构；npm 是纯 JS，用构建机的 node 跑一下 --version
verify_runtime_windows() {
  local root="$1" label="$2" v f
  for f in runtime/python/python.exe runtime/python/python312.dll runtime/python/Lib/os.py \
           runtime/python/Lib/site-packages/dateutil/relativedelta.py runtime/python/Lib/zoneinfo/__init__.py \
           runtime/python/Lib/site-packages/tzdata/zoneinfo/Asia/Shanghai \
           runtime/bin/node.cmd runtime/bin/npm.cmd runtime/bin/npx.cmd runtime/bin/python3.cmd runtime/bin/python.cmd \
           packages/core/dist/plugins/brain/calculate-worker.py packages/admin-server/dist/desktop.js; do
    [ -f "${root}/${f}" ] || die "${label}：缺 ${f}"
  done
  v="$("${NODE22}" "${root}/runtime/npm/bin/npm-cli.js" --version 2>/dev/null)" || die "${label}：npm 跑不起来"
  [ "${v}" = "$(json_get "${root}/runtime/npm/package.json" 'd["version"]')" ] || die "${label}：npm --version 输出不对：${v}"
  ok "${label}：Windows 随包 Python / npm / .cmd 包装结构齐全（npm ${v}；python.exe 只能在 Windows 上真跑）"
}

payload_report() { # payload_report <瘦身前 KB>
  local d
  for d in runtime/python runtime/npm models; do
    [ -e "${PAYLOAD}/${d}" ] && dim "  ${d}：$(du -sh "${PAYLOAD}/${d}" | awk '{print $1}')"
  done
  ok "payload $(human_size $(($1 * 1024)))（装完依赖）→ $(du -sh "${PAYLOAD}" | awk '{print $1}')（瘦身 + 随包依赖）"
}

prune_payload() {
  local before after nm="${PAYLOAD}/node_modules/.pnpm"
  # Windows 的 payload 是 hoisted 布局：依赖直接在 node_modules/ 下
  [ "${TARGET_OS}" = "windows" ] && nm="${PAYLOAD}/node_modules"
  before="$(du -sk "${PAYLOAD}" | awk '{print $1}')"
  # 自家包：只留 dist 里的运行时文件
  find "${PAYLOAD}/packages" "${PAYLOAD}/apps" -path '*/node_modules' -prune -o -type f \
    \( -name '*.map' -o -name '*.d.ts' -o -name '*.tsbuildinfo' \) -print0 | xargs -0 rm -f
  # 依赖：源码映射、类型声明、说明文档（LICENSE / NOTICE 保留）。
  # 例外 @img/sharp-libvips-* 和 Windows 的 @img/sharp-win32-*：它们的 README 是
  # libvips（LGPL-3.0-or-later）及其第三方出处声明，copy_licenses 会把它拷进
  # resources/licenses/；不能在这里把 README 清掉。
  find "${nm}" -type f ! -path '*sharp-libvips*' ! -path '*/@img/sharp-win32-*/README*' \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.tsbuildinfo' \
      -o \( -iname '*.md' ! -iname 'license*' ! -iname 'licence*' ! -iname 'notice*' \) \) -print0 | xargs -0 rm -f
  find "${nm}" -type f -path '*sharp-libvips*' \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -print0 | xargs -0 rm -f
  # onnxruntime-node：只留目标平台（npm 包里自带 darwin/linux/win32 × arm64/x64 全套）
  # 包目录：pnpm 默认布局在 .pnpm/onnxruntime-node@*/node_modules/ 下；Windows 的 hoisted 布局在 node_modules/ 与
  # packages/*/node_modules/（版本冲突放不到根的那份）下——整个 payload 找（find 不跟软链，两种布局都只找到实体）
  local d ort_os ort_arch ort_ok=0
  case "${TARGET_OS}" in windows) ort_os=win32 ;; *) ort_os="${TARGET_OS}" ;; esac
  case "${TARGET_ARCH}" in amd64) ort_arch=x64 ;; *) ort_arch="${TARGET_ARCH}" ;; esac
  while IFS= read -r d; do
    [ -d "${d}" ] || continue
    find "${d}" -mindepth 1 -maxdepth 1 ! -name "${ort_os}" -exec rm -rf {} +
    [ -d "${d}/${ort_os}" ] && find "${d}/${ort_os}" -mindepth 1 -maxdepth 1 ! -name "${ort_arch}" -exec rm -rf {} +
    if [ -f "${d}/${ort_os}/${ort_arch}/onnxruntime_binding.node" ]; then
      ort_ok=$((ort_ok + 1))
    elif [ "${TARGET}" = "darwin-amd64" ]; then
      # onnxruntime-node 1.22 起不再出 macOS x64 预编译件：这一份在 Intel Mac 上用不了（人脸识别降级），只留 JS
      warn "onnxruntime-node 没有 ${ort_os}/${ort_arch} 绑定（${d#${PAYLOAD}/}）：用到它的功能（人脸识别）在 Intel Mac 上不可用"
    else
      die "onnxruntime-node 缺 ${ort_os}/${ort_arch} 绑定（${d}）"
    fi
  done < <(find "${PAYLOAD}" -type d -path '*/node_modules/onnxruntime-node/bin/napi-v*' -prune -print)
  [ "${ort_ok}" -ge 1 ] || die "没有一份 onnxruntime-node 带 ${ort_os}/${ort_arch} 绑定"
  # better-sqlite3：运行时只要 build/Release/better_sqlite3.node（deps/ 是 SQLite 源码，src/ 是 C++ 源码）
  for d in "${nm}"/better-sqlite3@*/node_modules/better-sqlite3 "${PAYLOAD}/node_modules/better-sqlite3"; do
    [ -d "${d}" ] && [ ! -L "${d}" ] || continue
    [ -d "${d}" ] || continue
    [ -f "${d}/build/Release/better_sqlite3.node" ] || die "better-sqlite3 没有 build/Release/better_sqlite3.node"
    rm -rf "${d}/deps" "${d}/src" "${d}/binding.gyp"
    find "${d}/build" -mindepth 1 -maxdepth 1 ! -name Release -exec rm -rf {} +
    find "${d}/build/Release" -mindepth 1 -maxdepth 1 ! -name better_sqlite3.node -exec rm -rf {} +
  done
  # 其它平台的可选原生包（正常情况下 pnpm 按 os/cpu 就不会装；这里兜底）
  case "${TARGET}" in
    darwin-arm64)
      find "${nm}" -mindepth 1 -maxdepth 1 -type d \( -name '*-linux-*' -o -name '*-win32-*' -o -name '*-windows-*' \
          -o -name '*-darwin-x64*' -o -name '*-win-*' -o -name '*-android-*' -o -name '*-freebsd-*' \) -print0 | xargs -0 rm -rf ;;
    darwin-amd64)
      find "${nm}" -mindepth 1 -maxdepth 1 -type d \( -name '*-linux-*' -o -name '*-win32-*' -o -name '*-windows-*' \
          -o -name '*-darwin-arm64*' -o -name '*-win-*' -o -name '*-android-*' -o -name '*-freebsd-*' \) -print0 | xargs -0 rm -rf ;;
    linux-amd64)
      find "${nm}" -mindepth 1 -maxdepth 1 -type d \( -name '*-darwin-*' -o -name '*-win32-*' -o -name '*-windows-*' \
          -o -name '*-win-*' -o -name '*-android-*' -o -name '*-freebsd-*' \) -print0 | xargs -0 rm -rf ;;
    windows-amd64)
      # hoisted：包直接在 node_modules/（带作用域的在 node_modules/@x/ 下）
      find "${PAYLOAD}/node_modules" -mindepth 1 -maxdepth 2 -type d \( -name '*-darwin-*' -o -name '*-linux-*' -o -name '*-linuxmusl-*' \
          -o -name '*-android-*' -o -name '*-freebsd-*' \) -prune -print0 | xargs -0 rm -rf ;;
  esac
  # 同目录下内容完全相同的 dylib（onnxruntime-node、sherpa-onnx 各带两份 libonnxruntime，各 35–44 MB）：
  # 保留与 install name（otool -D）同名的那份，其余换成指向它的相对软链（只在 macOS：靠 otool 读 install name；
  # Windows 的 payload 不能有软链，Linux 的 .so 少一点体积不值得冒 SONAME 的险）
  [ "${IS_DARWIN}" = "1" ] && python3 - "${nm}" <<'PY'
import hashlib, os, subprocess, sys
root = sys.argv[1]
saved, done = 0, []
for dirpath, _dirs, files in os.walk(root):
    libs = [f for f in files if f.endswith(".dylib") and not os.path.islink(os.path.join(dirpath, f))]
    groups = {}
    for f in libs:
        p = os.path.join(dirpath, f)
        groups.setdefault(os.path.getsize(p), []).append(f)
    for size, same_size in groups.items():
        if len(same_size) < 2:
            continue
        by_hash = {}
        for f in same_size:
            by_hash.setdefault(hashlib.sha256(open(os.path.join(dirpath, f), "rb").read()).hexdigest(), []).append(f)
        for same in by_hash.values():
            if len(same) < 2:
                continue
            lines = subprocess.run(["otool", "-D", os.path.join(dirpath, same[0])], capture_output=True, text=True).stdout.strip().splitlines()
            idname = os.path.basename(lines[-1]) if len(lines) > 1 else ""
            keep = idname if idname in same else sorted(same, key=len)[0]
            for f in same:
                if f == keep:
                    continue
                p = os.path.join(dirpath, f)
                os.remove(p)
                os.symlink(keep, p)
                saved += size
                done.append("%s -> %s" % (os.path.relpath(p, root), keep))
for d in done:
    print("  去重：" + d)
print("  dylib 去重省下 %.1f MB" % (saved / 1048576))
PY
  # 删完留下的空目录
  find "${PAYLOAD}" -type d -empty -delete 2>/dev/null || true
  after="$(du -sk "${PAYLOAD}" | awk '{print $1}')"
  ok "payload $(human_size $((before * 1024))) → $(human_size $((after * 1024)))"
}

# pnpm 的软链必须是相对的、且指向 payload 内部：签名会把软链原样封进 .app，
# 指到 .app 外面的软链 codesign 会拒绝，绝对路径的软链换台机器就断。
# 唯一例外：runtime/bin/node → ../../../../MacOS/cpm-node（指向 .app 内的 Contents/MacOS，组装后才通；组装后另行核对）。
check_symlinks() {
  python3 - "${PAYLOAD}" "$(node_link_target)" "${TARGET_OS}" <<'PY'
import os, sys
root = os.path.realpath(sys.argv[1])
# Windows：一个软链都不许有（install_prod_windows 已把工作区包实体化、删掉 .bin）
allowed = {} if sys.argv[3] == "windows" else {os.path.join("runtime", "bin", "node"): sys.argv[2]}
bad, n = [], 0
for dirpath, dirnames, filenames in os.walk(root):
    for name in dirnames + filenames:
        p = os.path.join(dirpath, name)
        if not os.path.islink(p):
            continue
        n += 1
        target = os.readlink(p)
        real = os.path.realpath(p)
        if sys.argv[3] == "windows":
            bad.append("Windows payload 不许有软链：%s -> %s" % (os.path.relpath(p, root), target))
            continue
        if allowed.get(os.path.relpath(p, root)) == target:
            continue
        if os.path.isabs(target):
            bad.append("绝对路径：%s -> %s" % (os.path.relpath(p, root), target))
        elif not (real == root or real.startswith(root + os.sep)):
            bad.append("指向 payload 外：%s -> %s" % (os.path.relpath(p, root), target))
        elif not os.path.exists(real):
            bad.append("断链：%s -> %s" % (os.path.relpath(p, root), target))
if bad:
    print("\n".join(bad[:30]))
    sys.exit("payload 里有 %d 个问题软链（共 %d 个软链）" % (len(bad), n))
print("软链 %d 个，全部是 payload 内的相对链接" % n)
PY
}

# copy_licenses <licenses 目录>：把随产物分发的第三方运行时的许可 / 出处文件拷进去。
# 随包的第三方运行时有三样：Node（MIT）、CPython（PSF，python-build-standalone 构建）、
# libvips（LGPL-3.0-or-later，经 sharp 的平台包带进来的 .dylib/.so/.dll）。
# **LGPL 要求随发行附许可与出处**，所以 libvips 少了就直接 die —— 它的 .dylib/.so/.dll
# 实打实在包里。Unix 平台由 @img/sharp-libvips-* 的 README 提供声明；Windows 平台
# 把 libvips 合在 @img/sharp-win32-* 里，由该平台包的 README 提供同一份声明。
# 仓库根的 LICENSE / NOTICE / THIRD-PARTY.md（第三方清单与许可原文）有就一起拷，没有就跳过
# （并非每棵源码树都带这三份；别让构建因为文档还没写而失败）。
copy_licenses() {
  local dir="$1" src found=""
  mkdir -p "${dir}"
  cp "${TNODE_HOME}/LICENSE" "${dir}/node-LICENSE"
  # CPython：类 Unix 布局在 lib/python<minor>/LICENSE.txt，Windows 布局在 python 根下
  for src in "${PAYLOAD}/runtime/python/lib/python${PY_MINOR}/LICENSE.txt" "${PAYLOAD}/runtime/python/LICENSE.txt"; do
    if [ -f "${src}" ]; then cp "${src}" "${dir}/python-LICENSE"; found=1; break; fi
  done
  [ -n "${found}" ] || die "没找到随包 Python 的 LICENSE（找过 runtime/python/{lib/python${PY_MINOR}/,}LICENSE.txt）"
  # libvips：Unix 包没有独立 LICENSE，README 是它的许可与出处声明；Windows 的
  # @img/sharp-win32-* 同时携带 sharp 与 libvips，README 里有第三方库表和 LGPLv3。
  src="$(find "${PAYLOAD}" -type f \
    \( -path '*/@img/sharp-libvips-*/README*' -o -path '*/@img/sharp-win32-*/README*' \) \
    -print 2>/dev/null | sort | head -1 || true)"
  [ -n "${src}" ] || die "没找到 libvips 许可声明（sharp 平台包 README）：LGPL 的库在包里就必须附许可与出处"
  grep -Eiq 'libvips' "${src}" || die "sharp 平台包 README 没有 libvips 出处：${src}"
  grep -Eiq 'lgpl' "${src}" || die "sharp 平台包 README 没有 LGPL 声明：${src}"
  cp "${src}" "${dir}/libvips-NOTICE.md"
  # sharp 自己（Apache-2.0）：有就拷，没有不致命（它不是 copyleft）
  src="$(find "${PAYLOAD}" -type d -name sharp -path '*node_modules/sharp' -exec find {} -maxdepth 1 -name LICENSE \; 2>/dev/null | head -1 || true)"
  [ -n "${src}" ] && cp "${src}" "${dir}/sharp-LICENSE"
  for src in LICENSE NOTICE THIRD-PARTY.md; do
    [ -f "${REPO_ROOT}/${src}" ] && cp "${REPO_ROOT}/${src}" "${dir}/${src}"
  done
  ok "licenses/：$(ls "${dir}" | tr '\n' ' ')"
}

write_app_version() {
  local commit dirty
  commit="$(json_get "${STAMP}" 'd["commit"]')"
  dirty="$(json_get "${STAMP}" 'd["dirty"]')"
  [ "${dirty}" = "True" ] && commit="${commit}-dirty"
  # links：产品链接随包钉在这里——用户机器上没有这些环境变量，所以包里这一份才是桌面客户端的来源
  # （读取方 packages/admin-server/src/app-info.ts 的 resolveProductLinks）。没注入就是空串：
  # 更新源空 = 没有更新源；产品首页空 = 由 sidecar 回落公开缺省 PUBLIC_PRODUCT_LINKS；
  # 使用文档空 = 由 sidecar 回落公开缺省（开源版使用手册），见文件开头 CPM_USER_GUIDE_URL 的注释。
  python3 - "${PAYLOAD}/app-version.json" "${VERSION}" "${commit}" "${DEPOT_PLATFORM}" "v${NODE_VERSION}" "${STAMP}" \
    "${CPM_UPDATE_BASE:-}" "${CPM_HOMEPAGE_URL:-}" "${CPM_USER_GUIDE_URL:-}" <<'PY'
import json, sys, datetime
path, ver, commit, channel, node, stamp, update_base, homepage, user_guide = sys.argv[1:10]
s = json.load(open(stamp))
json.dump({"product": "cpm-harness", "version": ver, "commit": commit,
           "builtAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
           "channel": channel, "node": node, "python": s.get("python", ""), "npm": s.get("npm", ""),
           "links": {"updateBase": update_base, "homepage": homepage, "userGuide": user_guide}},
          open(path, "w"), ensure_ascii=False, indent=2)
open(path, "a").write("\n")
PY
  ok "app-version.json：$(tr -d '\n' < "${PAYLOAD}/app-version.json" | tr -s ' ')"
}

# port_listening <端口>：本机还有进程在监听这个 TCP 端口吗（macOS 用 lsof；Linux 构建镜像里没有 lsof 时退回 ss）
port_listening() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]
  else
    python3 -c 'import socket,sys; s=socket.socket(); s.settimeout(1); sys.exit(0 if s.connect_ex(("127.0.0.1", int(sys.argv[1]))) == 0 else 1)' "$1"
  fi
}

# ── 5. 冒烟：按契约命令真跑一次 sidecar ────────────────────
smoke_test() {
  step "冒烟（契约命令）"
  local entry="${PAYLOAD}/packages/admin-server/dist/desktop.js"
  if [ ! -f "${entry}" ]; then
    [ "${REQUIRE_SMOKE}" = "1" ] && die "没有 ${entry#${PAYLOAD}/}（--require-smoke）"
    warn "payload 里还没有 packages/admin-server/dist/desktop.js（sidecar 入口尚未合入），跳过冒烟"
    return 0
  fi
  if [ -z "${RUN_NODE}" ]; then
    warn "${TARGET} 的 Node 在构建机上跑不了，跳过冒烟（只做了静态检查；实跑要在 $(platform_label) 机器上）"
    return 0
  fi
  local home pid url="" i code
  home="$(mktemp -d /tmp/cpm-desktop-smoke.XXXXXX)"
  # stdin 必须是匿名管道（和壳一样）：node 在 macOS 上对 FIFO 形式的 stdin 收不到 EOF，用 mkfifo 测不出 --watch-stdin。
  # 管道写端由左边的子 shell 持有，touch close-stdin 后它退出 → sidecar 读到 EOF。
  ( while [ ! -e "${home}/close-stdin" ]; do sleep 0.2; done ) | \
    CPMO_HOME="${home}/home" CPM_DESKTOP=1 CPM_DESKTOP_RESOURCES="${PAYLOAD}" CPM_DESKTOP_SHELL_PID=$$ \
    "${RUN_NODE}" "${entry}" --watch-stdin >"${home}/stdout.log" 2>"${home}/stderr.log" &
  pid=$!
  for i in $(seq 1 120); do
    url="$(sed -n 's/^\[cpm-harness:ready\] \(http[^ ]*\).*/\1/p' "${home}/stdout.log" | head -1)"
    [ -n "${url}" ] && break
    if grep -q '^\[cpm-harness:fatal\]' "${home}/stdout.log"; then break; fi
    kill -0 "${pid}" 2>/dev/null || break
    sleep 0.5
  done
  if [ -z "${url}" ]; then
    touch "${home}/close-stdin"
    kill "${pid}" 2>/dev/null || true
    tail -20 "${home}/stdout.log" "${home}/stderr.log" >&2 || true
    die "sidecar 没有打出 ready 行（日志在 ${home}）"
  fi
  ok "ready → ${url}（$(awk "BEGIN{print ${i}/2}")s）"
  curl -fsS --max-time 10 -o /dev/null "${url}" || die "GET ${url} 失败"
  local info
  info="$(curl -fsS --max-time 10 "${url%/}/api/v1/app/info")" || die "GET /api/v1/app/info 失败"
  python3 -c 'import json,sys; r=json.loads(sys.argv[1]); assert r.get("code")==0, r; print("  app/info:", json.dumps(r.get("data"), ensure_ascii=False)[:300])' "${info}" \
    || die "/api/v1/app/info 返回异常：${info:0:200}"
  if [ -f "${home}/home/data/models/silero_vad.onnx" ]; then
    ok "随包模型已补进数据目录：$(cd "${home}/home/data/models" && find . -type f | sed 's#^\./##' | sort | tr '\n' ' ')"
  else
    dim "  数据目录里没有随包模型（desktop.ts 还没接 seedBundledModels 时属正常）"
  fi
  touch "${home}/close-stdin"   # 关 stdin → sidecar 应自行退出
  for i in $(seq 1 20); do kill -0 "${pid}" 2>/dev/null || break; sleep 0.5; done
  if kill -0 "${pid}" 2>/dev/null; then
    kill -9 "${pid}" 2>/dev/null || true
    die "关掉 stdin 后 sidecar 10 秒内没有退出（--watch-stdin 没生效）"
  fi
  set +e; wait "${pid}"; code=$?; set -e
  [ "${code}" = "0" ] || warn "sidecar 退出码 ${code}（期望 0）"
  ok "关 stdin 后 sidecar 已退出（退出码 ${code}，$(awk "BEGIN{print ${i}/2}")s 内）"
  local port="${url##*:}"; port="${port%%/*}"
  sleep 1
  if port_listening "${port}"; then
    die "sidecar 退出后端口 ${port} 仍被监听（服务进程成了孤儿）：$(lsof -nP -iTCP:"${port}" -sTCP:LISTEN 2>/dev/null | tail -n +2 | head -2)"
  fi
  ok "端口 ${port} 已释放，无残留进程"
  rm -rf "${home}"
}

# ── 6. 壳 + 组装 ────────────────────────────────────────────
build_shell() {
  local target_args=() config_args=() bundle_config="${STAGE}/tauri-bundle-override.json"
  [ "${TARGET}" = "darwin-arm64" ] || target_args=(--target "${RUST_TRIPLE}")
  # tauri.conf.json 的公开缺省值保持为空。
  # 正式构建若提供发行方元数据，用临时 overlay 注入 bundle 字段，避免把官方署名写回公开源码。
  if [ -n "${CPM_PUBLISHER}" ] || [ -n "${CPM_COPYRIGHT}" ]; then
    python3 - "${bundle_config}" "${CPM_PUBLISHER}" "${CPM_COPYRIGHT}" <<'PY'
import json
import pathlib
import sys

path, publisher, copyright_text = sys.argv[1:]
bundle = {}
if publisher:
    bundle["publisher"] = publisher
if copyright_text:
    bundle["copyright"] = copyright_text
pathlib.Path(path).write_text(json.dumps({"bundle": bundle}, ensure_ascii=False) + "\n")
PY
    config_args=(--config "${bundle_config}")
    ok "Tauri bundle 元数据通过临时 overlay 注入${CPM_PUBLISHER:+（publisher）}${CPM_COPYRIGHT:+（copyright）}"
  else
    rm -f "${bundle_config}"
    info "未注入 Tauri bundle 发行方元数据（第三方构建保持空值）"
  fi
  step "tauri build --bundles app${target_args[*]:+ ${target_args[*]}}"
  # tauri CLI（@tauri-apps/cli 的原生包）按构建机架构装：显式用构建机的 Node 跑它（darwin-amd64 时 PATH 里排第一的是 x64 Node）
  (export PATH="${NODE_HOME}/bin:${PATH}"; cd "${DESKTOP_DIR}" && { [ -d node_modules/@tauri-apps/cli ] || npm ci --no-audit --no-fund; }) || die "npm ci 失败"
  # 去掉 APPLE_*：Tauri 检测到它们会自己签名/公证；签名全部由本脚本在组装后做
  (export PATH="${NODE_HOME}/bin:${PATH}"; cd "${DESKTOP_DIR}" && env -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u APPLE_SIGNING_IDENTITY \
      -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
      npx --no-install tauri build --bundles app ${target_args[@]+"${target_args[@]}"} ${config_args[@]+"${config_args[@]}"}) || die "tauri build 失败"
  [ -d "${BUILT}" ] || die "没有产出 ${BUILT}"
  [ "$(plutil -extract CFBundleShortVersionString raw "${BUILT}/Contents/Info.plist")" = "${VERSION}" ] \
    || die "Info.plist 的版本不是 ${VERSION}"

  step "组装 .app"
  # 壳立刻「移」出 target/（不是复制）：留在那儿会被 Spotlight 收录进 LaunchServices，
  # 用户从 Spotlight / 启动台点开的就是这个缺 cpm-node 与 Resources/app 的半成品
  ls_unregister "${BUILT}" "${STAGE}/assemble/${APP_NAME}"
  rm -rf "${ASSEMBLE}" "${STAGE}/assemble"   # stage/assemble：旧版脚本的组装目录（不是 .noindex，会被登记）
  mkdir -p "${ASSEMBLE}"
  mv "${BUILT}" "${APP}"
  ls_unregister "${BUILT}"
  ok "壳已移出 target/ → ${APP}"
  cp "${TNODE}" "${APP}/Contents/MacOS/${NODE_BINARY}"
  chmod 755 "${APP}/Contents/MacOS/${NODE_BINARY}"
  copy_licenses "${APP}/Contents/Resources/licenses"
  ditto "${PAYLOAD}" "${APP}/Contents/Resources/app"
  # 语音操作电脑（cua 插件）的原生动作层：Swift 常驻进程，cua 插件按 <cpm-node 所在目录>/../Resources/cua-helper 找它。
  # 只出本机架构（swiftc -target $(uname -m)），所以只在目标架构与本机一致时带；编不出来只告警、不拦打包（cua 模式会如实报「找不到辅助进程」）
  if [ "${IS_DARWIN}" = "1" ] && [ "$(uname -m)" = "$( [ "${TARGET_ARCH}" = amd64 ] && echo x86_64 || echo "${TARGET_ARCH}")" ]; then
    if bash "${DESKTOP_DIR}/cua-helper/build.sh" >/dev/null 2>&1; then
      cp "${DESKTOP_DIR}/cua-helper/bin/cua-helper" "${APP}/Contents/Resources/cua-helper"
      chmod 755 "${APP}/Contents/Resources/cua-helper"
      ok "cua-helper 已带上（Resources/cua-helper）"
    else
      warn "cua-helper 编译失败（swiftc），本包不带；语音操作电脑模式不可用"
    fi
  fi
  check_app_arch "${APP}"
  # 构建机的扩展属性（quarantine / provenance）不进包
  xattr -cr "${APP}"
  local key
  for key in NSMicrophoneUsageDescription NSCameraUsageDescription NSLocationWhenInUseUsageDescription; do
    plutil -extract "${key}" raw "${APP}/Contents/Info.plist" >/dev/null || die "Info.plist 缺 ${key}"
  done
  [ "$(plutil -extract NSAppTransportSecurity.NSAllowsLocalNetworking raw "${APP}/Contents/Info.plist")" = "true" ] \
    || die "Info.plist 缺 NSAppTransportSecurity/NSAllowsLocalNetworking=true（ATS 会拦 http://127.0.0.1）"
  ok "${APP_NAME}：$(du -sh "${APP}" | awk '{print $1}')（MacOS/${MAIN_BINARY} + MacOS/${NODE_BINARY} + Resources/app）"
}

# check_app_arch <.app>：壳、cpm-node、内置 Python、payload 里每个 Mach-O 都必须含目标架构（darwin-amd64 = x86_64）
check_app_arch() {
  local want
  case "${TARGET_ARCH}" in amd64) want=x86_64 ;; *) want="${TARGET_ARCH}" ;; esac
  python3 - "$1" "${want}" <<'PY' || die "${APP_NAME} 里有不含 ${want} 的可执行文件"
import os, struct, subprocess, sys
app, want = sys.argv[1], sys.argv[2]
THIN = {0xFEEDFACE, 0xFEEDFACF, 0xCEFAEDFE, 0xCFFAEDFE}
FAT = {0xCAFEBABE, 0xCAFEBABF, 0xBEBAFECA}
bad, n = [], 0
for dirpath, _d, files in os.walk(app):
    for name in files:
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            continue
        try:
            with open(p, "rb") as f:
                head = f.read(8)
        except OSError:
            continue
        if len(head) < 8:
            continue
        magic, second = struct.unpack(">II", head)
        if not (magic in THIN or (magic in FAT and 0 < second < 32)):
            continue
        n += 1
        archs = subprocess.run(["lipo", "-archs", p], capture_output=True, text=True).stdout.split()
        if want not in archs:
            bad.append("%s：%s" % (os.path.relpath(p, app), " ".join(archs) or "?"))
if bad:
    print("\n".join("    " + b for b in bad[:30]))
    sys.exit(1)
print("  %d 个 Mach-O 都含 %s" % (n, want))
PY
  ok "架构核对：$(lipo -archs "$1/Contents/MacOS/${MAIN_BINARY}")（壳）· $(lipo -archs "$1/Contents/MacOS/${NODE_BINARY}")（cpm-node）"
}

# ── 7. 签名（由内而外） ─────────────────────────────────────
# 0.2.70 踩的坑：Apple 时间戳服务瞬时不可用（`The timestamp service is not available.`），
# codesign 对那两个文件整个失败、文件仍带着上游的 adhoc linker 签名。而当时这里
# ① 把 codesign 接进管道、退出码被 grep 吃掉，② 只用 `--verify --strict` 兜底——
# 它验的是「签名自洽」，adhoc 签名照样通过，于是两个 .node 以未签名状态进了包，
# 一路过了 `--verify --deep --strict`，10 分钟后才被 Apple 公证打回。
# 所以：退出码要认（PIPESTATUS），时间戳失败要重试，签完还要核「确实是我们的身份」。
sign_one() { # sign_one <路径> [entitlements]
  local args=(--force --options runtime --sign "${SIGN_ID}")
  if [ "${ADHOC}" = "1" ]; then args+=(--timestamp=none); else args+=(--timestamp); fi
  [ -n "${2:-}" ] && args+=(--entitlements "$2")
  local out rc attempt=1
  while :; do
    out="$(/usr/bin/codesign "${args[@]}" "$1" 2>&1)"; rc=$?
    [ "${rc}" = "0" ] && break
    # 时间戳服务抽风是网络瞬时故障，退避重试；其它错误直接失败
    if grep -q 'timestamp service is not available' <<<"${out}" && [ "${attempt}" -lt 5 ]; then
      warn "时间戳服务暂时不可用，${attempt}/4 重试：${1##*/}"
      attempt=$((attempt + 1)); sleep $((attempt * 5)); continue
    fi
    printf '%s\n' "${out}" | sed 's/^/    /' >&2
    die "签名失败（codesign 退出码 ${rc}）：$1"
  done
  printf '%s\n' "${out}" | grep -v ': replacing existing signature$' | grep -v '^$' || true
  /usr/bin/codesign --verify --strict "$1" 2>/dev/null || die "签名校验失败：$1"
  # --verify 只验自洽：adhoc / linker-signed 也能过。真正要确认的是「签上了我们的身份」。
  if [ "${ADHOC}" != "1" ]; then
    local info; info="$(/usr/bin/codesign -dvv "$1" 2>&1)"
    grep -q "Authority=${SIGN_ID}" <<<"${info}" || die "签名身份不对（期望 ${SIGN_ID}）：$1"
    grep -q 'Timestamp=' <<<"${info}" || die "签名没有安全时间戳（公证会被打回）：$1"
  fi
}

sign_app() {
  step "签名（${SIGN_MODE}）"
  local list n=0 f
  list="$(mktemp)"
  # payload 里所有 Mach-O 实体文件（.node / .dylib / 可执行文件；软链跳过，签的是它指向的实体）。
  # 按文件头魔数判断（逐个跑 file 太慢：payload 有四千多个文件）
  python3 - "${APP}/Contents/Resources/app" >"${list}" <<'PY'
import os, struct, sys
THIN = {0xFEEDFACE, 0xFEEDFACF, 0xCEFAEDFE, 0xCFFAEDFE}
FAT = {0xCAFEBABE, 0xCAFEBABF, 0xBEBAFECA}
out = []
for dirpath, _dirs, files in os.walk(sys.argv[1]):
    for name in files:
        p = os.path.join(dirpath, name)
        if os.path.islink(p):
            continue
        try:
            with open(p, "rb") as f:
                head = f.read(8)
        except OSError:
            continue
        if len(head) < 8:
            continue
        magic, second = struct.unpack(">II", head)
        # 0xCAFEBABE 也是 Java class 的魔数：fat Mach-O 第二个字是架构数（很小），class 文件那里是版本号
        if magic in THIN or (magic in FAT and 0 < second < 32):
            out.append(p)
sys.stdout.buffer.write(b"".join(p.encode() + b"\0" for p in sorted(out)))
PY
  local pybin="${APP}/Contents/Resources/app/runtime/python/bin/" py_n=0
  while IFS= read -r -d '' f; do
    case "${f}" in
      # 内置 Python 解释器：与 cpm-node 同一份权限（JIT / 未签名可执行内存 / 关闭库校验——ctypes 回调、第三方扩展要用）
      "${pybin}"*) sign_one "${f}" "${SRC_TAURI}/entitlements/node.plist"; py_n=$((py_n + 1)) ;;
      *) sign_one "${f}" ;;
    esac
    n=$((n + 1))
  done <"${list}"
  rm -f "${list}"
  [ "${py_n}" -ge 1 ] || die "payload 里没找到 runtime/python/bin 下的 Python 解释器"
  ok "payload 内 Mach-O：${n} 个已签名（其中 runtime/python/bin 下 ${py_n} 个用 node.plist 权限）"
  grep -q 'com.apple.security.cs.allow-jit' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${pybin}python${PY_MINOR}" 2>/dev/null)" \
    || die "runtime/python/bin/python${PY_MINOR} 缺 node.plist 权限"
  [ -f "${APP}/Contents/Resources/cua-helper" ] && sign_one "${APP}/Contents/Resources/cua-helper" "${SRC_TAURI}/entitlements/cua-helper.plist"
  if [ -f "${APP}/Contents/Resources/cua-helper" ]; then
    grep -q 'com.apple.security.automation.apple-events' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${APP}/Contents/Resources/cua-helper" 2>/dev/null)" \
      || die "cua-helper 缺 apple-events 权限（NSAppleScript 控制音量 / 媒体键会被拒绝）"
    grep -q 'com.apple.security.device.audio-input' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${APP}/Contents/Resources/cua-helper" 2>/dev/null)" \
      || die "cua-helper 缺 audio-input 权限（麦克风授权查询会被拒）"
  fi
  sign_one "${APP}/Contents/MacOS/${NODE_BINARY}" "${SRC_TAURI}/entitlements/node.plist"
  ok "MacOS/${NODE_BINARY}（node.plist：JIT / 可执行内存 / 关闭库校验）"
  sign_one "${APP}/Contents/MacOS/${MAIN_BINARY}" "${SRC_TAURI}/entitlements/app.plist"
  sign_one "${APP}" "${SRC_TAURI}/entitlements/app.plist"
  ok "${APP_NAME}（app.plist：麦克风 / 摄像头 / 定位 / Apple 事件）"
  /usr/bin/codesign --verify --deep --strict --verbose=2 "${APP}" 2>&1 | tail -2 | sed 's/^/    /'
  /usr/bin/codesign --verify --deep --strict "${APP}" 2>/dev/null || die ".app 签名校验失败"
  grep -q 'com.apple.security.cs.allow-jit' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${APP}/Contents/MacOS/${NODE_BINARY}" 2>/dev/null)" \
    || die "cpm-node 缺 allow-jit 权限（hardened runtime 下 V8 起不来）"
  grep -q 'com.apple.security.device.audio-input' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${APP}" 2>/dev/null)" \
    || die ".app 缺 audio-input 权限（麦克风会被静默拒绝）"
  grep -q 'com.apple.security.automation.apple-events' <<<"$(/usr/bin/codesign -d --entitlements - --xml "${APP}" 2>/dev/null)" \
    || die ".app 缺 apple-events 权限（自动化控制其他 App 会被拒绝）"
  if [ "${ADHOC}" = "0" ]; then
    # 空的期望值会让下面的 grep 退化成「只要有 TeamIdentifier= 就算过」——宁可在这里停下来要人把 Team ID 说清楚
    [ -n "${TEAM_ID_EXPECTED}" ] || die "没能从签名身份里取到 Team ID（CPM_SIGN_IDENTITY=${SIGN_IDENTITY}）：用 CPM_TEAM_ID 指定自己的 10 位 Team ID 再重试"
    grep -q "TeamIdentifier=${TEAM_ID_EXPECTED}" <<<"$(/usr/bin/codesign -dv "${APP}" 2>&1)" || die ".app 的 TeamIdentifier 不是 ${TEAM_ID_EXPECTED}"
    grep -q 'flags=0x10000(runtime)' <<<"$(/usr/bin/codesign -dv "${APP}" 2>&1)" || die ".app 没开 hardened runtime"
  fi
  ok "codesign --verify --deep --strict 通过"
}

# ── 7b. 签名后在 .app 里真跑随包运行时 ─────────────────────
# PATH 只留 runtime/bin 与系统目录、HOME 用临时目录：模拟用户机器上没装 node / Python 的情况。
# 跑完再验一次签名——哪个进程往 .app 里写了东西（.pyc、npm 缓存、全局安装），封印当场就破。
verify_signed_runtime() {
  step "随包运行时（签名后的 .app 里真跑）"
  local res="${APP}/Contents/Resources/app" rbin tmp out want got
  rbin="${res}/runtime/bin"
  want="$(cd "${APP}/Contents/MacOS" && pwd -P)/${NODE_BINARY}"
  got="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${rbin}/node")"
  [ "${got}" = "${want}" ] || die "runtime/bin/node 没指向 Contents/MacOS/${NODE_BINARY}（实际 ${got}）"
  tmp="$(mktemp -d /tmp/cpm-runtime-check.XXXXXX)"
  if ! out="$(cd "${tmp}" && env -i HOME="${tmp}" PATH="${rbin}:/usr/bin:/bin" LANG=en_US.UTF-8 /bin/sh -c '
      set -e
      echo "node   $(node --version)（$(command -v node)）"
      echo "npm    $(npm --version)"
      echo "npx    $(npx --version)"
      /usr/bin/env node -e "console.log(\"#!/usr/bin/env node → \" + process.execPath)"
      python3 -c "import sys, ssl, sqlite3, zoneinfo, dateutil; print(\"python3\", sys.version.split()[0], \"prefix\", sys.prefix, \"nousersite\", sys.flags.no_user_site)"
    ' 2>&1)"; then
    printf '%s\n' "${out}" | sed 's/^/    /' >&2
    rm -rf "${tmp}"
    die "签名后的 .app 里随包命令跑不起来"
  fi
  printf '%s\n' "${out}" | sed 's/^/    /'
  calc_check "${res}/runtime/python/bin/python3" "${res}/packages/core/dist/plugins/brain/calculate-worker.py" "签名后的 .app"
  rm -rf "${tmp}"
  /usr/bin/codesign --verify --deep --strict "${APP}" 2>/dev/null \
    || die "跑完随包运行时后 .app 签名失效：有进程往包里写了文件（.pyc / npm 缓存 / 全局安装？）"
  ok "runtime/bin 的 node / npm / npx / python3 在签名后的 .app 里可用，跑完签名依然完整"
}

# ── 8. 公证 .app → DMG → 公证 DMG ─────────────────────────
notarize_app() {
  step "公证 .app"
  # 名字里必须带平台：公证日志按提交件的 basename 落在 **共用的** ${OUT_DIR}/notary 下
  # （lib.sh notarize_path），两个目标同时构建时同名文件会互相覆盖——轮询读到被另一档
  # 盖过的 json，status 解析不出来就误判成「公证未通过」（0.2.62 实际踩到：amd64 被判失败，
  # 而 Apple 侧那笔其实还在 In Progress）。带上平台名顺带让 notarytool history 分得清两档。
  local zip="${STAGE}/${ARTIFACT_SLUG}-${VERSION}-${DEPOT_PLATFORM}-app.zip"
  rm -f "${zip}"
  /usr/bin/ditto -c -k --keepParent "${APP}" "${zip}"
  notarize_path "${zip}" "${NOTARY_LOGS}"
  rm -f "${zip}"
  staple_retry "${APP}"
  xcrun stapler validate "${APP}" >/dev/null 2>&1 || die ".app 装订后 stapler validate 失败"
  /usr/bin/codesign --verify --deep --strict "${APP}" 2>/dev/null || die "装订后 .app 签名失效"
  ok ".app 已装订公证票"
}

make_dmg() {
  step "打 DMG"
  detach_stale_volumes "${DMG}"
  rm -rf "${DMG_ROOT}"; mkdir -p "${DMG_ROOT}" "${OUT_DIR}"
  ditto "${APP}" "${DMG_ROOT}/${APP_NAME}"
  ln -s /Applications "${DMG_ROOT}/Applications"
  rm -f "${DMG}" "${DMG}.sha256"
  /usr/bin/hdiutil create -volname "${DMG_VOLNAME}" -srcfolder "${DMG_ROOT}" -fs HFS+ -format UDZO \
    -imagekey zlib-level=9 -ov "${DMG}" >/dev/null || die "hdiutil create 失败"
  ls_unregister "${DMG_ROOT}/${APP_NAME}"
  rm -rf "${DMG_ROOT}"
  ok "$(basename "${DMG}")：$(human_size "$(file_size "${DMG}")")"
  if [ "${ADHOC}" = "0" ]; then
    /usr/bin/codesign --force --timestamp --sign "${SIGN_ID}" "${DMG}" 2>&1 | grep -v 'replacing existing signature' || true
    /usr/bin/codesign --verify --strict "${DMG}" 2>/dev/null || die "DMG 签名失败"
    ok "DMG 已签名"
  fi
}

notarize_dmg() {
  step "公证 DMG"
  notarize_path "${DMG}" "${NOTARY_LOGS}"
  staple_retry "${DMG}"
  xcrun stapler validate "${DMG}" >/dev/null 2>&1 || die "DMG 装订后 stapler validate 失败"
  ok "DMG 已装订公证票"
}

gate() {
  step "门禁"
  if [ "${ADHOC}" = "1" ]; then
    verify_dmg "${DMG}" --adhoc
  elif [ "${NOTARIZE}" = "0" ]; then
    verify_dmg "${DMG}" --signed
  else
    verify_dmg "${DMG}"
  fi
}

finish() {
  step_end
  local sha size
  sha="$(sha256_of "${DMG}")"
  size="$(file_size "${DMG}")"
  printf '%s  %s\n' "${sha}" "$(basename "${DMG}")" >"${DMG}.sha256"
  step "收尾：清理中间产物"
  ls_unregister "${APP}" "${BUILT}"
  if [ "${KEEP_STAGE}" = "0" ]; then
    rm -rf "${SRC}" "${ASSEMBLE}" "${DMG_ROOT}" "${STAGE}/python-src"
    ok "已删除组装目录里的 ${APP_NAME}（装机一律用 DMG）"
  else
    warn "保留中间目录 ${STAGE}（--keep-stage）：${APP} 是组装目录，别从这里打开——装机一律用 DMG（已从 LaunchServices 注销）"
  fi
  ls_purge_stale
  ls_report_residue
  step_summary
  printf '\n%s产物%s\n' "${C_BOLD}" "${C_RESET}"
  echo "  ${DMG}"
  echo "  大小   ${size} 字节（$(human_size "${size}")）"
  echo "  sha256 ${sha}"
  echo "  签名   ${SIGN_MODE}$([ "${NOTARIZE}" = "1" ] && echo '，.app 与 DMG 均已公证并装订' || echo '，未公证（只能本机自测）')"
}

# ════════════════════════════════════════════════════════════
# Linux / Windows（--target linux-amd64 | windows-amd64）：只在 Linux 构建镜像里跑（desktop/ci/linux-build.Dockerfile）
# 安装布局（与壳 main.rs 的 bundled_layout 一致）：<根>/cpm-harness[.exe]、<根>/cpm-node[.exe]、<根>/resources/app/
# ════════════════════════════════════════════════════════════
EXE_SUFFIX=""; [ "${TARGET_OS}" = "windows" ] && EXE_SUFFIX=".exe"
SHELL_BIN=""

preflight_portable() {
  [ "$(uname -s)" = "Linux" ] || die "${TARGET} 只能在 Linux 构建镜像里构建：docker build -f desktop/ci/linux-build.Dockerfile -t cpmod-desktop-build:local desktop/ci，再 docker run --rm -v \"\$PWD\":/src -w /src cpmod-desktop-build:local bash -lc 'bash desktop/scripts/build.sh --version ${VERSION} --target ${TARGET}'"
  [ "$(uname -m)" = "x86_64" ] || die "Linux 构建机应是 x86_64（当前 $(uname -m)）"
  need git "apt install git"; need python3 "apt install python3"; need curl "apt install curl"
  need pnpm "npm i -g pnpm@11.7.0"; need npm "Node 自带"; need cargo "rustup"; need unzip "apt install unzip"
  need file "apt install file"; need readelf "apt install binutils"; need xz "apt install xz-utils"
  case "${TARGET}" in
    linux-amd64) need dpkg-deb "apt install dpkg-dev" ;;
    windows-amd64)
      need makensis "apt install nsis"
      cargo xwin --version >/dev/null 2>&1 || die "缺 cargo-xwin（cargo install cargo-xwin）"
      rustup target list --installed 2>/dev/null | grep -qx "${RUST_TRIPLE}" || die "rust target ${RUST_TRIPLE} 没装（rustup target add ${RUST_TRIPLE}）" ;;
  esac
  NOTARIZE=0
  [ "${ADHOC}" = "1" ] && warn "--adhoc 对 ${TARGET} 不起作用（Linux / Windows 包不签名）"
  ok "$( (. /etc/os-release 2>/dev/null && echo "${PRETTY_NAME}") || uname -sr) $(uname -m) · $(rustc -V | awk '{print $1" "$2}') · pnpm $(pnpm -v)$([ "${TARGET}" = "windows-amd64" ] && echo " · $(makensis -VERSION) · $(cargo xwin --version 2>/dev/null | head -1)")"
  warn "${TARGET} 的包不签名：Linux 靠 depot 的 sha256；Windows 没有代码签名证书（SmartScreen 会提示「未知发布者」）"
  local avail_kb
  mkdir -p "${CACHE_DIR}" "${OUT_DIR}"
  avail_kb="$(df -Pk "${CACHE_DIR}" | awk 'NR==2{print $4}')"
  [ "${avail_kb}" -ge $((6 * 1024 * 1024)) ] || die "磁盘剩余 $((avail_kb / 1024)) MB，至少要 6 GB（${CACHE_DIR}）"
  ok "磁盘剩余 $((avail_kb / 1024 / 1024)) GB"
}

build_shell_portable() {
  local runner=() tdir want
  [ "${TARGET_OS}" = "windows" ] && runner=(--runner cargo-xwin)
  step "tauri build --no-bundle --target ${RUST_TRIPLE}${runner[*]:+ ${runner[*]}}"
  (export PATH="${NODE_HOME}/bin:${PATH}"; cd "${DESKTOP_DIR}" && { [ -d node_modules/@tauri-apps/cli ] || npm ci --no-audit --no-fund; }) || die "npm ci 失败"
  (export PATH="${NODE_HOME}/bin:${PATH}"; cd "${DESKTOP_DIR}" && npx --no-install tauri build --no-bundle --target "${RUST_TRIPLE}" ${runner[@]+"${runner[@]}"}) \
    || die "tauri build 失败"
  tdir="${CARGO_TARGET_DIR:-${SRC_TAURI}/target}"
  SHELL_BIN="${tdir}/${RUST_TRIPLE}/release/${MAIN_BINARY}${EXE_SUFFIX}"
  [ -f "${SHELL_BIN}" ] || die "没有产出 ${SHELL_BIN}"
  case "${TARGET_OS}" in
    windows) want='PE32\+ executable \(GUI\) x86-64' ;;
    *) want='ELF 64-bit LSB (pie )?executable, x86-64' ;;
  esac
  file -b "${SHELL_BIN}" | grep -Eq "${want}" || die "壳不是预期的格式：$(file -b "${SHELL_BIN}")"
  ok "${MAIN_BINARY}${EXE_SUFFIX}：$(human_size "$(file_size "${SHELL_BIN}")")（$(file -b "${SHELL_BIN}" | cut -c1-70)）"
}

assemble_portable() {
  step "组装安装目录（${TARGET}）"
  rm -rf "${STAGE}/assemble"
  mkdir -p "${PORTABLE_ROOT}/resources"
  cp "${SHELL_BIN}" "${PORTABLE_ROOT}/${MAIN_BINARY}${EXE_SUFFIX}"
  cp "${TNODE}" "${PORTABLE_ROOT}/${NODE_BINARY}${EXE_SUFFIX}"
  chmod 755 "${PORTABLE_ROOT}/${MAIN_BINARY}${EXE_SUFFIX}" "${PORTABLE_ROOT}/${NODE_BINARY}${EXE_SUFFIX}"
  copy_licenses "${PORTABLE_ROOT}/resources/licenses"
  copy_tree "${PAYLOAD}" "${PORTABLE_ROOT}/resources/app"
  # 所有人可读、目录可进（pnpm 存储里拷来的文件权限五花八门；.deb 装到 /opt 后普通用户要读得到）
  chmod -R u+rwX,go+rX,go-w "${PORTABLE_ROOT}"
  if [ "${TARGET_OS}" = "linux" ]; then
    local want got
    want="$(cd "${PORTABLE_ROOT}" && pwd -P)/${NODE_BINARY}"
    got="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${PORTABLE_ROOT}/resources/app/runtime/bin/node")"
    [ "${got}" = "${want}" ] || die "runtime/bin/node 没指向 <根>/${NODE_BINARY}（实际 ${got}）"
  else
    [ -z "$(find "${PORTABLE_ROOT}" -type l -print -quit)" ] || die "Windows 安装目录里有软链：$(find "${PORTABLE_ROOT}" -type l | head -3)"
  fi
  ok "${PORTABLE_ROOT}：$(du -sh "${PORTABLE_ROOT}" | awk '{print $1}')，$(find "${PORTABLE_ROOT}" -type f | wc -l | tr -d ' ') 个文件"
}

# verify_portable_runtime：在组装好的 Linux 安装目录里真跑随包命令（PATH 只留 runtime/bin 与系统目录、HOME 用临时目录，
# 模拟用户机器上没装 node / Python），再按装好后的布局真跑一次 sidecar（契约命令，就绪 → 界面 200 → app/info）
verify_portable_runtime() {
  step "随包运行时与 sidecar（组装好的安装目录里真跑）"
  local res="${PORTABLE_ROOT}/resources/app" rbin tmp out
  rbin="${res}/runtime/bin"
  tmp="$(mktemp -d /tmp/cpm-runtime-check.XXXXXX)"
  if ! out="$(cd "${tmp}" && env -i HOME="${tmp}" PATH="${rbin}:/usr/bin:/bin" LANG=C.UTF-8 /bin/sh -c '
      set -e
      echo "node   $(node --version)（$(command -v node)）"
      echo "npm    $(npm --version)"
      echo "npx    $(npx --version)"
      /usr/bin/env node -e "console.log(\"#!/usr/bin/env node → \" + process.execPath)"
      python3 -c "import sys, ssl, sqlite3, zoneinfo, dateutil; print(\"python3\", sys.version.split()[0], \"prefix\", sys.prefix, \"nousersite\", sys.flags.no_user_site)"
    ' 2>&1)"; then
    printf '%s\n' "${out}" | sed 's/^/    /' >&2
    rm -rf "${tmp}"
    die "安装目录里随包命令跑不起来"
  fi
  printf '%s\n' "${out}" | sed 's/^/    /'
  calc_check "${res}/runtime/python/bin/python3" "${res}/packages/core/dist/plugins/brain/calculate-worker.py" "安装目录"
  rm -rf "${tmp}"
  # 按装好后的布局再冒烟一次：node = <根>/cpm-node，payload = <根>/resources/app
  local saved_payload="${PAYLOAD}" saved_node="${RUN_NODE}"
  PAYLOAD="${res}"; RUN_NODE="${PORTABLE_ROOT}/${NODE_BINARY}"
  smoke_test
  PAYLOAD="${saved_payload}"; RUN_NODE="${saved_node}"
  ok "随包 node / npm / npx / python3 与 sidecar 在安装布局下可用"
}

package_linux() {
  step "打包 .tar.gz（便携）"
  rm -f "${LINUX_TGZ}" "${LINUX_TGZ}.sha256"
  tar --owner=0 --group=0 --numeric-owner -C "${STAGE}/assemble" -czf "${LINUX_TGZ}" "${LINUX_PKG_NAME}" || die "tar 失败"
  ok "$(basename "${LINUX_TGZ}")：$(human_size "$(file_size "${LINUX_TGZ}")")（解压后运行 ${LINUX_PKG_NAME}/${MAIN_BINARY}）"

  step "打包 .deb"
  local root="${STAGE}/deb-root" inst="/opt/${LINUX_PKG_NAME}" size sz
  rm -rf "${root}"; mkdir -p "${root}/DEBIAN" "${root}${inst}" "${root}/usr/bin" "${root}/usr/share/applications"
  copy_tree "${PORTABLE_ROOT}" "${root}${inst}"
  # /usr/bin/cpmo-desktop 用 sh 包装而不是软链：GTK 拿 argv[0] 当程序名（窗口类名 WM_CLASS），软链拉起时类名会变成
  # cpmo-desktop，与 .desktop 的 StartupWMClass=cpm-harness 对不上，任务栏 / Dock 把窗口和应用图标分成两个
  printf '#!/bin/sh\n# CPM-o Desktop 启动命令（.deb 安装）。由 desktop/scripts/build.sh 生成。\nexec %s "$@"\n' "${inst}/${MAIN_BINARY}" \
    >"${root}/usr/bin/${LINUX_PKG_NAME}"
  chmod 755 "${root}/usr/bin/${LINUX_PKG_NAME}"
  for sz in 32x32 128x128; do
    mkdir -p "${root}/usr/share/icons/hicolor/${sz}/apps"
    cp "${SRC_TAURI}/icons/${sz}.png" "${root}/usr/share/icons/hicolor/${sz}/apps/${LINUX_PKG_NAME}.png"
  done
  mkdir -p "${root}/usr/share/icons/hicolor/256x256/apps"
  cp "${SRC_TAURI}/icons/128x128@2x.png" "${root}/usr/share/icons/hicolor/256x256/apps/${LINUX_PKG_NAME}.png"
  cat >"${root}/usr/share/applications/${LINUX_PKG_NAME}.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=${PRODUCT_NAME}
Comment=O5 双工前后台委派桌面客户端
Exec=${inst}/${MAIN_BINARY}
Icon=${LINUX_PKG_NAME}
Terminal=false
Categories=Development;Utility;
StartupWMClass=${MAIN_BINARY}
DESKTOP
  size="$(du -sk "${root}" | awk '{print $1}')"
  # Maintainer / Homepage 随产物发给用户，**脚本里不内置**：由 CPM_PACKAGE_MAINTAINER / CPM_HOMEPAGE_URL 注入
  # （与 NSIS 的 PUBLISHER/HOMEPAGE、关于页的产品首页同一组值）。Maintainer 是 Debian 的必填字段，
  # 不给就用一个明显是占位的地址（.invalid 是 RFC 2606 保留给「这不是真地址」的顶级域），不冒用任何人的名字。
  local maintainer homepage
  maintainer="${CPM_PACKAGE_MAINTAINER:-${PRODUCT_NAME} contributors <noreply@invalid>}"
  homepage="${CPM_HOMEPAGE_URL:-}"
  # 运行库：WebKitGTK 4.1 / GTK 3（壳）、glibc ≥ 2.34（壳按 Ubuntu 22.04 构建）、libstdc++（Node / 原生模块）
  cat >"${root}/DEBIAN/control" <<CONTROL
Package: ${LINUX_PKG_NAME}
Version: ${VERSION}
Architecture: amd64
Maintainer: ${maintainer}
Installed-Size: ${size}
Depends: libc6 (>= 2.34), libstdc++6, libgtk-3-0, libwebkit2gtk-4.1-0
Recommends: xdg-utils, fonts-noto-cjk | fonts-wqy-microhei | fonts-wqy-zenhei
Section: devel
Priority: optional
CONTROL
  # Homepage 是可选字段：没有就整行不写（control 里留空行会被当成段落结束，整个文件就坏了）
  if [ -n "${homepage}" ]; then
    printf 'Homepage: %s\n' "${homepage}" >>"${root}/DEBIAN/control"
  fi
  # Description 放最后：它的续行（行首一个空格）必须紧跟在它后面
  cat >>"${root}/DEBIAN/control" <<CONTROL
Description: ${PRODUCT_NAME}
 O5 双工前后台委派桌面客户端：内置 Node 运行时与本机服务，开箱即用。
 数据目录 ~/.cpm-harness（卸载不删）。
CONTROL
  cat >"${root}/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true
exit 0
POSTINST
  cp "${root}/DEBIAN/postinst" "${root}/DEBIAN/postrm"
  chmod 755 "${root}/DEBIAN/postinst" "${root}/DEBIAN/postrm"
  chmod -R u+rwX,go+rX,go-w "${root}"
  rm -f "${DEB}" "${DEB}.sha256"
  dpkg-deb --root-owner-group -Zxz --build "${root}" "${DEB}" >/dev/null || die "dpkg-deb --build 失败"
  rm -rf "${root}"
  ok "$(basename "${DEB}")：$(human_size "$(file_size "${DEB}")")（装到 ${inst}，命令 ${LINUX_PKG_NAME}）"
}

# verify_deb <deb>：发布前门禁（Linux 上）——控制字段、文件清单、包内 app-version.json 版本、渠道
verify_deb() {
  local deb="$1" tmp v pv ch
  info "门禁：$(basename "${deb}")"
  [ "$(dpkg-deb -f "${deb}" Package)" = "${LINUX_PKG_NAME}" ] || die ".deb 的 Package 不是 ${LINUX_PKG_NAME}"
  v="$(dpkg-deb -f "${deb}" Version)"
  [ "${v}" = "${VERSION}" ] || die ".deb 的 Version 是 ${v}，不是 ${VERSION}"
  [ "$(dpkg-deb -f "${deb}" Architecture)" = "amd64" ] || die ".deb 的 Architecture 不是 amd64"
  tmp="$(mktemp -d /tmp/cpm-deb-verify.XXXXXX)"
  dpkg-deb -x "${deb}" "${tmp}" || die "dpkg-deb -x 失败"
  local inst="${tmp}/opt/${LINUX_PKG_NAME}"
  [ -x "${inst}/${MAIN_BINARY}" ] && [ -x "${inst}/${NODE_BINARY}" ] && [ -f "${inst}/resources/app/packages/admin-server/dist/desktop.js" ] \
    || die ".deb 里缺壳 / cpm-node / sidecar 入口"
  grep -q "^exec /opt/${LINUX_PKG_NAME}/${MAIN_BINARY} \"\$@\"$" "${tmp}/usr/bin/${LINUX_PKG_NAME}" 2>/dev/null \
    || die "/usr/bin/${LINUX_PKG_NAME} 不是指向 /opt/${LINUX_PKG_NAME}/${MAIN_BINARY} 的启动包装"
  pv="$(json_get "${inst}/resources/app/app-version.json" 'd["version"]')"
  ch="$(json_get "${inst}/resources/app/app-version.json" 'd["channel"]')"
  [ "${pv}" = "${VERSION}" ] || die "包内 app-version.json 的版本是 ${pv}"
  [ "${ch}" = "linux-amd64" ] || die "包内 app-version.json 的渠道是 ${ch}"
  [ "$("${inst}/${NODE_BINARY}" --version)" = "v${NODE_VERSION}" ] || die "包内 cpm-node 跑不起来"
  rm -rf "${tmp}"
  ok ".deb：${LINUX_PKG_NAME} ${v} amd64 · app-version.json ${pv}（${ch}）· cpm-node v${NODE_VERSION}"
}

package_windows() {
  step "打包 NSIS 安装器"
  local nsi="${DESKTOP_DIR}/ci/windows/installer.nsi" log="${STAGE}/logs/makensis.log"
  [ -f "${nsi}" ] || die "没有 ${nsi}"
  mkdir -p "${STAGE}/logs"
  rm -f "${WIN_SETUP}" "${WIN_SETUP}.sha256"
  # 署名与首页：写进每个 Windows 用户注册表的那几条，由环境变量注入；没给就一条都不写（见 installer.nsi 文件头）
  local brand=()
  [ -n "${CPM_HOMEPAGE_URL:-}" ] && brand+=(-DHOMEPAGE="${CPM_HOMEPAGE_URL}")
  [ -n "${CPM_PUBLISHER:-}" ] && brand+=(-DPUBLISHER="${CPM_PUBLISHER}")
  [ -n "${CPM_COPYRIGHT:-}" ] && brand+=(-DCOPYRIGHT="${CPM_COPYRIGHT}")
  # EstimatedSize（卸载项里显示的安装大小）改为构建期算好传进去：安装器装完后 ${GetSize} 扫 $INSTDIR
  # 要遍历 ~3 万个文件、交互安装会冻结十几分钟（issue #10），见 installer.nsi 的 ESTIMATED_SIZE_KB。
  local est_kb
  est_kb="$(du -sk "${PORTABLE_ROOT}" | awk '{print $1}')" || die "du ${PORTABLE_ROOT} 失败，算不出 EstimatedSize"
  # 必须在 UTF-8 locale 下跑：payload 里有非 ASCII 文件名时，POSIX locale 下的 makensis 3.08 会段错误
  LC_ALL=C.UTF-8 makensis -V2 -INPUTCHARSET UTF8 -DSRC_DIR="${PORTABLE_ROOT}" -DVERSION="${VERSION}" -DOUTFILE="${WIN_SETUP}" \
    -DESTIMATED_SIZE_KB="${est_kb}" ${brand[@]+"${brand[@]}"} "${nsi}" \
    >"${log}" 2>&1 || { tail -30 "${log}" | sed 's/^/    /' >&2; die "makensis 失败（完整输出：${log}）"; }
  [ -f "${WIN_SETUP}" ] || die "makensis 没有产出 ${WIN_SETUP}"
  ok "$(basename "${WIN_SETUP}")：$(human_size "$(file_size "${WIN_SETUP}")")（$(file -b "${WIN_SETUP}" | cut -c1-60)）"
}

# verify_windows <安装目录> <安装器>：Windows 只能静态检查——PE 结构与导入 DLL、payload 完整、路径长度（MAX_PATH）
verify_windows() {
  step "门禁（静态）：Windows 安装目录与安装器"
  python3 - "$1" "$2" "${VERSION}" <<'PY' || die "Windows 包静态检查没过"
import json, os, struct, sys
root, setup, ver = sys.argv[1:4]
def pe(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:2] != b"MZ": return None
    off = struct.unpack_from("<I", data, 0x3C)[0]
    if data[off:off+4] != b"PE\0\0": return None
    machine = struct.unpack_from("<H", data, off + 4)[0]
    nsec = struct.unpack_from("<H", data, off + 6)[0]
    optsz = struct.unpack_from("<H", data, off + 20)[0]
    opt = off + 24
    magic = struct.unpack_from("<H", data, opt)[0]
    subsystem = struct.unpack_from("<H", data, opt + 68)[0]
    # 导入表：数据目录第 1 项（PE32+：数据目录从 opt+112 开始）
    ddir = opt + (112 if magic == 0x20B else 96)
    imp_rva = struct.unpack_from("<I", data, ddir + 8)[0]
    secs = []
    for i in range(nsec):
        so = opt + optsz + i * 40
        va, vs, raw = struct.unpack_from("<III", data, so + 12)[0], struct.unpack_from("<I", data, so + 8)[0], struct.unpack_from("<I", data, so + 20)[0]
        secs.append((va, max(vs, struct.unpack_from("<I", data, so + 16)[0]), raw))
    def rva2off(rva):
        for va, sz, raw in secs:
            if va <= rva < va + sz: return rva - va + raw
        return None
    dlls = []
    o = rva2off(imp_rva) if imp_rva else None
    while o is not None and o + 20 <= len(data):
        name_rva = struct.unpack_from("<I", data, o + 12)[0]
        if name_rva == 0: break
        no = rva2off(name_rva)
        dlls.append(data[no:data.index(b"\0", no)].decode("ascii", "replace"))
        o += 20
    return {"machine": machine, "pe32plus": magic == 0x20B, "subsystem": subsystem, "dlls": dlls}
bad = []
exe = pe(os.path.join(root, "cpm-harness.exe"))
node = pe(os.path.join(root, "cpm-node.exe"))
for name, info, sub in (("cpm-harness.exe", exe, 2), ("cpm-node.exe", node, 3)):
    if not info or info["machine"] != 0x8664 or not info["pe32plus"]:
        bad.append("%s 不是 PE32+ x86-64" % name); continue
    if info["subsystem"] != sub:
        bad.append("%s 子系统是 %d（期望 %d：%s）" % (name, info["subsystem"], sub, "GUI" if sub == 2 else "控制台"))
    print("  %s：PE32+ x86-64，子系统 %s，导入 %s" % (name, "GUI" if info["subsystem"] == 2 else "控制台", ", ".join(sorted(info["dlls"], key=str.lower))))
system_ok = {"kernel32", "user32", "gdi32", "advapi32", "shell32", "ole32", "oleaut32", "comctl32", "comdlg32", "ws2_32",
             "bcrypt", "crypt32", "ntdll", "userenv", "dwmapi", "uxtheme", "shlwapi", "version", "winmm", "iphlpapi",
             "psapi", "secur32", "dbghelp", "powrprof", "propsys", "setupapi", "imm32", "winspool", "rpcrt4", "uiautomationcore",
             "msimg32", "dxgi", "d3d11", "d2d1", "dwrite", "windowscodecs", "gdiplus", "ncrypt", "netapi32", "wtsapi32", "mpr", "oleacc", "shcore", "api-ms-win-core-synch-l1-2-0", "bcryptprimitives"}
if exe:
    odd = [d for d in exe["dlls"] if d.lower().rsplit(".", 1)[0] not in system_ok and not d.lower().startswith(("api-ms-win-", "ext-ms-"))]
    if odd:
        bad.append("cpm-harness.exe 依赖非系统 DLL：%s（目标机器上没有就起不来）" % ", ".join(odd))
app = os.path.join(root, "resources", "app")
for f in ("app-version.json", "packages/admin-server/dist/desktop.js", "apps/admin-web/dist/index.html", "apps/coding-web/dist/index.html",
          "runtime/python/python.exe", "runtime/bin/node.cmd", "runtime/npm/bin/npm-cli.js"):
    if not os.path.isfile(os.path.join(app, f)):
        bad.append("缺 resources/app/" + f)
av = json.load(open(os.path.join(app, "app-version.json")))
if av.get("version") != ver or av.get("channel") != "windows-amd64":
    bad.append("app-version.json 版本 / 渠道不对：%s / %s" % (av.get("version"), av.get("channel")))
# MAX_PATH：缺省安装目录 C:\Users\<20 字符用户名>\AppData\Local\Programs\CPM-o Desktop\ 约 70 字符；NSIS 解压不支持 \\?\ 长路径
prefix = len(r"C:\Users\aaaaaaaaaaaaaaaaaaaa\AppData\Local\Programs\CPM-o Desktop" + "\\")
longest, n, links = "", 0, 0
for d, dirs, files in os.walk(root):
    for x in dirs + files:
        p = os.path.join(d, x)
        if os.path.islink(p): links += 1
        rel = os.path.relpath(p, root)
        if len(rel) > len(longest): longest = rel
    n += len(files)
if links: bad.append("安装目录里有 %d 个软链" % links)
total = prefix + len(longest)
print("  %d 个文件；最长相对路径 %d 字符（加缺省安装目录约 %d < 260）：%s" % (n, len(longest), total, longest))
if total >= 250:
    bad.append("最长路径约 %d 字符，接近 / 超过 MAX_PATH 260：%s" % (total, longest))
setup_pe = pe(setup)
if not setup_pe or setup_pe["machine"] not in (0x14C, 0x8664):
    bad.append("安装器不是 PE 可执行文件")
else:
    print("  安装器：PE（%s），%.1f MB" % ("x86" if setup_pe["machine"] == 0x14C else "x64", os.path.getsize(setup) / 1048576))
if bad:
    print("\n".join("  ✗ " + b for b in bad))
    sys.exit(1)
PY
  ok "Windows 静态检查通过（没有在 Windows 上实跑：启动、WebView2、原生模块加载都未验证）"
}

finish_portable() {
  step_end
  local f sha files=()
  case "${TARGET}" in
    linux-amd64) files=("${DEB}" "${LINUX_TGZ}") ;;
    windows-amd64) files=("${WIN_SETUP}") ;;
  esac
  for f in "${files[@]}"; do
    printf '%s  %s\n' "$(sha256_of "${f}")" "$(basename "${f}")" >"${f}.sha256"
  done
  step "收尾：清理中间产物"
  if [ "${KEEP_STAGE}" = "0" ]; then
    rm -rf "${SRC}" "${STAGE}/assemble" "${STAGE}/python-src" "${STAGE}/python-host"
    ok "已删除组装目录"
  else
    warn "保留中间目录 ${STAGE}（--keep-stage）"
  fi
  step_summary
  printf '\n%s产物（%s）%s\n' "${C_BOLD}" "$(platform_label)" "${C_RESET}"
  for f in "${files[@]}"; do
    echo "  ${f}"
    echo "    大小   $(file_size "${f}") 字节（$(human_size "$(file_size "${f}")")）"
    echo "    sha256 $(awk '{print $1}' "${f}.sha256")"
  done
  echo "  签名   无（$([ "${TARGET_OS}" = "windows" ] && echo 'Windows 未签名：SmartScreen 会提示「未知发布者」' || echo 'Linux 包靠 depot 的 sha256 校验')）"
}

main() {
  preflight
  sync_version
  ensure_node
  node22_env
  if [ "${SKIP_PAYLOAD}" = "1" ]; then
    step "payload（复用）"
    [ -f "${STAMP}" ] && [ -d "${PAYLOAD}/node_modules" ] || die "没有可复用的 payload（先完整构建一次）"
    ok "复用 ${PAYLOAD}（commit $(json_get "${STAMP}" 'd["commit"][:12]')，构建于 $(json_get "${STAMP}" 'd["builtAt"]')）"
    [ -n "$(json_get "${STAMP}" 'd.get("python", "")')" ] && [ -d "${PAYLOAD}/runtime/bin" ] && [ -d "${PAYLOAD}/models" ] \
      || die "复用的 payload 没有随包依赖（runtime/、models/，旧版脚本构建的），去掉 --skip-payload 重建"
    target_node_env
    if [ "${TARGET}" = "windows-amd64" ]; then
      verify_natives_static "${PAYLOAD}" "复用的 payload"
    else
      verify_natives "${PAYLOAD}" "复用的 payload" || die "复用的 payload 原生模块不可用，去掉 --skip-payload 重建"
    fi
    verify_runtime "${PAYLOAD}" "复用的 payload"
  else
    build_payload
  fi
  write_app_version
  smoke_test
  if [ "${PAYLOAD_ONLY}" = "1" ]; then
    step_summary
    ok "payload 就绪：${PAYLOAD}（$(du -sh "${PAYLOAD}" | awk '{print $1}')）"
    return 0
  fi
  case "${TARGET_OS}" in
    linux)
      build_shell_portable
      assemble_portable
      verify_portable_runtime
      package_linux
      step "门禁"
      verify_deb "${DEB}"
      finish_portable
      return 0 ;;
    windows)
      build_shell_portable
      assemble_portable
      package_windows
      verify_windows "${PORTABLE_ROOT}" "${WIN_SETUP}"
      finish_portable
      return 0 ;;
  esac
  build_shell
  sign_app
  verify_signed_runtime
  [ "${NOTARIZE}" = "1" ] && notarize_app
  make_dmg
  [ "${NOTARIZE}" = "1" ] && notarize_dmg
  gate
  finish
}

main
