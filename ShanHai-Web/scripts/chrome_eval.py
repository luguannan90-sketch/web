#!/usr/bin/env python3
"""在已登录的 Google Chrome 当前标签页里执行一段 JavaScript。"""
import subprocess
import sys

js = sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read()
escaped = js.replace('\\', '\\\\').replace('"', '\\"')
script = 'tell application "Google Chrome" to execute front window\'s active tab javascript "' + escaped + '"'
proc = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
out = proc.stdout.strip()
if out:
    print(out)
if proc.returncode:
    print(proc.stderr.strip(), file=sys.stderr)
    sys.exit(proc.returncode)
