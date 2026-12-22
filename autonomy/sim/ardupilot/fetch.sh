#!/bin/sh
# Fetch the ArduPilot Copter SITL binary (not committed: 7 MB).
set -e
cd "$(dirname "$0")"
curl -sSL -o arducopter \
  https://firmware.ardupilot.org/Copter/stable/SITL_x86_64_linux_gnu/arducopter
chmod +x arducopter
echo "ArduPilot Copter SITL ready"
