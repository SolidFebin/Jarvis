#!/usr/bin/env bash
# Builds the SystemAudioCapture helper that uses Core Audio Process Taps.
#
# Output: src/assets/SystemAudioCapture (universal binary if both archs are
# available, otherwise host arch only).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
SRC="${SCRIPT_DIR}/SystemAudioCapture.m"
OUT_DIR="${REPO_ROOT}/src/assets"
OUT_BIN="${OUT_DIR}/SystemAudioCapture"

if [[ "$(uname)" != "Darwin" ]]; then
    echo "SystemAudioCapture only builds on macOS." >&2
    exit 1
fi

CC_BIN="$(command -v clang || true)"
if [[ -z "${CC_BIN}" ]]; then
    echo "clang not found. Install Xcode command line tools: xcode-select --install" >&2
    exit 1
fi

mkdir -p "${OUT_DIR}"

build_arch() {
    local arch="$1"
    local out="$2"
    clang \
        -arch "${arch}" \
        -mmacosx-version-min=14.2 \
        -O2 \
        -fobjc-arc \
        -framework Foundation \
        -framework CoreAudio \
        -framework AudioToolbox \
        -o "${out}" \
        "${SRC}"
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

ARM_OUT="${TMP_DIR}/SystemAudioCapture-arm64"
X86_OUT="${TMP_DIR}/SystemAudioCapture-x86_64"

ARM_OK=0
X86_OK=0

if build_arch arm64 "${ARM_OUT}" 2>"${TMP_DIR}/arm.log"; then
    ARM_OK=1
else
    echo "arm64 build failed; see ${TMP_DIR}/arm.log" >&2
    cat "${TMP_DIR}/arm.log" >&2 || true
fi

if build_arch x86_64 "${X86_OUT}" 2>"${TMP_DIR}/x86.log"; then
    X86_OK=1
else
    echo "x86_64 build failed (this is normal if the x86 SDK isn't installed); skipping." >&2
fi

if [[ "${ARM_OK}" == "1" && "${X86_OK}" == "1" ]]; then
    lipo -create -output "${OUT_BIN}" "${ARM_OUT}" "${X86_OUT}"
elif [[ "${ARM_OK}" == "1" ]]; then
    cp "${ARM_OUT}" "${OUT_BIN}"
elif [[ "${X86_OK}" == "1" ]]; then
    cp "${X86_OUT}" "${OUT_BIN}"
else
    echo "Both arm64 and x86_64 builds failed." >&2
    exit 1
fi

chmod +x "${OUT_BIN}"
echo "Built ${OUT_BIN}"
file "${OUT_BIN}"
