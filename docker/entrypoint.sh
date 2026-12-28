#!/bin/sh
set -eu
umask 077
# QQ is optional: without an account NapCat does not start. The app image has none: NapCat runs in the account's own
# container on this container's network.
if [ "${YESIMBOT_IMAGE:-}" != app ] && [ -n "${QQ_ACCOUNT:-}" ]; then
  export NAPCAT_AUTOSTART=true
else
  export NAPCAT_AUTOSTART=false
fi
export QQ_ACCOUNT="${QQ_ACCOUNT:-}"
# QQ switched to an external backend leaves the built-in NapCat stopped; init says so.
external="$(node /opt/yesimbot/docker/init.mjs)"
if [ "$external" = qq-external ]; then export NAPCAT_AUTOSTART=false; fi
exec /usr/bin/tini -- /usr/bin/supervisord -c /opt/yesimbot/docker/supervisord.conf
