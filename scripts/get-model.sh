#!/bin/sh
# Download the MediaPipe hand landmark model used by sign_worker.py
cd "$(dirname "$0")/.." && mkdir -p models
curl -fsSL -o models/hand_landmarker.task \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
echo "Saved models/hand_landmarker.task"
