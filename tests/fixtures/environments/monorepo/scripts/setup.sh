#!/usr/bin/env bash
# Pinned setup script (the baseline's copy, never the head's). It records that it ran and from where.
echo "setup:baseline@$(basename "$PWD")" >> .sequence
