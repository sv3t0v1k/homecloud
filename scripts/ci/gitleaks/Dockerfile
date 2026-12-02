# SEC-02: OCI-артефакт доставки Gitleaks.
# Сканирование выполняется в окружении CI runner.
FROM docker.io/library/alpine@sha256:0f49f331d9212aff11b932863be4eb01cdf962969aa86dab7d1ee21ac6f5f52b

COPY --chown=0:0 --chmod=0755 gitleaks /usr/bin/gitleaks

LABEL org.opencontainers.image.description="HomeCloud Gitleaks binary transport"

ENTRYPOINT ["/usr/bin/gitleaks"]
CMD ["version"]

# SEC-03: адресное исправление BusyBox и OpenSSL.
RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
 && apk info -v | grep -Fx 'busybox-1.37.0-r32' \
 && apk info -v | grep -Fx 'busybox-binsh-1.37.0-r32' \
 && apk info -v | grep -Fx 'ssl_client-1.37.0-r32' \
 && apk info -v | grep -Fx 'libcrypto3-3.5.10-r0' \
 && apk info -v | grep -Fx 'libssl3-3.5.10-r0'
