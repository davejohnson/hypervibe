#!/bin/bash
set -euo pipefail

# Released images had large gaps between compressed blocks. Use one
# compression task and LZMA, which every supported Mac can read.
hdiutil convert "$1" -format ULMO -tasks 1 -ov -o "$2" >/dev/null
hdiutil verify "$2" >/dev/null
