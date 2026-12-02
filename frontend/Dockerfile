ARG NODE_IMAGE=docker.io/library/node:24.21.0-alpine@sha256:ebfe2f90462722a7a4de65e91990e97fe0d401c70e0e762c5b53302f905ec1c1
ARG NGINX_IMAGE=docker.io/library/nginx:1.30.7-alpine3.24@sha256:bef154735288bc38d99fac41ae63730684bcc661503673a04a0f9bc526ba8598
FROM ${NODE_IMAGE} AS npm-base
RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    musl=1.2.6-r3 \
    musl-utils=1.2.6-r3 \
    zlib=1.4-r0 \
 && apk info -v | grep -Fx 'busybox-1.37.0-r32' \
 && apk info -v | grep -Fx 'busybox-binsh-1.37.0-r32' \
 && apk info -v | grep -Fx 'ssl_client-1.37.0-r32' \
 && apk info -v | grep -Fx 'libcrypto3-3.5.10-r0' \
 && apk info -v | grep -Fx 'libssl3-3.5.10-r0' \
 && apk info -v | grep -Fx 'musl-1.2.6-r3' \
 && apk info -v | grep -Fx 'musl-utils-1.2.6-r3' \
 && apk info -v | grep -Fx 'zlib-1.4-r0'
# SHA256 проверяется до запуска npm; установка из архива остаётся offline.
RUN node --input-type=module -e ' \
    import {mkdtempSync, writeFileSync, rmSync} from "node:fs"; \
    import {join} from "node:path"; \
    import {tmpdir} from "node:os"; \
    import {createHash} from "node:crypto"; \
    import {execFileSync} from "node:child_process"; \
    const temporary = mkdtempSync(join(tmpdir(), "homecloud-npm-")); \
    try { \
      const response = await fetch("https://registry.npmjs.org/npm/-/npm-11.21.2.tgz", {signal: AbortSignal.timeout(60000)}); \
      if (!response.ok) throw new Error("npm archive HTTP failure"); \
      const bytes = Buffer.from(await response.arrayBuffer()); \
      if (createHash("sha256").update(bytes).digest("hex") !== "8ad8563b81e71b90ef405b140bccf3ba9b5e7884ab210bd49ee4e2f4bc6f61f5") throw new Error("npm archive SHA256 mismatch"); \
      const archive = join(temporary, "npm.tgz"); \
      writeFileSync(archive, bytes); \
      execFileSync("npm", ["install", "--global", "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--cache", join(temporary, "cache"), archive], {stdio: "inherit"}); \
      if (execFileSync("npm", ["--version"], {encoding: "utf8"}).trim() !== "11.21.2") throw new Error("npm version mismatch"); \
    } finally { rmSync(temporary, {recursive: true, force: true}); }'

FROM npm-base AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

FROM npm-base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

RUN npm run build

FROM ${NGINX_IMAGE} AS runner
# Адресные security patches совместимых библиотек; base digest сохраняется.
RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r32 \
    busybox-binsh=1.37.0-r32 \
    ssl_client=1.37.0-r32 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    brotli-libs=1.2.1-r0 \
    curl=8.23.0-r0 \
    libcurl=8.23.0-r0 \
    libx11=1.8.14-r0 \
    libexpat=2.10.0-r0 \
    libxslt=1.1.43-r4 \
    pcre2=10.49-r0 \
    tiff=4.7.2-r0 \
 && apk info -v | grep -Fx 'busybox-1.37.0-r32' \
 && apk info -v | grep -Fx 'busybox-binsh-1.37.0-r32' \
 && apk info -v | grep -Fx 'ssl_client-1.37.0-r32' \
 && apk info -v | grep -Fx 'libcrypto3-3.5.10-r0' \
 && apk info -v | grep -Fx 'libssl3-3.5.10-r0'
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf.template /etc/nginx/templates/default.conf.template

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
