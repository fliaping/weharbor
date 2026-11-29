#!/bin/bash

# These logs are appended across container restarts; keep one previous copy
# once a log passes 5 MB instead of letting it grow without bound.
rotate_log() {
    local size
    size=$(stat -c %s "$1" 2>/dev/null || echo 0)
    if [ "${size}" -gt 5242880 ]; then
        mv -f "$1" "$1.1"
    fi
}

if ! pgrep -x dunst >/dev/null 2>&1; then
    rotate_log /config/dunst.log
    nohup dunst >>/config/dunst.log 2>&1 &
    sleep 0.25
fi

# The HTTP bridge also serves application controls when notifications are off.
if pgrep -f "/scripts/notifications/browser-notification-bridge.py" \
    >/dev/null 2>&1; then
    exit 0
fi

rotate_log /config/browser-notifications.log
nohup /scripts/notifications/browser-notification-bridge.py \
    >>/config/browser-notifications.log 2>&1 &

sleep 0.25
