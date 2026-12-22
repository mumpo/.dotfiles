#!/usr/bin/env bash
# Turns the run's working dir into a repo whose only change is the case's fixture, staged as new lines.
set -eu

case_dir="$1"

git init -q
git -c user.name=eval -c user.email=eval@example.com commit -q --allow-empty -m "init"
cp -R "$case_dir/files/." .
git add -A
