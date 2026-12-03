# deploy/Makefile -- install / upgrade / verify / recon for one node.
#
# These four targets are the whole operator surface described in the README
# ("Install, upgrade, update"): install and upgrade are the same entry point,
# and update is `make upgrade`. Every target returns one of the shared exit
# codes: 0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN.
#
# `make` with no target prints this usage and fails with 64.
#
# Exit codes: make can only return 0 or 2; deploy/deploy returns the documented code.
#
# Where several checks run inside a target the worst severity wins; that
# combining happens in deploy/bootstrap-deploy.sh.
#
# The work lives in deploy/bootstrap-deploy.sh so that install, upgrade, verify
# and recon share one entry point rather than four copy-pasted procedures.

SHELL := /bin/bash
.DEFAULT_GOAL := usage

DEPLOY_DIR := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
BOOTSTRAP := $(DEPLOY_DIR)/bootstrap-deploy.sh

# Node name; selects deploy/connectors/source-mariadb-<node>.json and friends.
NODE ?=

.PHONY: usage install upgrade verify recon gate node

usage:
	@printf '%s\n' \
	  'usage: make <target> NODE=<node>' \
	  '' \
	  '  install   fresh node, empty data directory: provision the database,' \
	  '            the Connect worker and the connectors, then verify' \
	  '  upgrade   existing node, schema-only mode: additive migrations only,' \
	  '            no table drops, connectors re-registered under the same names' \
	  '  verify    run this node against the shared checks (worst severity wins)' \
	  '  recon     read-only drift report from scripts/recon_check.py' \
	  '  gate      pre-deploy gate (selftests, explorer, coins; worst wins);' \
	  '            no NODE needed -- it checks the machine, not a node' \
	  '' \
	  'exit: 0 PASS, 1 FAIL, 2 HARNESS ERROR, 3 BLOCKED, 4 NOT RUN, 64 usage' \
	  '' \
	  'make itself can only exit 0 or 2; for the real code run' \
	  'deploy/deploy <target> NODE=<node>' >&2
	@exit 64

# Guard for the targets that act on exactly one named node.
node:
	@if [ -z '$(NODE)' ]; then \
	  printf 'usage: NODE is required, e.g. make verify NODE=<node>\n' >&2; \
	  exit 64; \
	fi

install: node
	@$(BOOTSTRAP) install '$(NODE)'

upgrade: node
	@$(BOOTSTRAP) upgrade '$(NODE)'

verify: node
	@$(BOOTSTRAP) verify '$(NODE)'

recon: node
	@$(BOOTSTRAP) recon '$(NODE)'

# The pre-deploy gate install and upgrade run first. No NODE: the gate is about
# the machine, not a node, so this target has no node guard.
gate:
	@$(BOOTSTRAP) gate
