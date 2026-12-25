#!/usr/bin/env bash
set -euo pipefail
T=$(mktemp -d)
trap 'rm -rf "$T" /tmp/spike-host-sentinel' EXIT
echo SENTINEL > /tmp/spike-host-sentinel
echo hello > "$T/input.txt"
chmod 0777 "$T"
chmod 0666 "$T/input.txt"
echo "=== bwrap isolation probe ==="
bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group \
  --proc /proc --dev /dev --tmpfs /tmp \
  --bind "$T" /workspace --chdir /workspace \
  --setenv PATH /usr/bin:/bin --uid 65534 --gid 65534 \
  -- /bin/bash -c '
    set -e
    id
    cat input.txt
    test ! -e /tmp/spike-host-sentinel && echo HOST_TMP_SENTINEL_HIDDEN
    test ! -e /mnt && echo HOST_MNT_HIDDEN
    test ! -e /workspace/../mnt && echo NO_PARENT_MNT
    echo changed > input.txt
    python3 -c "import socket; s=socket.socket(); s.settimeout(1); print(\"loopback_connect_exit\", s.connect_ex((\"127.0.0.1\", 11434)))"
    (python3 -c "import socket; s=socket.socket(); s.settimeout(1); print(\"gateway_connect_exit\", s.connect_ex((\"172.19.0.1\", 80)))" || true)
    touch /tmp/inside_tmp
  '
echo "=== host view after ==="
test ! -e /tmp/inside_tmp && echo SANDBOX_TMP_NOT_ON_HOST
test -f /tmp/spike-host-sentinel && echo HOST_SENTINEL_STILL_PRESENT
echo "workspace content: $(cat "$T/input.txt")"
