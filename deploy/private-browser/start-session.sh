#!/bin/sh
set -eu
umask 077
export DISPLAY=:72
export XAUTHORITY=/run/polyflow-browser/xauthority
export XDG_RUNTIME_DIR=/run/polyflow-browser/session
mkdir -p "$XDG_RUNTIME_DIR"
mkdir -p -m 0700 /tmp/.X11-unix
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" . "$(mcookie)"
Xtigervnc "$DISPLAY" -geometry 1280x800 -depth 24 -auth "$XAUTHORITY" -nolisten tcp \
    -rfbport -1 -rfbunixpath /run/polyflow-browser/display.sock -rfbunixmode 0660 \
    -SecurityTypes None -desktop "PolyFlow Chrome" -NeverShared &
xpid=$!
for attempt in $(seq 1 40); do
    if test -S /tmp/.X11-unix/X72 && test -S /run/polyflow-browser/display.sock; then break; fi
    kill -0 "$xpid"
    sleep 0.25
done
test -S /run/polyflow-browser/display.sock
chmod 0660 /run/polyflow-browser/display.sock
openbox --config-file /opt/polyflow/current/deploy/private-browser/openbox.xml >/dev/null 2>&1 &
websockify --unix-listen=/run/polyflow-browser-web/desktop.sock --unix-listen-mode=0660 \
    --unix-target=/run/polyflow-browser/display.sock >/dev/null 2>&1 &
proxy=$!
node /opt/polyflow/current/deploy/private-browser/browser-session.mjs &
control=$!
printf '%s\n' "$control" > /run/polyflow-browser/controller.pid
# A failure of any part should restart the entire private display cleanly.
while kill -0 "$xpid" && kill -0 "$proxy" && kill -0 "$control"; do sleep 2; done
exit 1
