#!/bin/sh
set -eu

# When the container stops, let the running openclaw command release its install lock first.
trap 'exit 143' TERM

state_dir=${OPENCLAW_STATE_DIR:-"$HOME/.openclaw"}
package_dir=${OPERANT_PLUGIN_PACKAGE_DIR:-/usr/local/share/operant/openclaw/plugins}

prune_channel_test_harnesses() {
  find "$state_dir" \( -path "*/slack/dist/*test-harness*.js" -o -path "*/msteams/dist/*test-harness*.js" \) -type f -delete 2>/dev/null || true
}

has_plugin() {
  openclaw plugins list --json 2>/dev/null | node -e '
const [pluginId, version] = process.argv.slice(1);
let source = "";
process.stdin.on("data", (chunk) => { source += chunk; });
process.stdin.on("end", () => {
  const plugin = (JSON.parse(source).plugins || []).find((item) => item.id === pluginId);
  process.exit(plugin && plugin.version === version ? 0 : 1);
});
' "$1" "$2" 2>/dev/null
}

# State volumes outlive images, so a plugin that is present can still be an old copy.
# Install whenever its version differs from the package shipped in this image.
ensure_plugin() {
  plugin_id=$1
  package_pattern=$2
  failure_message=$3
  fatal=${4:-yes}
  tarball=$(ls "$package_dir"/$package_pattern 2>/dev/null | head -1)
  version=$(basename "$tarball" | sed -E 's/^[a-z-]+-([0-9].*)\.tgz$/\1/')

  if [ -n "$tarball" ]; then
    if has_plugin "$plugin_id" "$version"; then
      return 0
    fi
    log_file="/tmp/openclaw-${plugin_id}-plugin-install.log"
    # OpenClaw rolls an install back when it cannot write its config, and the generated
    # config is mounted read-only, so install against a throwaway copy. These packages
    # are pinned in the Operant image, so their source and capabilities are accepted here.
    config_copy=$(mktemp -d)
    # A new install has no config until someone saves credentials.
    cp "$OPENCLAW_CONFIG_PATH" "$config_copy/openclaw.json" 2>/dev/null || echo '{}' >"$config_copy/openclaw.json"
    OPENCLAW_CONFIG_PATH="$config_copy/openclaw.json" OPENCLAW_CONFIG_READONLY=0 \
      openclaw plugins install --force --accept-capabilities "$tarball" >"$log_file" 2>&1 || true
    rm -rf "$config_copy"
    if has_plugin "$plugin_id" "$version"; then
      return 0
    fi
    cat "$log_file" >&2
  fi

  echo "$failure_message" >&2
  if [ "$fatal" = "no" ]; then
    echo "Continuing without the ${plugin_id} plugin (non-fatal); the gateway will still serve other configured channels." >&2
    return 0
  fi
  exit 1
}

prune_channel_test_harnesses
ensure_plugin "slack" "openclaw-slack-*.tgz" "OpenClaw Slack plugin is not installed; the gateway cannot serve Slack channels."
ensure_plugin "msteams" "openclaw-msteams-*.tgz" "OpenClaw Microsoft Teams plugin is not installed; Teams channels will be unavailable (Slack-only stacks can ignore this)." "no"
ensure_plugin "operant" "operant-openclaw-plugin-*.tgz" "Operant plugin is not installed; per-user policy and memory/skills tools will not be available in this gateway."
prune_channel_test_harnesses

# The generated config turns off OpenClaw's first-run ritual, but gateways started before
# that still hold its instructions and keep asking people what to call the bot.
bootstrap_file="$state_dir/workspace/BOOTSTRAP.md"
if grep -qs "Birth Sequence" "$bootstrap_file"; then
  rm -f "$bootstrap_file"
fi

# In Operant an approval covers one run, so drop OpenClaw's "Allow Always" choice. This
# setting lives in OpenClaw's state, not in the generated config.
openclaw approvals get --json | node -e '
let source = "";
process.stdin.on("data", (chunk) => { source += chunk; });
process.stdin.on("end", () => {
  const { file } = JSON.parse(source);
  file.defaults = { ...file.defaults, allowAlways: false };
  process.stdout.write(JSON.stringify(file));
});
' >/tmp/openclaw-approvals.json
openclaw approvals set --file /tmp/openclaw-approvals.json >/dev/null
