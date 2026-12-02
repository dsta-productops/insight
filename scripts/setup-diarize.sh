#!/usr/bin/env bash
# Install the voice-diarization tool + models into data/models/diarize/ (macOS).
#
#   data/models/diarize/bin/sherpa-onnx-offline-speaker-diarization   (native CLI)
#   data/models/diarize/lib/                                          (its onnxruntime dylib)
#   data/models/diarize/segmentation.onnx                             (pyannote segmentation 3.0, ~6 MB)
#   data/models/diarize/embedding.onnx                                (3D-Speaker ERes2Net, English, ~27 MB)
#
# Fully offline at runtime; this script is the only step that touches the network.
# Idempotent: skips what is already present. prepare-bundle.sh runs this and ships
# the result. Windows: scripts/prepare-bundle-windows.ps1 does the equivalent.
set -euo pipefail

SHERPA_VERSION="${SHERPA_VERSION:-v2.0.3}"
DEST="${INSIGHT_DIARIZE_DIR:-data/models/diarize}"
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM="osx-arm64" ;;
  Darwin-x86_64) PLATFORM="osx-x64" ;;
  *) echo "!! Unsupported platform $(uname -s)-$(uname -m) (macOS only; Windows uses the bundle script)." >&2; exit 1 ;;
esac
mkdir -p "$DEST/bin" "$DEST/lib"

if [ ! -x "$DEST/bin/sherpa-onnx-offline-speaker-diarization" ]; then
  echo "==> sherpa-onnx $SHERPA_VERSION ($PLATFORM)"
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  curl -fL --progress-bar -o "$TMP/sherpa.tar.bz2" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/$SHERPA_VERSION/sherpa-onnx-$SHERPA_VERSION-$PLATFORM-shared.tar.bz2"
  tar -xjf "$TMP/sherpa.tar.bz2" -C "$TMP"
  SRC="$(find "$TMP" -maxdepth 1 -type d -name 'sherpa-onnx-*' | head -1)"
  cp "$SRC/bin/sherpa-onnx-offline-speaker-diarization" "$DEST/bin/"
  cp -R "$SRC"/lib/. "$DEST/lib/"
  chmod +x "$DEST/bin/sherpa-onnx-offline-speaker-diarization"
fi

if [ ! -f "$DEST/segmentation.onnx" ]; then
  echo "==> segmentation model"
  TMP2="$(mktemp -d)"
  curl -fL --progress-bar -o "$TMP2/seg.tar.bz2" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"
  tar -xjf "$TMP2/seg.tar.bz2" -C "$TMP2"
  cp "$TMP2/sherpa-onnx-pyannote-segmentation-3-0/model.onnx" "$DEST/segmentation.onnx"
  rm -rf "$TMP2"
fi

if [ ! -f "$DEST/embedding.onnx" ]; then
  echo "==> speaker-embedding model"
  curl -fL --progress-bar -o "$DEST/embedding.onnx" \
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_sv_en_voxceleb_16k.onnx"
fi

echo "==> done. $(du -sh "$DEST" | cut -f1) in $DEST"
