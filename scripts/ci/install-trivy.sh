#!/bin/sh
set -eu
# Official immutable v0.77.0 release asset digest, independently checked 2026-12-12.
# Install only into a disposable caller-provided directory; never alter host packages.
destination=${1:?Specify disposable installation directory}
reuse_from=${2:-}
mkdir -p "$destination"
if [ -n "$reuse_from" ]; then
  # A previous step in this same job installed and checksum-verified this asset.
  echo "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6  $reuse_from/trivy.tar.gz" | sha256sum --check
  sh "$(dirname "$0")/verify-trivy-archive.sh" "$reuse_from/trivy.tar.gz" "$reuse_from/trivy" "$destination"
  mkdir -p "$reuse_from/cache"
  ln -s "$reuse_from/cache" "$destination/cache"
  "$destination/trivy" --version
  exit 0
fi
curl --fail --silent --show-error --location \
  --retry 4 --retry-delay 3 --retry-max-time 120 \
  --connect-timeout 15 --max-time 60 \
  https://github.com/aquasecurity/trivy/releases/download/v0.77.0/trivy_0.77.0_Linux-64bit.tar.gz \
  -o "$destination/trivy.tar.gz"
echo "c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6  $destination/trivy.tar.gz" | sha256sum --check
tar -xzf "$destination/trivy.tar.gz" -C "$destination" trivy
"$destination/trivy" --version
