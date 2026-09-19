#!/usr/bin/env bash
#
# Scans tracked files for code hidden from casual review.
#
# Added after malicious code was found appended to eslint.config.mjs behind a
# run of 273 tab characters, where it sat undetected for five weeks. Standard
# tooling misses this: npm audit only knows about published CVEs, and SAST
# scanners read source directories, not build configs.
#
# Exits non-zero on any finding so it can gate CI.

set -uo pipefail

MAX_LINE_LEN=1000   # longest legitimate line in this repo is 81 chars
MAX_WS_RUN=40       # consecutive tabs/spaces used to push code off-screen

# Paths that legitimately contain long lines.
SKIP_RE='^(package-lock\.json|.*\.min\.(js|css)|.*\.svg|.*\.map)$'

# Indicators from the September 2026 incident.
IOC_RE='A8-5066|0xa322E5f3D311D3080e6f0121063e9aDC2490Ef1a|eth\.blockscout\.com|x-payload-b64'

# This file quotes those indicators, so it is exempt from the IOC rule only.
# The length and padding rules below still apply to it.
SELF="$(git ls-files --full-name -- "${BASH_SOURCE[0]}" 2>/dev/null | head -1)"

findings=0

report() {
  printf '  %s\n' "$1"
  findings=$((findings + 1))
}

echo "Scanning tracked files for hidden code..."

while IFS= read -r file; do
  [ -f "$file" ] || continue
  [[ "$file" =~ $SKIP_RE ]] && continue

  # Skip binaries.
  if ! grep -Iq . "$file" 2>/dev/null; then
    continue
  fi

  # 1. Over-long lines.
  while IFS= read -r hit; do
    report "LONG LINE   $file:$hit"
  done < <(awk -v m="$MAX_LINE_LEN" 'length > m { print NR " (" length " chars)" }' "$file")

  # 2. Whitespace runs used to scroll code out of view.
  while IFS= read -r hit; do
    report "WS PADDING  $file:$hit"
  done < <(awk '
    match($0, /[ \t]{'"$MAX_WS_RUN"',}[^ \t]/) { print NR " (whitespace run then code)" }
  ' "$file")

  # 3. Known indicators of compromise.
  if [ "$file" != "$SELF" ]; then
    while IFS= read -r hit; do
      report "IOC MATCH   $file:$hit"
    done < <(grep -nEi "$IOC_RE" "$file" 2>/dev/null | cut -d: -f1 | sort -u)
  fi

done < <(git ls-files)

echo
if [ "$findings" -eq 0 ]; then
  echo "PASS - no hidden code found."
  exit 0
fi

echo "FAIL - $findings finding(s). Inspect each before committing."
echo "View a suspect line with:  sed -n '<line>p' <file> | cat -A | head"
exit 1
