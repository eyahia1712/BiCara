#!/bin/sh
# Opens the BiCara engine in its own Chrome window that may play audio without a click.
exec open -na "Google Chrome" --args --user-data-dir="$HOME/.bicara-chrome" \
  --autoplay-policy=no-user-gesture-required --use-fake-ui-for-media-stream \
  --new-window "http://localhost:3000/bridge.html"
