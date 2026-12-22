# SEC-03: исправленный production ingress.
FROM docker.io/library/nginx:1.30.7-alpine3.24-slim@sha256:e2fc266695cef82e3a686c7ed628d1f09c2a7bb5ffb2a718ae7f7c821f5583c1

# Security floors on signed packages from the pinned base release branch.
# Promotion requires scanning and signed provenance of the exact output digest.
RUN apk add --no-cache --upgrade \
    'busybox>=1.37.0-r35' \
    'busybox-binsh>=1.37.0-r35' \
    'ssl_client>=1.37.0-r35' \
    'libcrypto3>=3.5.10-r0' \
    'libssl3>=3.5.10-r0'
