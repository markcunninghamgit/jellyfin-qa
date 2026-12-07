#!/bin/bash
# One-time server setup: wizard (password for the seeded 'root' user, renamed
# to 'admin'), second user 'bob', media library. Safe to re-run.
set -e
BASE=http://localhost:8096
AUTH='Authorization: MediaBrowser Client="SyncPlayTest", Device="setup", DeviceId="setup-device", Version="1.0.0"'

auth_header() { # $1 = token
  echo "Authorization: MediaBrowser Token=\"$1\", Client=\"SyncPlayTest\", Device=\"setup\", DeviceId=\"setup-device\", Version=\"1.0.0\""
}

if curl -s "$BASE/System/Info/Public" | grep -q '"StartupWizardComplete":true'; then
  echo "wizard already complete"
else
  curl -s -X POST "$BASE/Startup/User" -H "$AUTH" \
    -H 'Content-Type: application/json' \
    -d '{"Name":"admin","Password":"adminadmin"}' >/dev/null
  curl -s -X POST "$BASE/Startup/CompleteWizard" -H "$AUTH" >/dev/null
  echo "wizard complete"
fi

TOKEN=$(curl -s -X POST "$BASE/Users/AuthenticateByName" \
  -H 'Authorization: MediaBrowser Client="SyncPlayTest", Device="setup", DeviceId="setup-device", Version="1.0.0"' \
  -H 'Content-Type: application/json' \
  -d '{"Username":"admin","Pw":"adminadmin"}' | jq -r .AccessToken)

# Create user 'bob' if missing.
USERS=$(curl -s "$BASE/Users" -H "$(auth_header "$TOKEN")")
if ! echo "$USERS" | grep -q '"Name":"bob"'; then
  curl -s -X POST "$BASE/Users/New" -H "$(auth_header "$TOKEN")" \
    -H 'Content-Type: application/json' \
    -d '{"Name":"bob","Password":"bobbob"}' >/dev/null
  echo "user bob created"
fi

# Create the Movies library if missing.
LIBS=$(curl -s "$BASE/Library/VirtualFolders" -H "$(auth_header "$TOKEN")")
if ! echo "$LIBS" | grep -q '"Name":"Movies"'; then
  curl -s -X POST "$BASE/Library/VirtualFolders?name=Movies&collectionType=movies&paths=/media&refresh=true" \
    -H "$(auth_header "$TOKEN")" >/dev/null
  echo "library Movies created"
fi

# Trigger a library scan and wait for at least one movie.
curl -s -X POST "$BASE/Library/Refresh" -H "$(auth_header "$TOKEN")" >/dev/null
for i in $(seq 1 30); do
  COUNT=$(curl -s "$BASE/Items?recursive=true&includeItemTypes=Movie&limit=1" \
    -H "$(auth_header "$TOKEN")" | jq -r '.TotalRecordCount')
  [ "$COUNT" != "0" ] && [ -n "$COUNT" ] && echo "media indexed: $COUNT item(s)" && exit 0
  sleep 2
done
echo "no media indexed" >&2
exit 1
