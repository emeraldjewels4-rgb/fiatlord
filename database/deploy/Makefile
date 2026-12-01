SHELL := /bin/bash

ROOT := $(abspath $(CURDIR)/..)
PYTHON ?= python3
BOOTSTRAP := $(CURDIR)/bootstrap-deploy.sh

.PHONY: install upgrade update verify recon coins check help

help:
	@echo "Targets: install upgrade update verify recon coins check"

install:
	$(BOOTSTRAP) install

upgrade:
	$(BOOTSTRAP) upgrade

update:
	$(BOOTSTRAP) --config-only

verify:
	$(PYTHON) $(ROOT)/scripts/recon_check.py

recon: verify

coins:
	$(PYTHON) $(ROOT)/scripts/coins_check.py --coins-check

check:
	bash -n $(BOOTSTRAP)
	bash -n $(ROOT)/scripts/cron/recon-wrapper.sh
	$(PYTHON) -m py_compile $(ROOT)/scripts/apply_consumer.py \
		$(ROOT)/scripts/coins_check.py $(ROOT)/scripts/recon_check.py
	for f in $(ROOT)/deploy/connectors/*.json; do $(PYTHON) -m json.tool "$$f" >/dev/null; done
	@echo "scaffold checks passed"
