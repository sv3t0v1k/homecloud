#!/bin/sh
set -eu
[ "$(uname -s)" = Linux ] || { echo 'Secure filesystem build requires Linux' >&2; exit 1; }
cc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -Wno-misleading-indentation -I"${NODE_INCLUDE_DIR:-/usr/local/include/node}" native/secure-fs.c -o native/secure-fs.node
cc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I"${NODE_INCLUDE_DIR:-/usr/local/include/node}" native/external-read.c -o native/external-read.node
cc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I"${NODE_INCLUDE_DIR:-/usr/local/include/node}" native/external-publish.c -o native/external-publish.node
cc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I"${NODE_INCLUDE_DIR:-/usr/local/include/node}" native/nfs-identity.c -o native/nfs-identity.node
cc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror -I"${NODE_INCLUDE_DIR:-/usr/local/include/node}" native/nfs-append.c -o native/nfs-append.node
# Each untrusted decoder installs its own irreversible filesystem/process policy.
cc -std=c11 -O2 -Wall -Wextra -Werror native/preview-decoder.c -o native/preview-decoder
cc -std=c11 -O2 -Wall -Wextra -Werror -DOFFICE_DECODER native/preview-decoder.c -o native/office-decoder
cc -std=c11 -O2 -Wall -Wextra -Werror native/office-kit.c -ldl -o native/office-kit
