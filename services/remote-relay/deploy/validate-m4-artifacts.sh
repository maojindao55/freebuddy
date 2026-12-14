#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
compose_file="$script_dir/compose.yaml"
m4_override_file="$script_dir/compose.m4.yaml"
env_file="$script_dir/remote-relay.m4.env.example"

compose_example() {
	env -i PATH="$PATH" HOME="${HOME:-}" docker compose --env-file "$env_file" \
		-f "$compose_file" -f "$m4_override_file" config "$@"
}

compose_example --quiet
rendered=$(compose_example)

if printf '%s\n' "$rendered" | grep -Eq 'published:[[:space:]]*"?8080"?'; then
	echo "M4 deployment validation failed: Relay port 8080 is publicly published" >&2
	exit 1
fi

printf '%s\n' "$rendered" | awk '
BEGIN {
	section = ""
	subsec = ""
	relay_has_internal = 0
	relay_has_outbound = 0
	caddy_has_edge = 0
	caddy_has_internal = 0
	caddy_has_outbound = 0
	internal_is_internal = 0
	outbound_is_bridge = 0
	outbound_is_internal = 0
	has_bad_port = 0
}
/^services:/ { section = "services"; subsec = ""; next }
/^networks:/ { section = "networks"; subsec = ""; next }
/^[^ ]/ { section = ""; subsec = ""; next }
section == "services" && /^  relay:/ { subsec = "relay"; next }
section == "services" && /^  caddy:/ { subsec = "caddy"; next }
section == "services" && /^  [a-zA-Z0-9_-]+:/ { subsec = "other"; next }
section == "networks" && /^  relay_internal:/ { subsec = "net_internal"; next }
section == "networks" && /^  relay_outbound:/ { subsec = "net_outbound"; next }
section == "networks" && /^  [a-zA-Z0-9_-]+:/ { subsec = "other"; next }

subsec == "relay" && /^      relay_internal:/ { relay_has_internal = 1 }
subsec == "relay" && /^      relay_outbound:/ { relay_has_outbound = 1 }
subsec == "relay" && /^    ports:/ { has_bad_port = 1 }

subsec == "caddy" && /^      edge:/ { caddy_has_edge = 1 }
subsec == "caddy" && /^      relay_internal:/ { caddy_has_internal = 1 }
subsec == "caddy" && /^      relay_outbound:/ { caddy_has_outbound = 1 }
subsec == "caddy" && /(WECHAT_APP_SECRET|TOKEN_HASH_PEPPER|ADMIN_OPENID|DEV_AUTH_ADMIN_TOKEN|DEV_AUTH_HOST_TOKEN)/ {
	print "M4 validation failed: caddy must not receive Relay secrets" > "/dev/stderr"
	exit 1
}
subsec == "caddy" && /published:/ {
	if ($0 !~ /published:[[:space:]]*"?(80|443)"?([[:space:]]|$)/) {
		has_bad_port = 1
	}
}

subsec == "net_internal" && /^    internal:[[:space:]]*true/ { internal_is_internal = 1 }
subsec == "net_outbound" && /^    driver:[[:space:]]*bridge/ { outbound_is_bridge = 1 }
subsec == "net_outbound" && /^    internal:[[:space:]]*true/ { outbound_is_internal = 1 }

END {
	if (!relay_has_internal) { print "M4 validation failed: relay missing relay_internal" > "/dev/stderr"; exit 1 }
	if (!relay_has_outbound) { print "M4 validation failed: relay missing relay_outbound" > "/dev/stderr"; exit 1 }
	if (!caddy_has_edge || !caddy_has_internal) { print "M4 validation failed: caddy missing edge or relay_internal" > "/dev/stderr"; exit 1 }
	if (caddy_has_outbound) { print "M4 validation failed: caddy must not join relay_outbound" > "/dev/stderr"; exit 1 }
	if (!internal_is_internal) { print "M4 validation failed: relay_internal must remain internal: true" > "/dev/stderr"; exit 1 }
	if (!outbound_is_bridge || outbound_is_internal) { print "M4 validation failed: relay_outbound must be a non-internal bridge network" > "/dev/stderr"; exit 1 }
	if (has_bad_port) { print "M4 validation failed: unexpected published port" > "/dev/stderr"; exit 1 }
}
'

echo "M4 deployment artifacts validated"
