# SEC-03: исправленный production ingress.
FROM docker.io/library/nginx:1.30.7-alpine3.24-slim@sha256:e2fc266695cef82e3a686c7ed628d1f09c2a7bb5ffb2a718ae7f7c821f5583c1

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
