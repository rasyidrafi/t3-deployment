# Parent commands keep this advisory lock while calling the other deployment scripts.
if [[ -z ${T3_DEPLOY_LOCK_HELD:-} ]]; then
  exec 9<.
  flock -n 9 || { echo "Another T3 deployment command is using this checkout." >&2; exit 1; }
  export T3_DEPLOY_LOCK_HELD=1
fi
