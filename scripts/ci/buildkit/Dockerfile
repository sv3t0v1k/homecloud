# SEC-02: исправленные BuildKit, CNI и runc.
# Конфигурация образа сохраняется, buildctl пересобирается вместе с buildkitd.
FROM docker.io/moby/buildkit@sha256:7583a0667093d941826bcd1d2878d6a360dfd08a82c93e6d6a6f6cce78801e12

COPY --chown=0:0 --chmod=0755 buildkit-cni-bridge buildkit-cni-firewall buildkit-cni-host-local buildkit-cni-loopback buildkitd buildctl buildkit-runc /usr/bin/

# SEC-03: адресное исправление BusyBox и OpenSSL.
RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    openssl=3.5.10-r0 \
 && apk info -v | grep -Fx 'busybox-1.37.0-r32' \
 && apk info -v | grep -Fx 'busybox-binsh-1.37.0-r32' \
 && apk info -v | grep -Fx 'ssl_client-1.37.0-r32' \
 && apk info -v | grep -Fx 'libcrypto3-3.5.10-r0' \
 && apk info -v | grep -Fx 'libssl3-3.5.10-r0' \
 && apk info -v | grep -Fx 'openssl-3.5.10-r0'
