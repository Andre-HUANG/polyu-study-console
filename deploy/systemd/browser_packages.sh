#!/bin/sh
set -eu
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
if ! command -v google-chrome-stable >/dev/null; then
    key=$(mktemp)
    trap 'rm -f "$key"' EXIT
    curl -fsSL --retry 2 https://dl.google.com/linux/linux_signing_key.pub -o "$key"
    gpg --show-keys --with-colons "$key" | awk -F: '$1=="fpr" {print $10}' | grep -qx 'EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796'
    install -m 0644 "$key" /etc/apt/keyrings/polyflow-google.asc
    test ! -e /etc/apt/sources.list.d/google-chrome.list || { echo 'Review existing Chrome repository'; exit 3; }
    echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/polyflow-google.asc] https://dl.google.com/linux/chrome/deb/ stable main' >/etc/apt/sources.list.d/google-chrome.list
    if ! test -e /etc/default/google-chrome; then
        printf '%s\n' 'repo_add_once="false"' 'repo_reenable_on_distupgrade="false"' >/etc/default/google-chrome
    fi
fi
apt-get -o Acquire::Retries=2 update -qq
apt-get install -y -qq --no-install-recommends google-chrome-stable tigervnc-standalone-server novnc websockify xauth x11-utils openbox fonts-noto-cjk dbus-x11 > /var/log/polyflow-browser-packages.log
google-chrome-stable --version
websockify --help | grep -E 'unix-listen|unix-target'
ls /usr/share/novnc/vnc.html
command -v Xtigervnc
command -v npm || true
