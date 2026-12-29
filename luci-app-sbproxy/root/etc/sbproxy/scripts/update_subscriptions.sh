#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2023 ImmortalWrt.org

. /etc/sbproxy/scripts/update_jobs.sh || exit 1
lock_update_job || exit "$?"
run_subscription_update 0
