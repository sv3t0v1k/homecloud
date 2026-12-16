#!/usr/bin/env python3
"""Read-only external library planner. Signed workers use preflight directly."""
from pathlib import Path
import runpy
import sys


if __name__ == "__main__":
    preflight = runpy.run_path(str(Path(__file__).with_name("preflight.py")))
    sys.exit(preflight["external_profile_cli"]())
