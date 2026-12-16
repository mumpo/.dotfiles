#!/bin/bash

# Required parameters:
# @raycast.schemaVersion 1
# @raycast.title Edit Image Caption
# @raycast.mode silent

# Optional parameters:
# @raycast.packageName Photos
# @raycast.icon 🖼️
# @raycast.description Edit EXIF ImageDescription for the selected Finder image

SCRIPT_PATH="$HOME/scripts/add_image_caption.sh"

FILE="$(
  osascript <<'APPLESCRIPT'
tell application "Finder"
    if not running then return ""

    set selectedItems to selection

    if (count of selectedItems) = 0 then
        return ""
    end if

    try
        return POSIX path of (item 1 of selectedItems as alias)
    on error
        return ""
    end try
end tell
APPLESCRIPT
)"

if [[ -z "$FILE" ]]; then
    osascript -e 'display alert "Could not get Finder selection." message "Select a file in Finder and check that Raycast has permission to control Finder."'
    exit 1
fi

if [[ ! -f "$FILE" ]]; then
    osascript -e 'display alert "Finder selection is not a file."'
    exit 1
fi

source "$SCRIPT_PATH"

add_image_caption "$FILE"
