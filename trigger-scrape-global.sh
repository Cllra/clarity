#!/bin/bash
set -euo pipefail

source /root/services/clarity/.env

# Welcher Workflow gestartet wird. Ohne Argument der Hauptlauf (Run 1, inkl. Asien).
# Die Zusatzlaeufe rufen das Skript mit global-scrape-2.yml auf (siehe crontab).
WORKFLOW="${1:-global-scrape.yml}"

RESPONSE=$(curl -s -o /tmp/clarity-global-trigger-resp.json -w "%{http_code}" \
  -X POST \
  -H "Authorization: token ${GITHUB_PAT}" \
  -H "Accept: application/vnd.github.v3+json" \
  https://api.github.com/repos/Cllra/clarity/actions/workflows/${WORKFLOW}/dispatches \
  -d '{"ref":"main"}')

echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] global-trigger ${WORKFLOW}: HTTP $RESPONSE"
if [ "$RESPONSE" != "204" ]; then
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] Fehler: $(cat /tmp/clarity-global-trigger-resp.json)"
  exit 1
fi
