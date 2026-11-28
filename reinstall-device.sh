#!/bin/sh
# Put the BiCara firmware back on the ESP-Mosaico (after someone installed another app).
# 1) Plug the Mosaico into this laptop by USB-C.
# 2) If it does not show up: turn it off, hold the AI button and press POWER once (Vibe Mode).
# 3) Run: ./reinstall-device.sh
cd "$HOME/esp/esp-mosaico-vibe" || exit 1
/opt/homebrew/bin/python3.12 mosaico.py iris system-update --project projects/bicara
echo ""
echo "Done. Now do one real power cycle so the camera starts cleanly:"
echo "  unplug USB -> short-press POWER (off) -> plug USB in -> short-press POWER (on)"
echo "Then run ./start-all.sh"
