#!/usr/bin/env bash
# Production deploy with the checks that `npm run build` does not make.
#
#   npm run deploy                 check, build, deploy, then test every function
#   npm run deploy -- --check      the checks only, nothing is deployed
#   npm run deploy -- --allow-dirty   deploy with uncommitted changes (they ship!)
#   npm run deploy -- --force      passed on to vercel (skip its build cache)
#
# Why each step exists (all happened):
#   - `vercel deploy` uploads the WORKING TREE, so uncommitted work went to
#     production without anyone deciding it should.
#   - `tsc -b` and `vite build` do not look at api/.
#   - A function can deploy clean and still die at load (an import from outside
#     api/): every nudge answered 500 for a day. A healthy function answers a
#     request with no login with 4xx, a broken one with 500.
set -euo pipefail
cd "$(dirname "$0")/.."

SCOPE=arthur-munhoz-projects
PROJECT=oneroof
SITE=https://one-roof-app.vercel.app
# What Vercel builds and serves. mobile/, marketing/, supabase/ and the docs
# are not part of a deploy, so changes there never block one.
SHIPPED=(api src public landing index.html casa.html vercel.json package.json package-lock.json vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json)

CHECK_ONLY=0; ALLOW_DIRTY=0; VERCEL_ARGS=()
for a in "$@"; do
  case "$a" in
    --check) CHECK_ONLY=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --force) VERCEL_ARGS+=(--force) ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

step() { printf '\n== %s\n' "$1"; }
fail() { printf '\nDEPLOY STOPPED: %s\n' "$1" >&2; exit 1; }

step "Vercel project"
linked=$(node -e 'try{process.stdout.write(require("./.vercel/project.json").projectName||"")}catch{}')
[ "$linked" = "$PROJECT" ] || fail "this folder is linked to '${linked:-nothing}', not '$PROJECT'. Run: npx vercel link --yes --project $PROJECT --scope $SCOPE"
echo "$PROJECT"

step "Uncommitted changes in what gets deployed"
dirty=$(git status --porcelain -- "${SHIPPED[@]}")
if [ -n "$dirty" ]; then
  echo "$dirty"
  if [ "$ALLOW_DIRTY" = 1 ]; then
    echo "(--allow-dirty: these go to production as they are)"
  elif [ "$CHECK_ONLY" = 1 ]; then
    echo "(a deploy would stop here; commit them or pass --allow-dirty)"
  else
    fail "the files above are not committed and would go to production. Commit them, or pass --allow-dirty to ship them anyway."
  fi
else
  echo "none"
fi

step "Imports that leave api/"
# Vercel bundles only api/: a relative import that climbs out compiles and
# deploys, then fails when the function loads.
if grep -nE "from ['\"]\.\./|import\(['\"]\.\./|require\(['\"]\.\./" api/*.ts; then
  fail "a file in api/ imports from outside api/ (lines above). Copy the code into api/ instead."
fi
echo "none"

step "Type-check api/"
npx tsc --noEmit --ignoreConfig --esModuleInterop --skipLibCheck \
  --module esnext --moduleResolution bundler --target es2022 --strict \
  --types node api/*.ts || fail "api/ does not type-check"
echo "ok"

step "Build"
log=$(mktemp)
npm run build --silent >"$log" 2>&1 || { tail -40 "$log"; fail "npm run build failed"; }
echo "ok"

smoke() {
  # A POST with no login: any answer except 5xx / 404 means the function loaded.
  local bad=0 f name code
  for f in api/*.ts; do
    name=$(basename "$f" .ts)
    code=$(curl -s -o /dev/null -m 30 -w '%{http_code}' -X POST "$SITE/api/$name" \
      -H 'content-type: application/json' -d '{}' || echo 000)
    case "$code" in
      5*|404|000) printf '  %-26s %s  <- BROKEN\n' "$name" "$code"; bad=1 ;;
      *) printf '  %-26s %s\n' "$name" "$code" ;;
    esac
  done
  return $bad
}

if [ "$CHECK_ONLY" = 1 ]; then
  step "Functions in production now (nothing deployed)"
  smoke || fail "a function in production is not answering"
  printf '\nChecks passed. Nothing was deployed.\n'
  exit 0
fi

step "Deploy"
npx vercel deploy --prod --yes --scope "$SCOPE" ${VERCEL_ARGS[@]+"${VERCEL_ARGS[@]}"}

step "Functions after the deploy"
smoke || fail "a function does not load in production. See: npx vercel logs <deployment-url> --json"

printf '\nDeployed: %s at commit %s%s\n' "$SITE" "$(git rev-parse --short HEAD)" "$([ -n "$dirty" ] && echo ' + uncommitted changes')"
