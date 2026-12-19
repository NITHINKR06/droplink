# Runbook: Upload Storage & WebSocket Incidents

## 1. `/health/ready` Returns `503` (Storage Unwritable or Low Disk)

### Symptoms
- Railway/Render health check fails on `GET /health/ready`.
- Uploads fail with `500` or `OSError: No space left on device`.

### Diagnosis
1. Check readiness details:
   ```bash
   curl -s http://localhost:8000/health/ready
   ```
2. Inspect `UPLOAD_DIR` usage and orphaned temporary files:
   ```bash
   du -sh "${UPLOAD_DIR:-uploads}"
   ls -la "${UPLOAD_DIR:-uploads}" | grep -E '\.part$|^droplink-'
   df -h "${UPLOAD_DIR:-uploads}"
   ```

### Recovery
1. Remove orphaned `.part` files older than active uploads:
   ```bash
   find "${UPLOAD_DIR:-uploads}" -name '*.part' -mmin +15 -delete
   ```
2. Remove stale temporary ZIP archives in `/tmp` if any:
   ```bash
   find /tmp -maxdepth 1 -name 'tmp*.zip' -mmin +30 -delete
   ```
3. If the disk is still full, enable or lower `EXPIRY_HOURS` (e.g. `EXPIRY_HOURS=24`) or clear old files via `DELETE /files`.
4. Re-verify `GET /health/ready` returns `200`.

---

## 2. WebSocket Disconnect Storms / High `droplink_ws_connections`

### Symptoms
- Clients stay in `Reconnecting…` or `droplink_ws_connections` spikes/drops rapidly in `/metrics`.

### Diagnosis
1. Check current metrics:
   ```bash
   curl -s http://localhost:8000/metrics | grep -E 'droplink_ws_connections|droplink_http_requests_total'
   ```
2. Confirm reverse proxy (Railway/Render/NGINX) supports WebSocket `Upgrade` headers and idle timeouts are not aggressively closing `/ws`.

### Recovery
1. Verify clients are using exponential backoff with jitter (prevents thundering-herd reconnects).
2. Restart the service if file descriptors are exhausted, then verify `GET /health/ready` returns `200`.

---

## 3. Monitoring Stack Quick Commands

- Start stack: `docker compose -f docker-compose.monitoring.yml up -d`
- Check status: `docker compose -f docker-compose.monitoring.yml ps`
- Stop stack: `docker compose -f docker-compose.monitoring.yml down`
- Default UIs: DropLink (`:8000`), Prometheus (`:9091`), Alertmanager (`:9094`), Grafana (`:3002`).
