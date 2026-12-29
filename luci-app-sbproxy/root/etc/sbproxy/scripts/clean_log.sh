#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2022-2023 ImmortalWrt.org

script_dir="$(dirname "$0")"
exec ucode -L "$script_dir" "$script_dir/clean_log.uc" "$@"
