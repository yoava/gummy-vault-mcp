.DEFAULT_GOAL := help

help: ## list supported targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-12s %s\n", $$1, $$2}'

docs: ## validate governance, document layers, and PRD/EARS structure
	@python3 scripts/check_governance.py
	@prds=$$(find docs/current/product docs/work/product -type f -name 'PRD-[0-9]*.md' -print 2>/dev/null); \
	if test -n "$$prds"; then python3 scripts/check_prd.py $$prds; fi

approve: ## move an approved draft into docs/current (DOC=docs/work/...)
	@python3 scripts/move_doc.py approve "$(DOC)"

close: ## move finished work into docs/records (DOC=docs/work/...)
	@python3 scripts/move_doc.py close "$(DOC)"

toolchain: ## check that node matches the .nvmrc pin
	@want="v$$(cat .nvmrc)"; have="$$(node --version)"; \
	test "$$have" = "$$want" || { echo "toolchain: node $$have, .nvmrc pins $$want" >&2; exit 1; }

node_modules/.package-lock.json: package-lock.json
	@npm ci --ignore-scripts

deps: node_modules/.package-lock.json ## install the reviewed lockfile (npm ci) when it changed

build: deps ## compile src/ to dist/ (tsc)
	@npm run build

format: ## check tracked and staged files for whitespace errors
	@git diff --check $$(git hash-object -t tree /dev/null) --
	@git diff --cached --check

lint: deps docs format ## governance docs, whitespace, type check, then ESLint
	@npm run lint

lint-fast: deps docs format ## fast Stop-hook feedback; a failure blocks the stop once
	@npm run lint

test: deps ## policy-script tests, then Vitest under a temporary HOME
	@python3 -m unittest scripts/test_agentic_gates.py
	@node=$$(node -p process.execPath) && home=$$(mktemp -d) && \
	HOME="$$home" "$$node" node_modules/vitest/vitest.mjs run; rc=$$?; rm -rf "$$home"; exit $$rc

verify: toolchain build lint test ## run the complete local and CI gate
	@echo "verify: OK (toolchain + build + docs + format + lint + tests)"

.PHONY: help docs approve close toolchain deps build format lint lint-fast test verify

# make never rebuilds this file: without the rule a newer Makefile.sh, Makefile.c or s.Makefile replaces it.
Makefile: ;
