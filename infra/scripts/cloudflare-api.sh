# shellcheck shell=bash
# Sourced by the other scripts. Needs CLOUDFLARE_API_TOKEN.

# cf_request METHOD PATH [JSON]: prints the response body, then the HTTP status on a last line.
cf_request() {
	# The token goes to curl on stdin, which keeps it out of the process list.
	printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
		curl -sS -K - -X "$1" -H 'Content-Type: application/json' ${3:+--data "$3"} \
			-w '\n%{http_code}' "https://api.cloudflare.com/client/v4/$2"
}

# cf_api METHOD PATH [JSON]: prints the response body and fails unless the status is 2xx.
cf_api() {
	local response status
	response=$(cf_request "$@") || return
	status=${response##*$'\n'}
	response=${response%$'\n'*}
	if [[ $status != 2* ]]; then
		printf 'Cloudflare API %s returned %s for a %s: %s\n' "$1" "$status" "${2##*/}" "$response" >&2
		return 1
	fi
	printf '%s\n' "$response"
}
