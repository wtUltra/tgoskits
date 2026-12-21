#!/usr/bin/env bash
set -euo pipefail

host_os="$(uname -s)"
host_arch="$(uname -m)"
if [[ "$host_os" != "Linux" ]]; then
    echo "error: apps/starry/gemini-cli prebuild requires a Linux host (got ${host_os}/${host_arch})" >&2
    exit 1
fi

app_dir="${STARRY_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
workspace="${STARRY_WORKSPACE:-$(cd "$app_dir/../../.." && pwd)}"
arch="${STARRY_ARCH:-x86_64}"
rootfs_img="${STARRY_ROOTFS:-}"
overlay_dir="${STARRY_OVERLAY_DIR:-}"
staging_root=""

GEMINI_VERSION="0.73.0"
GEMINI_SHA256="e0353318f007d18db3f66033f24d918e0b106ee1b19b904388117cfab06194d0"
GEMINI_URL="https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-${GEMINI_VERSION}.tgz"

asset_dir="$workspace/target/gemini-cli/assets/${GEMINI_VERSION}"
apk_cache_root="$workspace/target/gemini-cli/apk-cache"
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/starry-gemini-cli.XXXXXX")"
own_staging=1
declare -A base_lib_sha256=()

cleanup() {
    rm -rf "$tmp_dir"
    if [[ "$own_staging" -eq 1 && -n "$staging_root" ]]; then
        chmod -R u+rwX "$staging_root" 2>/dev/null || true
        rm -rf "$staging_root"
    fi
}
trap cleanup EXIT INT TERM

if [[ "$arch" != "x86_64" ]]; then
    echo "error: apps/starry/gemini-cli currently supports x86_64 only (got $arch)" >&2
    exit 1
fi
[[ -n "$overlay_dir" ]] || { echo "error: STARRY_OVERLAY_DIR is required" >&2; exit 1; }
[[ -n "$rootfs_img" ]]  || { echo "error: STARRY_ROOTFS is required" >&2; exit 1; }

# Always stage in container-local /tmp instead of $STARRY_STAGING_ROOT on WSL bind mounts
# so axbuild's post-run TempDir cleanup never stalls removing tens of thousands of files.
staging_root="$(mktemp -d "${TMPDIR:-/tmp}/starry-gemini-staging.XXXXXX")"

qemu_runner=""

find_qemu_runner() {
    local candidate
    for candidate in qemu-x86_64-static qemu-x86_64; do
        if command -v "$candidate" >/dev/null 2>&1; then
            command -v "$candidate"
            return 0
        fi
    done
    return 1
}

ensure_host_tools() {
    local missing=()
    local cmd
    for cmd in curl sha256sum tar install readelf debugfs truncate e2fsck resize2fs dumpe2fs; do
        command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
    done

    if [[ "$host_os" != "Linux" || "$host_arch" != "x86_64" ]]; then
        if qemu_runner="$(find_qemu_runner)"; then
            :
        else
            missing+=(qemu-x86_64-static)
        fi
    fi

    if [[ ${#missing[@]} -eq 0 ]]; then
        return
    fi

    if [[ "${TGOSKITS_PREBUILT_CONTAINER:-}" = 1 ]]; then
        echo "error: missing host dependencies in prepared container: ${missing[*]}" >&2
        exit 1
    fi
    echo "error: missing required host tools: ${missing[*]}" >&2
    exit 1
}

verify_sha256() {
    local expected="$1"
    local path="$2"
    local actual
    actual="$(sha256sum "$path" | awk '{print $1}')"
    [[ "$actual" = "$expected" ]]
}

prepare_gemini_asset() {
    local cached="$asset_dir/gemini-cli-${GEMINI_VERSION}.tgz"
    mkdir -p "$asset_dir"
    if [[ -f "$cached" ]] && verify_sha256 "$GEMINI_SHA256" "$cached"; then
        echo "prebuild: reusing cached @google/gemini-cli@${GEMINI_VERSION} (SHA-256 verified)"
    else
        echo "prebuild: downloading @google/gemini-cli@${GEMINI_VERSION}..."
        local tmp_tgz="$tmp_dir/gemini-cli.tgz"
        curl -fsSL "$GEMINI_URL" -o "$tmp_tgz"
        if ! verify_sha256 "$GEMINI_SHA256" "$tmp_tgz"; then
            echo "error: SHA-256 mismatch for downloaded $GEMINI_URL" >&2
            exit 1
        fi
        mv -f "$tmp_tgz" "$cached"
    fi

    local dst_root="$overlay_dir/usr/local/lib/gemini-cli"
    rm -rf "$dst_root"
    mkdir -p "$dst_root"
    tar -xzf "$cached" -C "$dst_root"
    [[ -f "$dst_root/package/bundle/gemini.js" ]] || {
        echo "error: extracted @google/gemini-cli missing package/bundle/gemini.js" >&2
        exit 1
    }

    mkdir -p "$overlay_dir/usr/local/bin"
    cat << 'WRAPPER' > "$overlay_dir/usr/local/bin/gemini"
#!/bin/sh
exec /usr/bin/node /usr/local/lib/gemini-cli/package/bundle/gemini.js "$@"
WRAPPER
    chmod 0755 "$overlay_dir/usr/local/bin/gemini"
}

run_in_staging() {
    if [[ "$host_os" = "Linux" && "$host_arch" = "x86_64" ]]; then
        env -u LD_PRELOAD \
            SSL_CERT_FILE="$staging_root/etc/ssl/certs/ca-certificates.crt" \
            "$staging_root/lib/ld-musl-x86_64.so.1" \
            --library-path "$staging_root/lib:$staging_root/usr/lib:$staging_root/usr/local/lib" \
            "$@"
    else
        env -u LD_PRELOAD \
            QEMU_LD_PREFIX="$staging_root" \
            LD_LIBRARY_PATH="$staging_root/lib:$staging_root/usr/lib:$staging_root/usr/local/lib" \
            "$qemu_runner" -U LD_PRELOAD -L "$staging_root" "$@"
    fi
}

normalize_guest_path() {
    local path="$1"
    local part
    local -a raw=()
    local -a parts=()
    local IFS="/"
    read -ra raw <<< "$path"
    for part in "${raw[@]}"; do
        case "$part" in
            ""|".") continue ;;
            "..")
                if [[ ${#parts[@]} -gt 0 ]]; then
                    unset 'parts[${#parts[@]}-1]'
                fi
                ;;
            *) parts+=("$part") ;;
        esac
    done
    local joined=""
    for part in "${parts[@]}"; do
        joined+="/$part"
    done
    printf '%s\n' "${joined:-/}"
}

resolve_in_staging() {
    local gp
    gp="$(normalize_guest_path "$1")"
    local hops=0
    local target dir
    while [[ -L "$staging_root$gp" ]]; do
        hops=$((hops + 1))
        if [[ "$hops" -gt 40 ]]; then
            echo "error: too many symlink levels resolving $1 in staging" >&2
            exit 1
        fi
        target="$(readlink "$staging_root$gp")"
        if [[ "$target" == /* ]]; then
            gp="$(normalize_guest_path "$target")"
        else
            dir="${gp%/*}"
            [[ -n "$dir" ]] || dir="/"
            gp="$(normalize_guest_path "$dir/$target")"
        fi
    done
    printf '%s\n' "$gp"
}

snapshot_base_libs() {
    local d entry gp resolved
    local -a gps=()
    local -a targets=()
    for d in lib usr/lib usr/local/lib; do
        [[ -d "$staging_root/$d" ]] || continue
        for entry in "$staging_root/$d"/*.so*; do
            [[ -e "$entry" || -L "$entry" ]] || continue
            gp="/$d/${entry##*/}"
            resolved="$(resolve_in_staging "$gp")"
            [[ -f "$staging_root$resolved" ]] || continue
            gps+=("$gp")
            targets+=("$staging_root$resolved")
        done
    done
    if [[ ${#targets[@]} -eq 0 ]]; then
        return 0
    fi
    local -a hashes=()
    mapfile -t hashes < <(sha256sum "${targets[@]}" | awk '{print $1}')
    local i
    for ((i = 0; i < ${#gps[@]}; i++)); do
        base_lib_sha256["${gps[$i]}"]="${hashes[$i]}"
    done
}

lib_unchanged_from_base() {
    local gp="$1"
    local resolved_gp="$2"
    local prev="${base_lib_sha256[$gp]:-}"
    [[ -n "$prev" ]] || return 1
    local curr
    curr="$(sha256sum "$staging_root$resolved_gp" | awk '{print $1}')"
    [[ "$curr" = "$prev" ]]
}

copy_to_overlay() {
    local guest_path="$1"
    local mode="$2"
    local resolved_gp src dst
    resolved_gp="$(resolve_in_staging "$guest_path")"
    src="$staging_root$resolved_gp"
    dst="$overlay_dir$guest_path"
    [[ -f "$src" ]] || { echo "error: missing $guest_path in staging rootfs" >&2; exit 1; }
    install -Dm"$mode" "$src" "$dst"
}

copy_so_closure() {
    local pending=("$@")
    local seen=" "
    local gp resolved_gp lib d gp_lib resolved_lib
    while [[ ${#pending[@]} -gt 0 ]]; do
        gp="${pending[0]}"
        pending=("${pending[@]:1}")
        case "$seen" in
            *" $gp "*) continue ;;
        esac
        seen+="$gp "
        resolved_gp="$(resolve_in_staging "$gp")"
        while IFS= read -r lib; do
            case "$lib" in
                ""|ld-musl-*.so*|libc.musl-*.so*|libc.so*) continue ;;
            esac
            for d in lib usr/lib usr/local/lib; do
                gp_lib="/$d/$lib"
                if [[ -e "$staging_root$gp_lib" || -L "$staging_root$gp_lib" ]]; then
                    resolved_lib="$(resolve_in_staging "$gp_lib")"
                    [[ -f "$staging_root$resolved_lib" ]] || continue
                    if ! lib_unchanged_from_base "$gp_lib" "$resolved_lib"; then
                        copy_to_overlay "$gp_lib" 0644
                    fi
                    pending+=("$gp_lib")
                    break
                fi
            done
        done < <(LC_ALL=C readelf -d "$staging_root$resolved_gp" 2>/dev/null | sed -n 's/.*Shared library: \[\(.*\)\].*/\1/p')
    done
}

detect_alpine_branch() {
    if [[ -f "$staging_root/etc/alpine-release" ]]; then
        local rel_ver
        rel_ver="$(cut -d. -f1,2 "$staging_root/etc/alpine-release" | tr -d '[:space:]')"
        if [[ -n "$rel_ver" ]]; then
            printf 'v%s\n' "$rel_ver"
            return 0
        fi
    fi
    printf 'v3.23\n'
}

id_map_is_full_identity() {
    local map_file="$1"
    [[ -r "$map_file" ]] || return 1
    local line count=0 a b c extra
    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ -n "${line//[[:space:]]/}" ]] || continue
        count=$((count + 1))
        [[ "$count" -eq 1 ]] || return 1
        read -r a b c extra <<< "$line" || return 1
        [[ -z "${extra:-}" && "$a" = "0" && "$b" = "0" && "$c" = "4294967295" ]] || return 1
    done < "$map_file"
    [[ "$count" -eq 1 ]]
}

linux_has_effective_cap_chown() {
    [[ -r /proc/self/status ]] || return 1
    local key val cap_hex=""
    while IFS=: read -r key val; do
        if [[ "$key" = "CapEff" ]]; then
            cap_hex="${val//[[:space:]]/}"
            break
        fi
    done < /proc/self/status
    [[ -n "$cap_hex" && "$cap_hex" =~ ^[0-9a-fA-F]+$ ]] || return 1
    local last_nibble="${cap_hex: -1}"
    (( (16#$last_nibble & 1) != 0 ))
}

host_requires_fakeroot() {
    if [[ "$host_os" != "Linux" ]]; then
        return 1
    fi
    if [[ -n "${FAKEROOTKEY:-}" ]]; then
        return 1
    fi
    if [[ "$EUID" -eq 0 ]] \
        && id_map_is_full_identity /proc/self/uid_map \
        && id_map_is_full_identity /proc/self/gid_map \
        && linux_has_effective_cap_chown; then
        return 1
    fi
    return 0
}

extract_rootfs_to_staging() {
    local -a extract_cmd
    if host_requires_fakeroot; then
        if ! command -v fakeroot >/dev/null 2>&1; then
            echo "error: rootfs extraction without full host ownership privileges requires fakeroot" >&2
            exit 1
        fi
        extract_cmd=(fakeroot -- debugfs)
    else
        extract_cmd=(debugfs)
    fi
    # Extract only the minimal Alpine apk/runtime directories (avoiding /opt/ltp and /guest).
    mkdir -p "$staging_root/etc" "$staging_root/sbin" "$staging_root/usr" "$staging_root/var/cache"
    "${extract_cmd[@]}" -R "rdump /etc $staging_root" "$rootfs_img" >/dev/null 2>&1 || true
    "${extract_cmd[@]}" -R "rdump /lib $staging_root" "$rootfs_img" >/dev/null 2>&1 || true
    "${extract_cmd[@]}" -R "rdump /sbin $staging_root" "$rootfs_img" >/dev/null 2>&1 || true
    "${extract_cmd[@]}" -R "rdump /usr/lib $staging_root/usr" "$rootfs_img" >/dev/null 2>&1 || true
    "${extract_cmd[@]}" -R "rdump /lib/apk $staging_root/lib" "$rootfs_img" >/dev/null 2>&1 || true
}

prepare_runtime_packages() {
    chmod -R u+rwX "$staging_root" 2>/dev/null || true
    rm -rf "$staging_root"
    mkdir -p "$staging_root"
    extract_rootfs_to_staging
    [[ -x "$staging_root/sbin/apk" ]] || { echo "error: base rootfs missing /sbin/apk" >&2; exit 1; }

    local alpine_branch apk_cache_dir
    alpine_branch="$(detect_alpine_branch)"
    apk_cache_dir="${apk_cache_root}/${arch}-${alpine_branch}"
    mkdir -p "$apk_cache_dir"

    [[ -f /etc/resolv.conf ]] && cp -f /etc/resolv.conf "$staging_root/etc/resolv.conf" || true
    local mirror="${GEMINI_ALPINE_MIRROR:-https://dl-cdn.alpinelinux.org/alpine}"
    mkdir -p "$staging_root/etc/apk"
    printf "%s/%s/main\n%s/%s/community\n" "$mirror" "$alpine_branch" "$mirror" "$alpine_branch" \
        > "$staging_root/etc/apk/repositories"

    snapshot_base_libs

    local -a apk_args=(
        add
        --root "$staging_root"
        --repositories-file "$staging_root/etc/apk/repositories"
        --keys-dir "$staging_root/etc/apk/keys"
        --cache-dir "$apk_cache_dir"
        --no-scripts
    )
    local -a pkgs=(nodejs icu-data-full bash ripgrep curl)

    echo "prebuild: installing Alpine ${alpine_branch} nodejs icu-data-full bash ripgrep curl (cache: $apk_cache_dir)..."
    if compgen -G "$apk_cache_dir/*.apk" >/dev/null; then
        if run_in_staging "$staging_root/sbin/apk" "${apk_args[@]}" --no-network "${pkgs[@]}"; then
            echo "prebuild: installed runtime packages from offline apk cache"
        else
            echo "prebuild: offline apk cache miss; fetching from Alpine repositories..." >&2
            run_in_staging "$staging_root/sbin/apk" "${apk_args[@]}" --update-cache "${pkgs[@]}"
        fi
    else
        run_in_staging "$staging_root/sbin/apk" "${apk_args[@]}" --update-cache "${pkgs[@]}"
    fi

    local nodever
    nodever="$(run_in_staging "$staging_root/usr/bin/node" -p 'process.versions.node')"
    echo "prebuild: provisioned Node.js v${nodever}"

    copy_to_overlay /usr/bin/node 0755
    copy_to_overlay /bin/bash 0755
    copy_to_overlay /usr/bin/rg 0755
    copy_to_overlay /usr/bin/curl 0755
    copy_so_closure /usr/bin/node /bin/bash /usr/bin/rg /usr/bin/curl

    if [[ -d "$staging_root/usr/share/icu" ]]; then
        mkdir -p "$overlay_dir/usr/share/icu"
        cp -a "$staging_root/usr/share/icu/." "$overlay_dir/usr/share/icu/"
    fi
    if [[ -f "$staging_root/etc/ld-musl-${arch}.path" ]]; then
        install -Dm0644 "$staging_root/etc/ld-musl-${arch}.path" \
            "$overlay_dir/etc/ld-musl-${arch}.path"
    else
        mkdir -p "$overlay_dir/etc"
        printf '/lib\n/usr/lib\n/usr/local/lib\n' > "$overlay_dir/etc/ld-musl-${arch}.path"
    fi
}

build_pty_bridge() {
    local cc=""
    if command -v x86_64-linux-musl-gcc >/dev/null 2>&1; then
        cc="$(command -v x86_64-linux-musl-gcc)"
    elif [[ -x /opt/x86_64-linux-musl-cross/bin/x86_64-linux-musl-gcc ]]; then
        cc="/opt/x86_64-linux-musl-cross/bin/x86_64-linux-musl-gcc"
    else
        echo "error: x86_64-linux-musl-gcc is required to build gemini-pty-bridge" >&2
        exit 1
    fi
    local out_dir="$workspace/target/gemini-cli/bin"
    mkdir -p "$out_dir"
    echo "prebuild: compiling gemini-pty-bridge with $cc..."
    "$cc" -O2 -static -Wall -Wextra -Werror \
        "$app_dir/tests/pty-bridge.c" \
        -o "$out_dir/gemini-pty-bridge"
    install -Dm0755 "$out_dir/gemini-pty-bridge" "$overlay_dir/usr/local/bin/gemini-pty-bridge"
}

write_smoke_script() {
    mkdir -p "$overlay_dir/usr/bin"
    cat << 'SMOKE' > "$overlay_dir/usr/bin/gemini-cli-offline-smoke.sh"
#!/bin/sh
set -eu

MODE="${1:-all}"
L1_OK=0
L2_OK=0
L3_OK=0
WORK="/tmp/gemini-l1-home"

cleanup() {
    rm -rf "$WORK"
    if [ "$L1_OK" -ne 1 ]; then
        echo "STARRY_GEMINI_CLI_L1_FAILED"
    fi
    if [ "$MODE" = "all" ] && [ "$L2_OK" -ne 1 ]; then
        echo "STARRY_GEMINI_CLI_L2_FAILED"
    fi
    if [ "$MODE" = "all" -o "$MODE" = "l3" ] && [ "$L3_OK" -ne 1 ]; then
        echo "STARRY_GEMINI_CLI_L3_FAILED"
    fi
}
trap cleanup EXIT INT TERM

mkdir -p "$WORK/probe"
export HOME="$WORK"
export PATH="/usr/local/bin:/usr/bin:/bin:/sbin"
export GEMINI_CLI_NO_RELAUNCH=true
export GEMINI_TELEMETRY_ENABLED=false
export NO_BROWSER=true

node_ver="$(node -v)"
echo "L1 node -v: $node_ver"
printf "%s\n" "$node_ver" | grep -q "^v2[0-9]\."

bash_ver="$(bash --version | head -n 1)"
echo "L1 bash --version: $bash_ver"
printf "%s\n" "$bash_ver" | grep -q "GNU bash"
test "$(bash -lc 'echo bash_ok')" = "bash_ok"

rg_ver="$(rg --version | head -n 1)"
echo "L1 rg --version: $rg_ver"
printf "%s\n" "$rg_ver" | grep -q "ripgrep"
printf "hello\nSTARRY_RG_PROBE line2\n" > "$WORK/probe/sample.txt"
rg -n "STARRY_RG_PROBE" "$WORK/probe" | grep -q "sample.txt:2:STARRY_RG_PROBE"

curl_ver="$(curl --version | head -n 1)"
echo "L1 curl --version: $curl_ver"
printf "%s\n" "$curl_ver" | grep -q "^curl "

git_ver="$(git --version)"
echo "L1 git --version: $git_ver"
printf "%s\n" "$git_ver" | grep -q "git version"

gcc_ver="$(gcc --version | head -n 1)"
echo "L1 gcc --version: $gcc_ver"
printf "%s\n" "$gcc_ver" | grep -q "gcc"

gemini_ver="$(gemini --version)"
echo "L1 gemini --version: $gemini_ver"
test "$gemini_ver" = "0.73.0"

gemini_help="$(gemini --help)"
printf "%s\n" "$gemini_help" | grep -q -- "--prompt"
printf "%s\n" "$gemini_help" | grep -q -- "--yolo"
printf "%s\n" "$gemini_help" | grep -q -- "--skip-trust"

L1_OK=1
echo "STARRY_GEMINI_CLI_L1_PASSED"

if [ "$MODE" = "all" ] || [ "$MODE" = "l2" ]; then
    GEMINI_SUITE_PLATFORM=starryos-x86_64 node /usr/local/lib/gemini-cli/gemini-l2-suite.mjs
    L2_OK=1
fi

if [ "$MODE" = "all" ] || [ "$MODE" = "l3" ]; then
    GEMINI_SUITE_PLATFORM=starryos-x86_64 node /usr/local/lib/gemini-cli/gemini-l3-suite.mjs
    L3_OK=1
fi
SMOKE
    chmod 0755 "$overlay_dir/usr/bin/gemini-cli-offline-smoke.sh"
    install -Dm0755 "$app_dir/tests/gemini-l2-suite.mjs" \
        "$overlay_dir/usr/local/lib/gemini-cli/gemini-l2-suite.mjs"
    install -Dm0755 "$app_dir/tests/gemini-l3-suite.mjs" \
        "$overlay_dir/usr/local/lib/gemini-cli/gemini-l3-suite.mjs"
}

ensure_rootfs_capacity() {
    local overlay_bytes required_bytes block_size free_blocks free_bytes
    overlay_bytes="$(du -sb "$overlay_dir" | awk '{print $1}')"
    required_bytes=$((overlay_bytes + 256 * 1024 * 1024))

    block_size="$(dumpe2fs -h "$rootfs_img" 2>/dev/null | awk -F: '/^Block size:/ {gsub(/[^0-9]/, "", $2); print $2; exit}')"
    free_blocks="$(dumpe2fs -h "$rootfs_img" 2>/dev/null | awk -F: '/^Free blocks:/ {gsub(/[^0-9]/, "", $2); print $2; exit}')"
    [[ -n "$block_size" && -n "$free_blocks" ]] || {
        echo "error: failed to read ext4 capacity from $rootfs_img" >&2
        exit 1
    }
    free_bytes=$((block_size * free_blocks))

    if [[ "$free_bytes" -ge "$required_bytes" ]]; then
        echo "prebuild: rootfs free space ($((free_bytes / 1048576)) MiB) is sufficient for overlay ($((overlay_bytes / 1048576)) MiB); skipping resize"
        return 0
    fi

    local grow_mib e2fsck_rc=0
    grow_mib=$(((required_bytes - free_bytes + 64 * 1024 * 1024) / (1024 * 1024)))
    echo "prebuild: growing per-run rootfs by +${grow_mib}M..."
    truncate -s "+${grow_mib}M" "$rootfs_img"
    e2fsck -f -y "$rootfs_img" || e2fsck_rc=$?
    if [[ "$e2fsck_rc" -gt 1 ]]; then
        echo "error: e2fsck failed on $rootfs_img with code $e2fsck_rc" >&2
        exit "$e2fsck_rc"
    fi
    resize2fs "$rootfs_img"
}

ensure_host_tools
prepare_gemini_asset
prepare_runtime_packages
build_pty_bridge
write_smoke_script
ensure_rootfs_capacity
echo "prebuild: gemini-cli L1+L2+L3 overlay ready in $overlay_dir"
