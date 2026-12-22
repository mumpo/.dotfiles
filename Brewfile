brew "wget"
brew "ripgrep"
brew "mise"
# Run by claude/.claude/skills/mumpo/bin/git: plugin eval sandboxes can't run Apple's /usr/bin/git stub
brew "git"
# Used by mise to verify node downloads
brew "gpg"
# JS runtime
brew "oven-sh/bun/bun"
# Fuzzy finder
brew "fzf"
# Fuzzy finder for Makefiles and npm/yarn scripts
brew "fzf-make"
brew "nvim"
brew "lazygit"
# Disk usage tool
brew "dust"
# Nicer ls
brew "eza"
# Like "cat" but with colors
brew "bat"
# Like "find" but better
brew "fd"
# Nice customizable prompt
brew "starship"
# Managing docker from the terminal
brew "lazydocker"
# Github CLI
brew "gh"
# tmux
brew "tmux"
# Resource monitor
brew "btop"
# Postgres
brew "postgresql"
# Video tools
brew "ffmpeg"
# Tree-sitter CLI (for nvim)
brew "tree-sitter-cli"
# Structural search of code
brew "ast-grep"
# id3v2 tag editor (id3v2 are metadata tags found in mp3 files)
brew "id3v2"
# Library to read, create and modify MP4 files (as well as m4a)
brew "mp4v2"
# Python package manager (faster than pipx)
brew "uv"
# Herdr To do storage and Claude prompt hook
brew "python"
brew "jq"
# Alternative to docker desktop for macOS
brew "colima"
# Go debugger
brew "delve"
# Spreadsheet calculator in the terminal
brew "sc-im"
# Terraform LSP
tap "hashicorp/tap"
brew "hashicorp/tap/terraform-ls"
# Cost-saving tool for llms
brew "rtk"
# EXIF metadata image editor
brew "exiftool"

## Yazi dependencies
# File manager
brew "yazi"
# Preview HEIC images in yazi
brew "imagemagick"
# 7-zip (better integrated with yazi)
brew "p7zip"
# Preview tag data for audio/video
brew "media-info"

# Notify consumers (tmux, nvim) when macOS switches to light/dark mode
tap "cormacrelf/tap"
brew "cormacrelf/tap/dark-notify"

cask "font-fira-code-nerd-font"
cask "font-inter"
cask "font-fira-sans"
cask "font-jetbrains-mono"
cask "ghostty"
cask "gimp"
cask "spotify"
cask "whatsapp"
cask "calibre"
# Voice input
cask "superwhisper"
# HTTP/S proxy
cask "mitmproxy"
# Audio editor
cask "audacity"
# Video player
cask "vlc"
cask "claude-code"
# MacOS better launcher
cask "raycast"

if ENV["HOMEBREW_INSTALL_PERSONAL_DEPENDENCIES"] == "true"
  # Subsonic music player, electron based
  tap "kgarner7/feishin"
  cask "feishin", args: { no_quarantine: true }

  # OpenAI coding agent
  cask "codex"
end
