#!/bin/sh
# Let Chrome flush its profile before systemd stops the display and session bus.
set -eu
pidfile=/run/polyflow-browser/controller.pid
if test -r "$pidfile"; then
    read -r pid < "$pidfile"
else
    # Upgrades from the original unit do not yet have a pidfile.
    pid=$(pgrep -u "$(id -u)" -fx 'node /opt/polyflow/current/deploy/private-browser/browser-session.mjs' || true)
fi
case "$pid" in ""|*[!0-9]*) exit 0 ;; esac
kill -TERM "$pid" 2>/dev/null || exit 0
for attempt in $(seq 1 36); do
    kill -0 "$pid" 2>/dev/null || exit 0
    sleep .25
done
