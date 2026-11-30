# Shared explicit loader. Quoted assignments only; file content is never sourced.
set +x
recovery_assignments="$(python3 -B "$SCRIPT_DIR/recovery_config.py")" || exit 2
eval "$recovery_assignments"
unset recovery_assignments
# Share Docker command authority with Python recovery.
docker() {
  python3 -B "$SCRIPT_DIR/recovery_config.py" docker "$@"
}
