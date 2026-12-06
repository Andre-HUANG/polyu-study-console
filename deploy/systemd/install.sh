#!/bin/sh
# Usage: sudo sh install.sh STAGING_DIRECTORY ARCHIVE_SHA256 HTTPS_ORIGIN
set -eu
stage=${1:?Supply the staging directory}
hash=${2:?Supply the release SHA-256}
public_origin=${3:-${POLYFLOW_PUBLIC_ORIGIN:-}}
case "$hash" in ''|*[!0-9a-f]*) echo "Invalid release SHA-256" >&2; exit 2;; esac
test "${#hash}" -eq 64 || { echo "Invalid release SHA-256" >&2; exit 2; }
case "$public_origin" in *[!A-Za-z0-9:./-]*) echo "Invalid HTTPS origin" >&2; exit 2;; esac
printf '%s\n' "$public_origin" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' || { echo "Supply the public HTTPS origin" >&2; exit 2; }
release=/opt/polyflow/releases/$hash
cd "$stage"
printf '%s  %s\n' "$hash" app.tar.gz | sha256sum --check --status
if ! id polyflow >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/polyflow --shell /usr/sbin/nologin --user-group polyflow
fi
install -d -m 0755 /opt/polyflow /opt/polyflow/releases
install -d -o polyflow -g polyflow -m 0700 /var/lib/polyflow
install -d -m 0700 /etc/polyflow
if ! test -d "$release"; then
    tmpdir=$(mktemp -d /opt/polyflow/releases/.staging.XXXXXX)
    tar --extract --gzip --no-same-owner --strip-components=1 --file=app.tar.gz --directory="$tmpdir"
    chmod 755 "$tmpdir"
    ln -s /var/lib/polyflow "$tmpdir/.data"
    mv -T "$tmpdir" "$release"
fi
if test -e /etc/polyflow/owner.env; then
    cmp -s owner.env /etc/polyflow/owner.env || { echo 'PolyFlow already has different owner configuration'; exit 1; }
else
    install -m 0600 owner.env /etc/polyflow/owner.env
fi
ln -sfn "$release" /opt/polyflow/current.next
mv -Tf /opt/polyflow/current.next /opt/polyflow/current
install -m 0644 polyflow.service /etc/systemd/system/polyflow.service
systemctl daemon-reload
systemctl enable --now polyflow.service
node_ready=0
for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl --silent --fail http://127.0.0.1:4173/healthz >/dev/null; then node_ready=1; break; fi
    sleep 1
done
test "$node_ready" = 1
install -m 0644 polyflow.nginx /etc/nginx/sites-available/polyflow
ln -sfn /etc/nginx/sites-available/polyflow /etc/nginx/sites-enabled/polyflow
if ! nginx -t; then
    unlink /etc/nginx/sites-enabled/polyflow
    exit 1
fi
systemctl reload nginx
systemctl is-enabled polyflow
systemctl is-active polyflow
curl --silent --fail --max-time 5 --connect-to ::127.0.0.1: "$public_origin/healthz"
