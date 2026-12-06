#!/bin/sh
# Usage: sudo sh upgrade_browser.sh STAGING_DIRECTORY ARCHIVE_SHA256 HTTPS_ORIGIN
set -eu
stage=${1:?Supply the staging directory}
hash=${2:?Supply the release SHA-256}
public_origin=${3:-${POLYFLOW_PUBLIC_ORIGIN:-}}
case "$hash" in ''|*[!0-9a-f]*) echo "Invalid release SHA-256" >&2; exit 2;; esac
test "${#hash}" -eq 64 || { echo "Invalid release SHA-256" >&2; exit 2; }
case "$public_origin" in *[!A-Za-z0-9:./-]*) echo "Invalid HTTPS origin" >&2; exit 2;; esac
printf '%s\n' "$public_origin" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' || { echo "Supply the public HTTPS origin" >&2; exit 2; }
cd "$stage"
printf '%s  %s\n' "$hash" app.tar.gz | sha256sum --check --status
release=/opt/polyflow/releases/$hash
exec 9>/opt/polyflow/.browser-upgrade.lock
flock -n 9 || { echo "Another PolyFlow upgrade is in progress." >&2; exit 1; }
old=$(readlink -f /opt/polyflow/current)
test -d "$old/web"
# The base installer may already serve this exact archive. Build the browser
# variant beside it so a failed first setup leaves the current release intact.
if test -d "$release" && { ! test -s "$release/deploy/private-browser/novnc-ui.js" ||
    ! test -f "$release/deploy/private-browser/node_modules/puppeteer-core/package.json"; }; then
    release=$release-browser
fi
getent group polyflow-browser-control >/dev/null || groupadd --system polyflow-browser-control
if ! id polyflow-browser >/dev/null 2>&1; then
    useradd --system -g polyflow-browser-control --home-dir /var/lib/polyflow-browser --shell /usr/sbin/nologin polyflow-browser
fi
if ! test -d "$release"; then
    scratch=$(mktemp -d /opt/polyflow/releases/.browser.XXXXXX)
    chmod 0755 "$scratch"
    tar -xzf app.tar.gz --no-same-owner --strip-components=1 -C "$scratch"
    deps="$scratch/deploy/private-browser"
    python3 "$deps/build-viewer.py" /usr/share/novnc/app/ui.js "$deps/novnc-ui.js"
    olddeps="$old/deploy/private-browser"
    if test -f "$olddeps/node_modules/puppeteer-core/package.json" && cmp -s "$olddeps/package-lock.json" "$deps/package-lock.json" && cmp -s "$olddeps/package.json" "$deps/package.json"; then
        cp -al "$olddeps/node_modules" "$deps/node_modules"
    else
        cache=$(mktemp -d)
        chown nobody:nogroup "$cache"
        install -d -m 0755 -o nobody -g nogroup "$deps/node_modules"
        (cd "$deps" && runuser -u nobody -- env HOME="$cache" npm_config_cache="$cache/npm-cache" npm ci --omit=dev --ignore-scripts --no-fund --no-audit)
        chown -R root:root "$deps/node_modules"
        rm -r "$cache"
    fi
    ln -s /var/lib/polyflow "$scratch/.data"
    mv -T "$scratch" "$release"
fi
browser_unit=/etc/systemd/system/polyflow-browser.service
app_dropin=/etc/systemd/system/polyflow.service.d/private-browser.conf
tmpfiles=/etc/tmpfiles.d/polyflow-browser-web.conf
nginx_file=/etc/nginx/sites-available/polyflow
nginx_snippet=/etc/nginx/snippets/polyflow-private-browser.conf
backup_dir=/var/backups/polyflow
install -d -m 0700 "$backup_dir"
backup=$(mktemp -d "$backup_dir/upgrade.XXXXXXXX")
# Snapshot each old file (including symlinks), and remember files that did not exist.
for file in "$browser_unit" "$app_dropin" "$tmpfiles" "$nginx_file" "$nginx_snippet"; do
    if test -e "$file" || test -L "$file"; then cp -a "$file" "$backup/${file##*/}"; fi
done
cp -p "$nginx_file" "$backup_dir/nginx-pre-browser-$hash"

browser_was_active=0
app_was_active=0
browser_was_enabled=0
systemctl is-active --quiet polyflow-browser && browser_was_active=1
systemctl is-active --quiet polyflow && app_was_active=1
systemctl is-enabled --quiet polyflow-browser.service && browser_was_enabled=1
browser_touched=0
app_touched=0
enable_touched=0
nginx_touched=0
switch_attempted=0

switch_to() {
    ln -sfn "$1" /opt/polyflow/current.next && mv -Tf /opt/polyflow/current.next /opt/polyflow/current
}
browser_ready() {
    for attempt in $(seq 1 24); do
        if test -S /run/polyflow-browser-web/desktop.sock &&
            curl -fsS --max-time 2 --unix-socket /run/polyflow-browser/control.sock http://localhost/status 2>/dev/null | grep -q '"ready":true'; then return 0; fi
        sleep 1
    done
    return 1
}
app_ready() {
    for attempt in $(seq 1 10); do
        if curl -fsS --max-time 2 http://127.0.0.1:4173/healthz >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    return 1
}
# Replace entries themselves, even if their original installation used symlinks.
copy_entry() {
    rm -f "$2.polyflow-next" && cp -a "$1" "$2.polyflow-next" && mv -Tf "$2.polyflow-next" "$2"
}
finish() {
    original_status=$?
    trap - 0 HUP INT TERM
    if test "$original_status" = 0; then rm -r "$backup"; return; fi
    set +e
    restored=1
    # On first installation the previous release may not even have a browser unit.
    if test "$browser_touched" = 1 && test "$browser_was_active" = 0; then systemctl stop polyflow-browser || restored=0; fi
    if test "$enable_touched" = 1; then systemctl disable polyflow-browser.service || restored=0; fi
    if test "$switch_attempted" = 1; then switch_to "$old" || restored=0; fi
    for file in "$browser_unit" "$app_dropin" "$tmpfiles" "$nginx_file" "$nginx_snippet"; do
        saved="$backup/${file##*/}"
        if test -e "$saved" || test -L "$saved"; then copy_entry "$saved" "$file" || restored=0
        else rm -f "$file" || restored=0
        fi
    done
    systemctl daemon-reload || restored=0
    if test "$browser_touched" = 1 && test "$browser_was_active" = 1; then
        systemctl restart polyflow-browser && browser_ready || restored=0
    fi
    if test "$app_touched" = 1; then
        if test "$app_was_active" = 1; then systemctl restart polyflow && app_ready || restored=0
        else systemctl stop polyflow || restored=0
        fi
    fi
    if test "$nginx_touched" = 1; then nginx -t && systemctl reload nginx || restored=0; fi
    if test "$restored" = 1; then
        echo 'Upgrade failed; previous release and service configuration restored.' >&2
        rm -r "$backup"
    else
        echo "Upgrade failed and rollback needs attention. Configuration backup: $backup" >&2
    fi
    exit "$original_status"
}
trap finish 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

install -d -m 0755 /etc/systemd/system/polyflow.service.d
printf '%s\n' '[Service]' 'SupplementaryGroups=polyflow-browser-control' 'Environment=POLYFLOW_BROWSER_SOCKET=/run/polyflow-browser/control.sock' > "$backup/new-dropin"
echo 'd /run/polyflow-browser-web 2750 polyflow-browser www-data -' > "$backup/new-tmpfiles"
sed "s!https://planner.example.com!$public_origin!g" "$release/deploy/private-browser/desktop.nginx.conf" > "$backup/new-snippet"
chmod 0644 "$backup/new-dropin" "$backup/new-tmpfiles" "$backup/new-snippet"
copy_entry "$backup/new-dropin" "$app_dropin"
copy_entry "$release/deploy/private-browser/polyflow-browser.service" "$browser_unit"
copy_entry "$backup/new-tmpfiles" "$tmpfiles"
systemd-tmpfiles --create "$tmpfiles"
copy_entry "$backup/new-snippet" "$nginx_snippet"
if ! grep -q 'include /etc/nginx/snippets/polyflow-private-browser.conf;' "$nginx_file"; then
    test "$(grep -c '^[[:space:]]*location / {' "$nginx_file")" = 1
    cp -p "$nginx_file" "$backup/new-site"
    sed '/^[[:space:]]*location \/ {/i\
    include /etc/nginx/snippets/polyflow-private-browser.conf;
' "$nginx_file" > "$backup/new-site"
    copy_entry "$backup/new-site" "$nginx_file"
fi
nginx -t
switch_attempted=1
switch_to "$release"
systemctl daemon-reload
if test "$browser_was_enabled" = 0; then
    enable_touched=1
    systemctl enable polyflow-browser.service
fi
restart_browser=0
for file in deploy/private-browser/polyflow-browser.service deploy/private-browser/start-session.sh deploy/private-browser/stop-session.sh deploy/private-browser/browser-session.mjs deploy/private-browser/openbox.xml deploy/private-browser/package-lock.json server/browser-visible.mjs server/http.mjs; do
    cmp -s "$old/$file" "$release/$file" || restart_browser=1
done
if test "$restart_browser" = 1 || test "$browser_was_active" = 0; then
    browser_touched=1
    systemctl restart polyflow-browser
fi
browser_ready || { echo 'Upgraded browser failed its readiness check.' >&2; exit 9; }
app_touched=1
systemctl restart polyflow
app_ready || { echo 'Upgraded workspace failed its health check.' >&2; exit 10; }
nginx_touched=1
systemctl reload nginx
for unit in polyflow polyflow-browser nginx; do systemctl is-active "$unit"; done
curl -fsS --max-time 2 --unix-socket /run/polyflow-browser/control.sock http://localhost/status | grep -F '"ready":true'
