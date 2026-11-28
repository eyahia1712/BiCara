#!/bin/sh
# Start everything BiCara needs on the laptop: server, sign recogniser, voice engine.
# Usage: ./start-all.sh   (Mosaico plugged in by USB and switched on with a SHORT press)
cd "$(dirname "$0")"
pkill -f "node server.js" 2>/dev/null
pkill -f "sign_worker.py" 2>/dev/null
pkill -f "bicara-chrome" 2>/dev/null
sleep 1
mkdir -p logs
nohup node server.js > logs/server.log 2>&1 &
sleep 3
nohup .venv/bin/python sign_worker.py > logs/worker.log 2>&1 &
sleep 2
./start-engine.sh
echo "BiCara started. Engine window opens in Chrome; logs are in ./logs"
echo "Check:  curl -s localhost:3000/api/device/status"
