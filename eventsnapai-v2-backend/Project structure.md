# EventSnapAI v2 — Technical Onboarding & Progress Document

**Project:** EventSnapAI (by RaidCloud)
**Version:** 2.0.0 (in progress)
**Document purpose:** Complete technical onboarding for a new DevOps engineer joining mid-project. Covers architecture decisions, all infrastructure deployed to date, all code written, what is still pending, and the exact deployment sequence to follow.
**Last updated:** 2026-05-31

---

## Table of Contents

1. [What EventSnapAI Is](#1-what-eventsnapai-is)
2. [Why v2 — Migration Rationale](#2-why-v2--migration-rationale)
3. [Hardware Inventory](#3-hardware-inventory)
4. [Network Map — All IPs and Ports](#4-network-map--all-ips-and-ports)
5. [Infrastructure: Unraid Bare Metal](#5-infrastructure-unraid-bare-metal)
6. [Infrastructure: Ubuntu VM-1 (Primary)](#6-infrastructure-ubuntu-vm-1-primary)
7. [Infrastructure: Ubuntu VM-2 (Standby)](#7-infrastructure-ubuntu-vm-2-standby)
8. [Application Architecture — Four Pipelines](#8-application-architecture--four-pipelines)
9. [Database Schema](#9-database-schema)
10. [Codebase Structure — What Has Been Written](#10-codebase-structure--what-has-been-written)
11. [Environment Variables Reference](#11-environment-variables-reference)
12. [What Is Deployed vs What Is Pending](#12-what-is-deployed-vs-what-is-pending)
13. [Remaining Deployment Steps — Exact Sequence](#13-remaining-deployment-steps--exact-sequence)
14. [Production Upgrade Checklist](#14-production-upgrade-checklist)
15. [Key Decisions Log](#15-key-decisions-log)
16. [Credentials and Secrets Reference](#16-credentials-and-secrets-reference)

---

## 1. What EventSnapAI Is

EventSnapAI is a SaaS platform for Indian event photographers. Photographers (managers) upload event photos. Guests (visitors) scan a QR code at the event, take a selfie, and the system uses face recognition to find and return all photos containing that guest — instantly, with no manual tagging.

**User roles:**
- `admin` — RaidCloud staff, full system access
- `manager` — photographer/event organiser, uploads photos, manages events
- `user` — client of manager(user) and in collab mode - collaborative event member (multi-photographer events)
- `visitor` — event guest, selfie-based photo search, no account needed

**Key features:**
- Face recognition search (InsightFace ArcFace, buffalo_l model)
- Event-isolated vector search (pgvector, no cross-event leakage)
- Collaborative events (multiple photographers per event)
- Photo album curation
- Per-photo favoriting
- Razorpay payment integration (per-photo paid downloads)
- Admin notification system (push to managers)
- Feedback widget (all portals)
- Mobile app push notifications (Expo SDK)
- Manager analytics and diagnostics dashboard

---

## 2. Why v2 — Migration Rationale

| Component | v1 (original) | v2 (new) | Reason |
|-----------|--------------|----------|--------|
| Face recognition | CompreFace (Docker, external service) | InsightFace buffalo_l (FastAPI sidecar) | CompreFace scans all events globally — no isolation. InsightFace + pgvector scopes every search to one event_id |
| Vector storage | CompreFace internal | pgvector HNSW in Postgres | Event-scoped ANN search, cosine distance, replicates with Postgres standby |
| Object storage | RustFS (S3-compatible, single node) | SeaweedFS (master + volume + filer, S3-compatible) | SeaweedFS has proven distributed storage, cold-tier support, filer metadata in Postgres |
| Upload pipeline | Synchronous (multer memory → CompreFace → return 207) | Async queue (multer disk → BullMQ → worker → SeaweedFS → InsightFace → pgvector) | Prevents event loop blocking under burst uploads. Returns 202 immediately |
| WebSocket | Not present | Socket.io + Redis pub/sub adapter | Cross-VM real-time pipeline progress to manager browser |
| Dedup | None | SHA-256 (Redis L1 + Postgres authoritative) | Prevents duplicate photos in same event |
| Queue | None | BullMQ on Redis (2 queues: compress db:0, index db:1) | Crash-safe AOF-persisted job queues |
| Load balancer | Not present | Nginx (Unraid bare metal) | Least-conn routing to 2 VMs, WebSocket upgrade, rate limiting |
| Postgres | Single instance | Primary (VM-1) + Streaming replica (VM-2) + PgBouncer on each | HA, read-replica for searches, connection pooling |

---

## 3. Hardware Inventory

```
UNRAID BARE METAL
  CPU:     AMD Ryzen 5 5600G @ 3.9 GHz (6 cores / 12 threads)
  RAM:     64 GB
  GPU:     None
  OS:      Unraid 6.x
  LAN IP:  192.168.1.10
  Role:    Nginx LB, Redis, SeaweedFS, Prometheus, Grafana, monitoring exporters

UBUNTU VM-1 (UbuntuServer) — hosted on Unraid
  vCPUs:   4
  RAM:     8 GB (→ 30 GB when RTX 3060 arrives and GPU is passed through)
  Disk:    200 GB vDisk
  LAN IP:  192.168.1.147
  User:    pshivam
  Role:    Node.js app, compression worker, indexing worker,
           InsightFace sidecar (CPU), Postgres PRIMARY, PgBouncer RW

UBUNTU VM-2 (Ubuntu production) — hosted on Unraid (sandbox)
  vCPUs:   4
  RAM:     8 GB (→ 30 GB on Proxmox migration)
  GPU:     Not  yet (RTX 3060 12GB ordered - will be added when moved to proxmox prod env — see production upgrade section)
  Disk:    500 GB vDisk
  LAN IP:  192.168.1.87
  User:    rcloud
  Role:    Node.js app, compression worker, indexing worker,
           InsightFace sidecar (CPU), Postgres STANDBY, PgBouncer RO

  Migration plan: VM-2 moves to Proxmox server (128 GB RAM, separate box)
  when going to production. rsync /opt/eventsnapai/, re-run pg_basebackup,
  update Nginx upstream and Prometheus scrape targets. Zero downtime.

PROXMOX SERVER (future)
  RAM:     128 GB
  Role:    VM-2 host in production
  GPU:     RTX 3060 may go here (not finalised — see decisions log)
```

---

## 4. Network Map — All IPs and Ports

### 4.1 Unraid bare metal — Docker networks

```
Network:  eventsnapai-backend   172.20.0.0/16  bridge  (app traffic)
Network:  eventsnapai-monitoring 172.21.0.0/16  bridge  (metrics traffic)
```

Both networks use Unraid's Docker bridge. Ubuntu VMs reach Unraid services via the Unraid LAN IP `192.168.1.10`, not via the 172.20.x.x internal IPs (those are only reachable container-to-container on Unraid).

### 4.2 Ubuntu VM Docker networks

```
VM-1:  eventsnapai-vm   10.10.1.0/24  bridge  (internal container communication)
VM-2:  eventsnapai-vm   10.10.2.0/24  bridge  (internal container communication)
```

Both VMs use `172.17.0.0/16` as Docker's default bridge — no collision with Unraid's 172.20/21 networks.

### 4.3 Complete port map

```
HOST             PORT    SERVICE                           STATUS
────────────────────────────────────────────────────────────────────
UNRAID (192.168.1.10)
                 6379    Redis                             ✅ deployed
                 8333    SeaweedFS S3 API                  ✅ deployed
                 8081    cAdvisor                          ✅ deployed
                 8880    Nginx HTTP (app entry)            ✅ deployed
                 8843    Nginx HTTPS (SSL, Cloudflare)     ✅ deployed
                 8888    SeaweedFS filer HTTP              ✅ deployed
                 8090    SeaweedFS volume (host-mapped)    ✅ deployed
                 9113    Nginx Prometheus exporter         ✅ deployed
                 9121    Redis Prometheus exporter         ✅ deployed
                 9324    SeaweedFS master metrics          ✅ deployed
                 9325    SeaweedFS volume metrics          ✅ deployed
                 9326    SeaweedFS filer metrics           ✅ deployed
                 9333    SeaweedFS master HTTP + UI        ✅ deployed
                 9100    node_exporter (pre-existing)      ✅ running on host
                 19333   SeaweedFS master gRPC             ✅ deployed
                 18080   SeaweedFS volume gRPC             ✅ deployed
                 18888   SeaweedFS filer gRPC              ✅ deployed
                 3000    Grafana (shared w/ Immich)        ✅ pre-existing
                 9091    Prometheus (prometheus-cmrcl)     ✅ pre-existing
                 8000    Portainer CE                      pre-existing
                 9000    Portainer CE                      pre-existing

VM-1 (192.168.1.147)
                 3002    Node.js app (HTTP + WebSocket)    ⏳ pending
                 5432    Postgres PRIMARY                  ✅ deployed
                 5433    PgBouncer RW                      ✅ deployed
                 8001    InsightFace sidecar               ⏳ pending
                 8080    cAdvisor                          ✅ deployed
                 9091    Node app Prometheus metrics       ⏳ pending
                 9092    Compression worker metrics        ⏳ pending
                 9093    Indexing worker metrics           ⏳ pending
                 9100    node_exporter                     ✅ deployed
                 9187    postgres_exporter                 ✅ deployed

VM-2 (192.168.1.87)
                 3002    Node.js app (HTTP + WebSocket)    ⏳ pending
                 5432    Postgres STANDBY                  ✅ deployed
                 5433    PgBouncer RO                      ✅ deployed
                 8001    InsightFace sidecar               ⏳ pending
                 8080    cAdvisor                          ✅ deployed
                 9091    Node app Prometheus metrics       ⏳ pending
                 9092    Compression worker metrics        ⏳ pending
                 9093    Indexing worker metrics           ⏳ pending
                 9100    node_exporter                     ✅ deployed
                 9187    postgres_exporter                 ✅ deployed
```

### 4.4 Communication matrix

```
FROM                      TO                         VIA                  PORT
─────────────────────────────────────────────────────────────────────────────
Browser / Mobile          Nginx (Unraid)             LAN / Internet        8880
Nginx                     VM-1 Node.js               192.168.1.147         3002
Nginx                     VM-2 Node.js               192.168.1.87          3002
VM-1 Node.js              Redis                      192.168.1.10          6379
VM-2 Node.js              Redis                      192.168.1.10          6379
VM-1 Worker               Redis                      192.168.1.10          6379
VM-2 Worker               Redis                      192.168.1.10          6379
VM-1 Node.js              Postgres PRIMARY (PgB)     localhost PgBouncer   5433
VM-2 Node.js              Postgres PRIMARY (PgB)     192.168.1.147         5433 (writes)
VM-2 Node.js              Postgres STANDBY (PgB)     localhost PgBouncer   5433 (reads)
VM-1 Node.js (search)     Postgres STANDBY (PgB)     192.168.1.87          5433 (reads, fallback)
VM-1 Worker               InsightFace sidecar        localhost             8001
VM-2 Worker               InsightFace sidecar        localhost             8001
VM-1/2 Node.js            SeaweedFS S3 API            192.168.1.10          8333
VM-1/2 Worker             SeaweedFS S3 API            192.168.1.10          8333
SeaweedFS filer           Postgres PRIMARY           192.168.1.147          5432 (filer metadata)
Socket.io (VM-1)          Redis pub/sub db:3          192.168.1.10          6379
Socket.io (VM-2)          Redis pub/sub db:3          192.168.1.10          6379
Prometheus                All exporters              respective IPs         various
```

---

## 5. Infrastructure: Unraid Bare Metal

### 5.1 Docker networks (created, confirmed)

```bash
docker network create --driver bridge --subnet=172.20.0.0/16 --gateway=172.20.0.1 eventsnapai-backend
docker network create --driver bridge --subnet=172.21.0.0/16 --gateway=172.21.0.1 eventsnapai-monitoring
```

### 5.2 Mount point directories (created, confirmed)

```
/mnt/user/appdata/eventsnapai/redis/data          Redis AOF + RDB persistence
/mnt/user/appdata/eventsnapai/seaweedfs/master     SeaweedFS master metadata
/mnt/user/appdata/eventsnapai/seaweedfs/volume1    SeaweedFS volume data (hot tier)
/mnt/user/appdata/eventsnapai/seaweedfs/filer      SeaweedFS filer config (filer.toml, s3.json)
/mnt/user/appdata/eventsnapai/prometheus/data      Prometheus TSDB (shared with Immich)
/mnt/user/appdata/eventsnapai/grafana/data         Grafana dashboards (shared with Immich)
/mnt/user/appdata/eventsnapai/nginx/conf           nginx.conf and default.conf
/mnt/user/appdata/eventsnapai/insightface/models   buffalo_l models (500 MB)
/mnt/user/appdata/eventsnapai/compose              docker-compose-unraid.yml
```

### 5.3 Deployed containers (all running, confirmed)

**Portainer stack name:** `eventsnapai-unraid`

| Container | Image | Status | Notes |
|-----------|-------|--------|-------|
| eventsnapai-redis | redis:7.2-alpine | ✅ running | AOF on, 5 DBs, 4GB maxmemory |
| eventsnapai-seaweedfs-master | chrislusf/seaweedfs:latest | ✅ running | Leader elected |
| eventsnapai-seaweedfs-volume | chrislusf/seaweedfs:latest | ✅ running | 50 volumes, dc1/rack1 |
| eventsnapai-seaweedfs-filer | chrislusf/seaweedfs:latest | ✅ running | S3 API live, s3.json configured |
| eventsnapai-redis-exporter | oliver006/redis_exporter:v1.62.0 | ✅ running | Scrapes Redis |
| eventsnapai-cadvisor | gcr.io/cadvisor/cadvisor:v0.49.1 | ✅ running | Container metrics |
| eventsnapai-nginx | nginx:1.25-alpine | ✅ running | 502 expected until Node app deployed |
| eventsnapai-nginx-exporter | nginx/nginx-prometheus-exporter:1.1.0 | ✅ running | Scrapes stub_status |

### 5.4 Redis database assignments

```
db:0  Compression queue    (BullMQ, AOF persisted)
db:1  Face indexing queue  (BullMQ, AOF persisted)
db:2  Dedup hash cache     (SHA-256 keys, 72h TTL, volatile but AOF catches it)
db:3  Socket.io pub/sub    (cross-VM WebSocket routing, volatile)
db:4  Replica lag cache    (10s TTL entries, volatile)
```

### 5.5 SeaweedFS configuration

**s3.json** (at `/mnt/user/appdata/eventsnapai/seaweedfs/filer/s3.json`):
```json
{
  "identities": [{
    "name": "eventsnapai",
    "credentials": [{
      "accessKey": "eventsnapai_access_key",
      "secretKey": "eventsnapai_secret_key_change_in_prod"
    }],
    "actions": ["Read","Write","List","Tagging","Admin"]
  }]
}
```
⚠️ **CHANGE_IN_PROD**: Replace accessKey and secretKey with strong random values.

**filer.toml** — TODO: must be created before SeaweedFS filer can store metadata in Postgres.
Path: `/mnt/user/appdata/eventsnapai/seaweedfs/filer/filer.toml`
Points at: VM-1 Postgres `192.168.1.147:5432`, database `seaweedfs_filer`, user `seaweedfs_filer`

**Cold tier** — TODO post-launch: configure `weed shell` to move volumes older than 15 days to cold storage path.(need to discuss on no of days)

### 5.6 Nginx configuration

**File:** `/mnt/user/appdata/eventsnapai/nginx/conf/default.conf`

Key settings:
- `upstream eventsnapai_http` — least_conn to VM-1 `:3002` and VM-2 `:3002`
- `proxy_request_buffering off` — upload streams pass directly to Node, not buffered by Nginx
- `client_max_body_size 2000m` — allows large batch uploads
- Rate limit zones: upload (30r/m), search (10r/m), general (120r/m)
- WebSocket upgrade at `/socket.io/`
- `stub_status` at `/stub_status` (allow 192.168.1.0/24 only)

### 5.7 Monitoring — existing setup reused

Prometheus and Grafana already run on Unraid for the Immich deployment. EventSnapAI scrape jobs will be **added to the existing prometheus.yml** rather than running a new Prometheus instance. EventSnapAI dashboards will be added to existing Grafana as a new folder.

---

## 6. Infrastructure: Ubuntu VM-1 (Primary)

**LAN IP:** `192.168.1.147`
**Hostname:** vserver
**User:** pshivam
**Docker network:** `eventsnapai-vm` (10.10.1.0/24)
**Compose file location:** `/opt/eventsnapai/compose/docker-compose-vm1.yml`

### 6.1 Mount point directories (created, confirmed)

```
/opt/eventsnapai/postgres/data    Postgres data directory (owned by pshivam)
/opt/eventsnapai/pgbouncer/       pgbouncer.ini + userlist.txt (chmod 777)
/opt/eventsnapai/tmp/             Upload temp files, BullMQ job temp storage
/opt/eventsnapai/models/          InsightFace buffalo_l models (500 MB)
/opt/eventsnapai/compose/         docker-compose-vm1.yml + .env
```

### 6.2 Deployed containers (running, confirmed)

| Container | Image | Port | Status | Notes |
|-----------|-------|------|--------|-------|
| eventsnapai-postgres | ankane/pgvector:latest | 5432 | ✅ running | PostgreSQL 15.4, pgvector 0.5.1 installed |
| eventsnapai-pgbouncer | edoburu/pgbouncer:latest | 5433 | ✅ running | scram-sha-256, transaction pooling, pool=20 |
| eventsnapai-postgres-exporter | prometheuscommunity/postgres-exporter:v0.15.0 | 9187 | ✅ running | |
| eventsnapai-node-exporter | prom/node-exporter:v1.8.0 | 9100 | ✅ running | host network mode |
| eventsnapai-cadvisor | gcr.io/cadvisor/cadvisor:v0.49.1 | 8080 | ✅ running | |

**Pending containers (built from custom images — not yet deployed):**

| Container | Image | Port | Status |
|-----------|-------|------|--------|
| eventsnapai-app | eventsnapai-app:latest | 3002, 9091 | ⏳ pending |
| eventsnapai-worker-compress | eventsnapai-worker:latest | 9092 | ⏳ pending |
| eventsnapai-worker-index | eventsnapai-worker:latest | 9093 | ⏳ pending |
| insightface-sidecar | eventsnapai-insightface:latest | 8001 | ⏳ pending |

### 6.3 Postgres configuration (applied, confirmed)

```
postgresql.conf additions:
  wal_level        = replica
  max_wal_senders  = 5
  wal_keep_size    = 256MB
  listen_addresses = '*'
  shared_buffers   = 2GB        (→ 8GB when RAM upgraded to 30GB)
  work_mem         = 64MB
  max_connections  = 100

pg_hba.conf additions:
  host  all          all         192.168.1.0/24       scram-sha-256
  host  all          all         10.10.1.0/24         scram-sha-256
  host  all          all         10.10.2.0/24         scram-sha-256
  host  replication  replicator  192.168.1.87/32      scram-sha-256
```

### 6.4 Postgres databases and users (created, confirmed)

```
Databases:
  eventsnapai          Application database (all 14 tables + pgvector)
  seaweedfs_filer      SeaweedFS filer metadata storage

Users:
  eventsnapai          Application user (password: eventsnapai_db_pass_change_in_prod)
  seaweedfs_filer      SeaweedFS filer user
  replicator           Streaming replication (used by VM-2 pg_basebackup)
  grafana_readonly     Read-only Grafana dashboards user

PgBouncer:
  pgbouncer.ini        Points at postgres:5432, auth_type=scram-sha-256
  userlist.txt         Contains SCRAM-SHA-256 hash of eventsnapai user password
```

### 6.5 Database schema (applied, confirmed)

All 14 application tables created. pgvector extension installed. v2 migration applied.

```
Tables deployed:
  users                 Manager/admin accounts
  past_customers        Deleted user audit log
  contact_requests      Landing page contact form submissions
  events                Event records (bucket_name, payment config)
  indexed_photos        Photos with v2 columns (index_status, object_key, sha256_hash, etc.)
  event_access          Manager ↔ event many-to-many with permissions
  photo_favorites       Per-user per-event photo favorites
  group_favorites       Manager-curated collaborative event favorites
  feedback              Floating widget feedback from all portals
  notifications         Admin → manager push notifications
  photo_album           Premium print album curation
  global_settings       Maintenance mode, system config
  face_embeddings       pgvector 512-d ArcFace embeddings (HNSW index)
  job_tracking          Per-file pipeline progress (ingestion/compression/indexing)

Indexes:
  idx_face_embeddings_hnsw    HNSW cosine ANN (m=16, ef_construction=64)
  idx_face_embeddings_event   B-tree on event_id (pre-filters before HNSW)
  idx_job_tracking_*          session, event, status, manager indexes
  + all original indexes from schema.sql
```

### 6.6 Port conflicts on VM-1 (resolved)

VM-1 hosts several other projects. These ports are already in use and must not be reused:

```
TAKEN: 80,81,443 (nginx-proxy-manager), 2283 (immich), 3001 (chromium),
       3010 (edupay-frontend), 3011 (edupay-studio), 5432 (eventsnapai-postgres),
       5433 (eventsnapai-pgbouncer), 5435 (edupay-db), 5557 (airflow-flower),
       8080 (eventsnapai-cadvisor), 8081 (file-browser), 8085 (airflow-webserver),
       8100 (edupay-kong), 8443 (code-server), 8543 (edupay-kong), 9001 (portainer-agent)

FREE FOR EVENTSNAPAI: 3002, 8001, 9091, 9092, 9093
```

---

## 7. Infrastructure: Ubuntu VM-2 (Standby)

**LAN IP:** `192.168.1.87`
**Hostname:** rcloud
**User:** rcloud
**Docker network:** `eventsnapai-vm` (10.10.2.0/24)
**Compose file location:** `/opt/eventsnapai/compose/docker-compose-vm2.yml`

### 7.1 Deployed containers (running, confirmed)

| Container | Image | Port | Status | Notes |
|-----------|-------|------|--------|-------|
| eventsnapai-postgres-standby | ankane/pgvector:latest | 5432 | ✅ running | Streaming replica of VM-1, pg_is_in_recovery()=true |
| eventsnapai-pgbouncer-ro | edoburu/pgbouncer:latest | 5433 | ✅ running | Read-only pool pointing at standby |
| eventsnapai-postgres-exporter | prometheuscommunity/postgres-exporter:v0.15.0 | 9187 | ✅ running | |
| eventsnapai-node-exporter | prom/node-exporter:v1.8.0 | 9100 | ✅ running | host network mode |
| eventsnapai-cadvisor | gcr.io/cadvisor/cadvisor:v0.49.1 | 8080 | ✅ running | |

**Pending (same as VM-1):**

| Container | Image | Port | Status |
|-----------|-------|------|--------|
| eventsnapai-app | eventsnapai-app:latest | 3002, 9091 | ⏳ pending |
| eventsnapai-worker-compress | eventsnapai-worker:latest | 9092 | ⏳ pending |
| eventsnapai-worker-index | eventsnapai-worker:latest | 9093 | ⏳ pending |
| insightface-sidecar | eventsnapai-insightface:latest | 8001 | ⏳ pending |

### 7.2 Replication status (confirmed)

```
VM-1 PRIMARY:    pg_stat_replication shows client_addr=192.168.1.87, state=streaming
VM-2 STANDBY:    pg_is_in_recovery() = t, sent_lsn = replay_lsn (zero lag)
Connection:      primary_conninfo in postgresql.auto.conf → 192.168.1.147:5432
pg_basebackup:   run once from VM-2 using replicator user
standby.signal:  present at /opt/eventsnapai/postgres/data/standby.signal
```

### 7.3 Replica-aware search routing

The Node.js app on both VMs runs a background interval every 10 seconds that queries:
```sql
SELECT EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) * 1000 AS lag_ms
```
against the standby via VM-2 PgBouncer. Result is cached in Redis db:4 as `replica_lag:vm1` or `replica_lag:vm2` with 15s TTL.

When a visitor search arrives on any VM:
- If `replica_lag < POSTGRES_REPLICA_LAG_THRESHOLD_MS (2000ms)` → use standby pool (fast reads)
- If lag exceeds threshold or Redis key missing → fall back to primary (safe)

This means VM-1 handles searches when idle — load is not hard-wired to VM-2.

---

## 8. Application Architecture — Four Pipelines

### Pipeline 1 — Ingestion

```
Manager browser
  → POST /upload/:eventId (multipart, up to 50 files, quality_preset)
  → Nginx (proxy_request_buffering off — stream passes through)
  → Node.js upload route
      → multer diskStorage → /tmp/evsnap/{sessionId}/ (stream to disk)
      → SHA-256 hash computed during stream (no second file read)
      → Redis db:2 SETNX d:{eventId}:{sha256} TTL=259200 (72h)
          HIT  → delete temp file, emit upload:duplicate via Socket.io, skip
          MISS → continue
      → Postgres INSERT INTO indexed_photos ON CONFLICT DO NOTHING
          CONFLICT → Redis race condition caught, treat as duplicate
          INSERT OK → photoId assigned
      → job_tracking INSERT (step=INGESTED, status=done)
      → BullMQ enqueue to Redis db:0 (compress queue)
      → emit upload:accepted via Socket.io
  → HTTP 202 response immediately (never blocks on compression or indexing)
```

### Pipeline 2 — Compression

```
BullMQ compression worker (Redis db:0, concurrency=3 CPU / 6 GPU)
  → picks job: {eventId, photoId, tempPath, qualityPreset, bucket, sessionId}
  → emit compress:start via Socket.io

  STANDARD/HIGH: fs.createReadStream → sharp().resize().jpeg() → SeaweedFS multipart upload
  PREMIUM:       fs.createReadStream → SeaweedFS multipart upload (no sharp — pure I/O)

  → thumbnail: sharp(tempPath).resize(400).jpeg(85) → SeaweedFS
  → SeaweedFS ETag dedup check (Redis db:2 etag:{eventId}:{etag}, TTL=7d)
      HIT  → delete just-uploaded object, point at existing, emit compress:duplicate
      MISS → continue
  → UPDATE indexed_photos (compressed_url, thumbnail_url, compression_status='done')
  → DELETE temp file
  → BullMQ enqueue to Redis db:1 (index queue)
  → emit compress:done via Socket.io

  ON 3 FAILURES:
  → move temp to /tmp/evsnap/failed/
  → UPDATE indexed_photos compression_status='upload_failed'
  → email alert to info@raidcloud.in via Gmail SMTP
  → emit compress:failed via Socket.io
```

### Pipeline 3 — Face Indexing

```
BullMQ indexing worker (Redis db:1, concurrency=2 CPU / 8 GPU)
  → picks job: {eventId, photoId, bucket, objectKey, sessionId}
  → emit index:start via Socket.io
  → fetch compressed image from SeaweedFS as Buffer (getObjectBuffer)
  → POST /detect to InsightFace sidecar (buffalo_l)
      → det_10g.onnx detects faces (SCRFD)
      → w600k_r50.onnx generates 512-d ArcFace embedding per face
  → IF no faces:
      UPDATE indexed_photos index_status='no_faces', face_count=0
      emit index:no_faces (photo stored, visible in generalPhotos)
  → FOR each face:
      INSERT face_embeddings (event_id, photo_id, face_index, embedding::vector)
      ON CONFLICT UPDATE embedding (idempotent re-index)
  → UPDATE indexed_photos index_status='indexed', face_count=N
  → emit index:done {faceCount} via Socket.io → manager sees all 3 dots green

  ON 3 FAILURES:
  → UPDATE indexed_photos index_status='index_failed'
  → email alert to info@raidcloud.in
  → emit index:failed via Socket.io
```

### Pipeline 4 — Delivery (Visitor Search)

```
Visitor scans QR → GET /events/:eventId/token → visitor JWT {eventId, role:'visitor', exp:6h}
  → stored in sessionStorage (clears on page close/refresh → back to scan screen)

Visitor selfie search:
  POST /search
  Authorization: Bearer <visitor_jwt>
  selfie: <image file>
  → JWT verify (stateless — same JWT_SECRET on both VMs, no DB lookup)
  → multer memoryStorage (selfie ~2-5 MB, held in RAM, discarded after response)
  → POST InsightFace sidecar /embed → embedding[512] + det_score
      FAIL (422) → "No face detected" user-friendly error
  → replica lag check (Redis db:4)
  → pgvector ANN search:
      SELECT photo_id, (embedding <=> $2::vector) AS distance
      FROM face_embeddings WHERE event_id=$1
        AND (embedding <=> $2::vector) <= 0.40
      ORDER BY embedding <=> $2::vector LIMIT 100
  → deduplicate photo_ids
  → fetch indexed_photos metadata
  → generate SeaweedFS presigned URLs (6h expiry)
  → return {myPhotos, generalPhotos, favoritePhotos}

Frontend (visitor portal):
  → shows scan animation overlay (CSS keyframes, no JS library) during fetch
  → results rendered in-place on fetch resolve (no page reload)
  → page refresh clears sessionStorage → back to selfie capture screen
```

### WebSocket cross-VM routing

```
Manager browser → Socket.io connect → VM-1 or VM-2 (whichever Nginx routes to)
  → auth middleware validates JWT
  → socket joins room session:{sessionId}

Worker on VM-2 finishes a job:
  → io.to('session:{sessionId}').emit('compress:done', {...})
  → @socket.io/redis-adapter broadcasts via Redis pub/sub db:3
  → VM-1 Node process receives pub/sub, finds socket in session room, emits to browser
  → manager sees progress update regardless of which VM holds their socket
```

---

## 9. Database Schema

### Schema version: 8.0 (original) + v2 migration

**v2 columns added to indexed_photos:**
```
index_status         TEXT    pending|processing|indexed|no_faces|index_failed
quality_preset       TEXT    STANDARD|HIGH|PREMIUM
compression_status   TEXT    pending|processing|done|upload_failed
compressed_url       TEXT    SeaweedFS object key for compressed photo
thumbnail_url        TEXT    SeaweedFS object key for thumbnail
bucket_name          TEXT    SeaweedFS bucket name
object_key           TEXT    SeaweedFS primary object key
sha256_hash          TEXT    SHA-256 of original file (dedup)
UNIQUE (event_id, sha256_hash)  event-scoped dedup constraint
```

**v2 new tables:**
```
face_embeddings     pgvector 512-d embeddings, HNSW cosine index
job_tracking        per-file pipeline progress per upload session
```

**Payment-related tables (from original schema):**
```
photo_purchases     Razorpay per-photo purchases (event_id, client_id, photo_id, status)
payment_orders      Razorpay order records
```

**All tables:**
```
users, past_customers, contact_requests, events, indexed_photos,
event_access, photo_favorites, group_favorites, feedback, notifications,
photo_album, global_settings, face_embeddings, job_tracking
```

---

## 10. Codebase Structure — What Has Been Written

### Repository: github.com/unitinguncle/eventsnapai (main branch)

```
REPO ROOT
├── package.json              v2  All new dependencies (bullmq, socket.io, redis, etc.)
├── .env.example              v2  Full environment variable template
├── Dockerfile.app            v2  Node.js app image (node:20-alpine)
├── Dockerfile.worker         v2  Worker image (same base, different CMD)
│
├── face-sidecar/
│   ├── Dockerfile            v2  python:3.11-slim, buffalo_l pre-downloaded
│   ├── main.py               v2  FastAPI /detect /embed /health /metrics
│   └── requirements.txt      v2  insightface, onnxruntime (CPU), prometheus-client
│
└── src/
    ├── app.js                v2  All routes wired, Morgan logging, maintenance mode,
    │                              CORS (mobile-friendly), rate limits, app links
    ├── server.js             v2  HTTP server, Socket.io init, replica lag monitor,
    │                              Prometheus metrics server on :9091
    ├── state.js              orig Maintenance mode flag (pass-through from original)
    │
    ├── db/
    │   ├── client.js         v2  pg Pool (primary + replica), getReadPool(),
    │   │                          startReplicaLagMonitor(), hnsw.ef_search on connect
    │   ├── redisClient.js    v2  Redis client factory per DB index, getBullMQConnection()
    │   ├── schema.sql   #     orig v8.0 with v2 migration applied
    │   └── seed.js     #      orig Admin user seeding
    │
    ├── middleware/
    │   ├── auth.js           v2  requireAdmin, requireManager, requireUser,
    │   │                          requireVisitor (req.user + req.visitor), requireMember,
    │   │                          issueVisitorToken, extractJwt
    │   └── validateUuid.js   v2  UUID v4 param validator
    │
    ├── routes/
    │   ├── upload.js         v2  Disk storage, SHA-256, dedup, BullMQ enqueue, 202
    │   ├── search.js         v2  InsightFace embed, pgvector ANN, replica-aware
    │   ├── diagnostics.js    v2  InsightFace + SeaweedFS + Redis + Postgres health
    │   ├── photos.js  #       v2  SeaweedFS URLs, deleteFacesByPhoto, object_key
    │   ├── collab.js         v2  SeaweedFS URLs (all other logic unchanged)
    │   ├── album.js          v2  SeaweedFS URLs (all other logic unchanged)
    │   ├── auth.js           orig Unchanged
    │   ├── events.js         orig Unchanged
    │   ├── favorites.js      orig Unchanged
    │   ├── contact.js        orig Unchanged
    │   ├── feedback.js       orig Unchanged
    │   ├── notifications.js  orig Unchanged
    │   └── payments.js       orig Razorpay integration (pass-through, unchanged)
    │
    ├── services/
    │   ├── seaweedfs.js      v2  S3 client for SeaweedFS (replaces rustfs.js)
    │   │                          uploadStream, uploadBuffer, getPresignedUrl,
    │   │                          deleteObject, getObjectBuffer, key builders
    │   ├── insightface.js    v2  Sidecar HTTP client (replaces compreface.js)
    │   │                          detectFaces, embedSelfie, indexFace,
    │   │                          searchByEmbedding, deleteFacesByPhoto/Event
    │   ├── websocket.js      v2  Socket.io server + Redis pub/sub adapter
    │   │                          initWebSocket, emitToSession
    │   ├── mailer.js         v2  sendMail, sendPaymentNotificationEmail
    │   │                          (Gmail SMTP, preserved original exports)
    │   └── imageUtils.js     orig Unchanged (if present)
    │
    └── workers/
        ├── main.js           v2  WORKER_TYPE env var router, Prometheus metrics server
        ├── compressionWorker.js v2  BullMQ consumer, sharp pipeline, quality presets,
        │                            premium bypass, ETag dedup, email on failure
        └── indexingWorker.js v2  BullMQ consumer, InsightFace detect, pgvector INSERT,
                                   email on failure, Socket.io events

FILES TO DELETE FROM REPO:
  src/services/compreface.js  (replaced by insightface.js)
  src/services/rustfs.js      (replaced by seaweedfs.js)
```

### InsightFace sidecar — buffalo_l model pack

```
Model:        buffalo_l (InsightFace)
Size:         ~500 MB
ONNX files used:
  det_10g.onnx      SCRFD face detector — runs first, gates all downstream processing
  w600k_r50.onnx    ArcFace ResNet-50 — 600K identity training, outputs 512-d embedding

Unused (disabled via allowed_modules=['detection','recognition']):
  1k3d68.onnx       3D landmarks (68-point)
  2d106det.onnx     2D landmarks (106-point)
  genderage.onnx    Gender/age classification

Inference:
  CPU mode (CTX_ID=-1):  ~150-400ms per photo (3-5 faces)
  GPU mode (CTX_ID=0):   ~30-80ms per photo (when RTX 3060 installed)
```

---

## 11. Environment Variables Reference

All variables marked `CHANGE_IN_PROD` must be updated before production launch.
Set in `/opt/eventsnapai/compose/.env` on each VM. Not committed to Git.

```
# Server
NODE_ENV=sandbox                             CHANGE_IN_PROD: production
PORT=3002
PROMETHEUS_METRICS_PORT=9091
ALLOWED_ORIGINS=http://192.168.1.10:8880    CHANGE_IN_PROD: https://yourdomain.com

# Auth
ADMIN_API_KEY=<32+ char random>             CHANGE_IN_PROD
DELETE_API_KEY=<32+ char random>            CHANGE_IN_PROD
JWT_SECRET=<64+ char random>               CHANGE_IN_PROD
JWT_EXPIRES_IN=6h
VISITOR_JWT_EXPIRES_IN=6h

# Postgres
POSTGRES_PRIMARY_URL=postgresql://eventsnapai:eventsnapai_db_pass_change_in_prod@192.168.1.147:5433/eventsnapai
POSTGRES_REPLICA_URL=postgresql://eventsnapai:eventsnapai_db_pass_change_in_prod@192.168.1.87:5433/eventsnapai
POSTGRES_REPLICA_LAG_THRESHOLD_MS=2000     CHANGE_IN_PROD: 500
REPLICA_LAG_CACHE_TTL_S=10
HNSW_EF_SEARCH=64
VM_ID=vm1                                  Set vm2 on VM-2 containers

# Redis
REDIS_HOST=192.168.1.10
REDIS_PORT=6379
REDIS_PASSWORD=                            CHANGE_IN_PROD: strong password
REDIS_DB_COMPRESS=0
REDIS_DB_INDEX=1
REDIS_DB_DEDUP=2
REDIS_DB_SOCKETIO=3
REDIS_DB_LAG=4
DEDUP_TTL_SECONDS=259200                   72 hours

# SeaweedFS
SEAWEEDFS_MASTER=192.168.1.10:9333
SEAWEEDFS_FILER=192.168.1.10:8888
SEAWEEDFS_S3_ENDPOINT=http://192.168.1.10:8333
SEAWEEDFS_ACCESS_KEY=eventsnapai_access_key        CHANGE_IN_PROD
SEAWEEDFS_SECRET_KEY=eventsnapai_secret_key_change_in_prod  CHANGE_IN_PROD
SEAWEEDFS_REGION=us-east-1
SEAWEEDFS_DEFAULT_BUCKET=eventsnapai
PRESIGNED_URL_EXPIRY=21600                 6 hours (matches visitor JWT)

# InsightFace
INSIGHTFACE_URL=http://insightface-sidecar:8001
FACE_DISTANCE_THRESHOLD=0.40              CHANGE_IN_PROD: tune after real-event testing
CTX_ID=-1                                 CHANGE_IN_PROD (GPU): 0
UVICORN_WORKERS=2                         CHANGE_IN_PROD (GPU): 4
DET_THRESHOLD=0.5
DET_SIZE=640

# Workers (set per-container in compose)
WORKER_TYPE=compression                   or: indexing
WORKER_METRICS_PORT=9092                  compression=9092, indexing=9093
COMPRESSION_CONCURRENCY=3                CHANGE_IN_PROD (GPU): 6
INDEXING_CONCURRENCY=2                   CHANGE_IN_PROD (GPU): 8
WORKER_TEMP_DIR=/tmp/evsnap
WORKER_TEMP_MAX_AGE_HOURS=2

# Quality presets
QUALITY_STANDARD_WIDTH=1920
QUALITY_STANDARD_JPEG=82
QUALITY_HIGH_WIDTH=2800
QUALITY_HIGH_JPEG=92
QUALITY_PREMIUM_JPEG=100
QUALITY_PREMIUM_THUMB_JPEG=85

# Upload limits
UPLOAD_MAX_FILES_PER_BATCH=50
UPLOAD_MAX_FILE_SIZE_MB=40
UPLOAD_MAX_QUEUE_DEPTH=500               CHANGE_IN_PROD: 2000

# SMTP
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your_gmail@gmail.com           CHANGE_IN_PROD
SMTP_PASS=your_gmail_app_password        CHANGE_IN_PROD
ALERT_EMAIL_TO=info@raidcloud.in
ALERT_EMAIL_COMPRESS_FAILURE=true        CHANGE_IN_PROD: false at high volume
ALERT_EMAIL_INDEX_FAILURE=true           CHANGE_IN_PROD: false at high volume

# Razorpay (original app)
RAZORPAY_KEY_ID=<from razorpay dashboard>
RAZORPAY_KEY_SECRET=<from razorpay dashboard>

# Expo push notifications (original app)
EXPO_ACCESS_TOKEN=<from expo dashboard>

# Bull Board
BULL_BOARD_USERNAME=admin
BULL_BOARD_PASSWORD=<set strong>

# Mobile app links
ANDROID_CERT_FINGERPRINT=               Set when mobile app is published
APPLE_TEAM_ID=                           Set when mobile app is published
```

---

## 12. What Is Deployed vs What Is Pending

### ✅ Deployed and confirmed working

```
UNRAID:
  ✅ Docker networks (eventsnapai-backend, eventsnapai-monitoring)
  ✅ Redis (AOF on, 5 DBs)
  ✅ SeaweedFS master + volume + filer (S3 API returning AccessDenied = correct)
  ✅ Nginx (502 expected — no upstream Node app yet)
  ✅ Redis exporter, cAdvisor, Nginx exporter
  ✅ nginx.conf updated with 192.168.1.x IPs

VM-1:
  ✅ Postgres PRIMARY (pgvector, WAL replication, all users, all DBs)
  ✅ PgBouncer RW (scram-sha-256, proxying confirmed)
  ✅ Postgres exporter, node_exporter, cAdvisor
  ✅ All 14 tables created + v2 migration
  ✅ pg_hba.conf (updated to 192.168.1.x subnet)

VM-2:
  ✅ Postgres STANDBY (streaming from VM-1, lag=0, pg_is_in_recovery=t)
  ✅ PgBouncer RO (proxying confirmed)
  ✅ Postgres exporter, node_exporter, cAdvisor
```

### ⏳ Pending — code complete, not yet deployed

```
REPO:
  ⏳ Push all v2 files to GitHub main branch
     (developer has files locally, not yet pushed)

VM-1 and VM-2:
  ⏳ Clone repo, build three Docker images:
       eventsnapai-app
       eventsnapai-worker
       eventsnapai-insightface
  ⏳ Create /opt/eventsnapai/compose/.env from .env.example
  ⏳ Update docker-compose-vm1.yml with Razorpay + Expo env vars
  ⏳ Deploy vm1/vm2 compose stacks (Node app + workers + InsightFace)
  ⏳ Verify Nginx routes to Node app (502 should resolve)

UNRAID:
  ⏳ Create filer.toml (connect SeaweedFS filer to VM-1 Postgres)
  ⏳ Add EventSnapAI scrape jobs to existing Prometheus config
  ⏳ Add EventSnapAI datasources + dashboards to existing Grafana
  ⏳ SeaweedFS cold tier (post-launch: weed shell volume move for >15 days)

FRONTEND (minor additions):
  ⏳ Manager portal: upload progress section with 3-dot status per file
  ⏳ Manager portal: Socket.io client (replace polling with WS events)
  ⏳ Visitor portal: scan animation overlay (CSS keyframes during search)
  ⏳ Visitor portal: in-place result rendering (no page reload)
  ⏳ Admin portal: Failed uploads section with Retry button

MONITORING:
  ⏳ Prometheus scrape_configs for all EventSnapAI targets
  ⏳ Grafana dashboard JSON (10 rows as defined in implementation plan)
  ⏳ Alerting rules (replication lag, queue failures, disk usage)
  ⏳ Bull Board at /admin/queues (protected route, already in app.js)
```

---

## 13. Remaining Deployment Steps — Exact Sequence

Follow these steps in order. Do not skip ahead.

### Step 1 — Push code to GitHub

On developer's Mac: merge all v2 files into the repo, push to main branch.

Files to merge: see section 10 for complete list.
Files to delete: `src/services/compreface.js`, `src/services/rustfs.js`

### Step 2 — Create .env on VM-1

```bash
cp /opt/eventsnapai/compose/docker-compose-vm1.yml /opt/eventsnapai/compose/docker-compose-vm1.yml.bak
nano /opt/eventsnapai/compose/.env
# Fill in all values from .env.example
# Key values to set:
#   POSTGRES_PRIMARY_URL (VM-1 PgBouncer)
#   POSTGRES_REPLICA_URL (VM-2 PgBouncer)
#   REDIS_HOST=192.168.1.10
#   SEAWEEDFS_S3_ENDPOINT=http://192.168.1.10:8333
#   SEAWEEDFS_ACCESS_KEY / SECRET_KEY (match s3.json)
#   JWT_SECRET (long random string)
#   SMTP_USER / SMTP_PASS
#   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET
```

### Step 3 — Clone repo and build images on VM-1

```bash
cd /opt/eventsnapai
git clone https://github.com/unitinguncle/eventsnapai.git app
cd app

# Build Node.js app image
docker build -f Dockerfile.app -t eventsnapai-app:latest .

# Build worker image (same source, different entry point)
docker build -f Dockerfile.worker -t eventsnapai-worker:latest .

# Build InsightFace sidecar (takes ~5 min first time — downloads 500 MB models)
docker build -f face-sidecar/Dockerfile -t eventsnapai-insightface:latest face-sidecar/
```

### Step 4 — Deploy VM-1 app stack

```bash
cd /opt/eventsnapai/compose
docker compose -f docker-compose-vm1.yml up -d
```

Verify:
```bash
docker ps --format "table {{.Names}}\t{{.Status}}" | grep eventsnapai
curl http://192.168.1.147:3002/health
```

Expected: `{"status":"ok","db":"connected","version":"2.0.0"}`

Verify Nginx is no longer 502:
```bash
curl http://192.168.1.10:8880/health
```

### Step 5 — Repeat on VM-2

Same as steps 2–4 but:
- Copy `.env` from VM-1, change `VM_ID=vm2`
- Use `docker-compose-vm2.yml`
- Images must be rebuilt (no shared Docker registry yet)

```bash
# SCP .env from VM-1
scp pshivam@192.168.1.147:/opt/eventsnapai/compose/.env /opt/eventsnapai/compose/.env
# Edit VM_ID=vm2
nano /opt/eventsnapai/compose/.env
```

### Step 6 — Create SeaweedFS filer.toml

On Unraid, create the filer config so SeaweedFS stores its metadata in Postgres:

```bash
cat > /mnt/user/appdata/eventsnapai/seaweedfs/filer/filer.toml << 'EOF'
[postgres2]
enabled = true
hostname = "192.168.1.147"
port = 5432
username = "seaweedfs_filer"
password = "seaweedfs_filer_pass_change_in_prod"
database = "seaweedfs_filer"
sslmode = "disable"
connection_max_idle = 2
connection_max_open = 100
connection_max_lifetime_seconds = 3600
EOF
```

Restart filer to pick up config:

In Portainer → eventsnapai-unraid stack → Update (no changes needed, just restarts filer).

### Step 7 — Add Prometheus scrape targets

Edit existing Prometheus config on Unraid (shared with Immich):

```bash
nano /path/to/existing/prometheus.yml
```

Add scrape jobs from the Prometheus scrape_configs defined in the implementation plan (section 13 of EVENTSNAPAI_V2_IMPLEMENTATION_PLAN.md).

Reload:
```bash
curl -X POST http://192.168.1.10:9090/-/reload
```

### Step 8 — Add Grafana dashboards

In existing Grafana (port 3000):
1. Add datasource: Prometheus at `http://prometheus:9090`
2. Add datasource: PostgreSQL at `192.168.1.147:5433`, db=eventsnapai, user=grafana_readonly
3. Create folder "EventSnapAI"
4. Import dashboard JSON files from `monitoring/grafana/` (to be generated)

### Step 9 — End-to-end test

```bash
# 1. Create admin user (via seed or API)
curl -X POST http://192.168.1.10:8880/auth/setup \
  -H "x-admin-key: <ADMIN_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"test","displayName":"Admin"}'

# 2. Create a test event
# 3. Upload 5 test photos via manager portal
# 4. Verify compression worker processes them (docker logs eventsnapai-worker-compress)
# 5. Verify indexing worker processes them (docker logs eventsnapai-worker-index)
# 6. Scan QR / visit visitor portal
# 7. Upload selfie, verify face search returns results
```

---

## 14. Production Upgrade Checklist

When moving from sandbox to production:

### When RAM upgrades to 30 GB per VM

```bash
# On VM-1: update postgresql.conf
sudo sed -i 's/shared_buffers = 2GB/shared_buffers = 8GB/' /opt/eventsnapai/postgres/data/postgresql.conf
docker restart eventsnapai-postgres
```

### When RTX 3060 is installed (Unraid box)

```
1. Unraid: enable IOMMU (AMD-Vi) in BIOS if not already on
2. Unraid: GPU passthrough to VM-1 via VFIO settings
3. VM-1: install NVIDIA driver (sudo apt install nvidia-driver-535)
4. VM-1: install nvidia-container-toolkit
5. Update VM-1 .env:
   CTX_ID=0
   UVICORN_WORKERS=4
   INDEXING_CONCURRENCY=8
   COMPRESSION_CONCURRENCY=6
6. Rebuild InsightFace image with GPU base:
   In face-sidecar/Dockerfile:
     FROM nvidia/cuda:12.1.0-cudnn8-runtime-ubuntu22.04
   In face-sidecar/requirements.txt:
     onnxruntime-gpu==1.18.0 (replace onnxruntime==1.18.0)
   docker build -f face-sidecar/Dockerfile -t eventsnapai-insightface:latest face-sidecar/
7. Add to docker-compose-vm1.yml insightface-sidecar service:
   deploy:
     resources:
       reservations:
         devices:
           - driver: nvidia
             count: 1
             capabilities: [gpu]
8. docker compose -f docker-compose-vm1.yml up -d --force-recreate insightface-sidecar
```

### When migrating VM-2 to Proxmox

```bash
# On Proxmox: create Ubuntu 22.04 VM with same specs
# Install Docker, docker-compose

# From current VM-2 (or VM-1):
rsync -avz --exclude postgres/data rcloud@192.168.1.87:/opt/eventsnapai/ /opt/eventsnapai/

# On new Proxmox VM-2: re-run pg_basebackup
docker run --rm \
  -e PGPASSWORD=replicator_pass_change_in_prod \
  -v /opt/eventsnapai/postgres/data:/var/lib/postgresql/data \
  ankane/pgvector:latest \
  pg_basebackup -h 192.168.1.147 -U replicator -D /var/lib/postgresql/data -P -Xs -R

# Start stack
docker compose -f docker-compose-vm2.yml up -d

# Update Nginx upstream with new Proxmox VM-2 IP
# Update Prometheus scrape targets with new IP
# Decommission old VM-2
```

### Before going live (domain + Cloudflare)

```
□ Set NODE_ENV=production in .env on both VMs
□ Set ALLOWED_ORIGINS=https://yourdomain.com
□ Set Redis requirepass (update REDIS_PASSWORD in .env)
□ Change SeaweedFS S3 credentials (s3.json + SEAWEEDFS_ACCESS_KEY/SECRET_KEY)
□ Change all *_change_in_prod passwords in .env and update PgBouncer userlist.txt
□ Set ALERT_EMAIL_COMPRESS_FAILURE=false / ALERT_EMAIL_INDEX_FAILURE=false if email volume too high
□ Configure Cloudflare tunnel or proxy pointing at 192.168.1.10:8880
□ Tighten POSTGRES_REPLICA_LAG_THRESHOLD_MS=500
□ Enable SeaweedFS cold tier (volumes older than 15 days)
□ Configure Patroni for automatic Postgres failover
□ Set ANDROID_CERT_FINGERPRINT and APPLE_TEAM_ID for mobile deep links
```

---

## 15. Key Decisions Log

| Decision | What was chosen | Why | Alternative considered |
|----------|----------------|-----|----------------------|
| Face recognition | InsightFace buffalo_l | Event-scoped pgvector search, proven on Indian demographics, Docker-native | ViT-Face (too slow CPU), DeepFace (wrapper overhead), FaceNet512 (less accurate on South Asian faces) |
| Vector DB | pgvector in Postgres | Already have Postgres, HNSW replicates automatically, WHERE event_id gives true isolation | Qdrant, Milvus (extra infra, overkill at this scale) |
| Object storage | SeaweedFS | Distributed, S3-compatible (AWS SDK unchanged), filer metadata in Postgres | MinIO (needs 4+ drives for erasure coding), RustFS (less mature) |
| Queue | BullMQ on Redis | Native Node.js, job retries, AOF persistence, Bull Board UI | RabbitMQ (extra service), pg-boss (slower) |
| Load balancer | Nginx on Unraid bare metal | Survives VM failures, handles WebSocket upgrade | Traefik (better for dynamic scaling — future upgrade path) |
| Postgres HA | Streaming replica + PgBouncer | pgvector replicates automatically, PgBouncer absorbs burst connections | Patroni (add when going to production for auto-failover) |
| WebSocket | Socket.io + Redis adapter | Cross-VM session routing automatic, reconnection built in | Raw ws library (requires manual pub/sub implementation) |
| GPU placement | Unraid box → VM-1 passthrough | VM-1 handles both uploads and embedding, simpler topology | Proxmox VM-2 (adds latency between primary Postgres and GPU worker) |
| Nginx port | 8880 (not 80) | Unraid's own Nginx (web UI) occupies port 80 on the host | Port 80 not available |
| Dedup | Redis L1 + Postgres authoritative | Redis for 99% speed, Postgres for race condition safety | Redis-only (TOCTOU race), Postgres-only (slower) |
| Image compression | BullMQ worker (async), not upload route | Node event loop must never do CPU-bound work | In-route sharp (causes event loop blocking under burst) |

---

## 16. Credentials and Secrets Reference

⚠️ **This section lists which credentials exist and where they are stored. Actual values must be retrieved from the secure credentials store (ask team lead).**

```
CREDENTIAL                          WHERE STORED                    STATUS
─────────────────────────────────────────────────────────────────────────
Postgres eventsnapai password       /opt/eventsnapai/compose/.env  CHANGE_IN_PROD
Postgres seaweedfs_filer password   Unraid filer.toml               CHANGE_IN_PROD
Postgres replicator password        VM-2 postgresql.auto.conf       CHANGE_IN_PROD
Postgres grafana_readonly password  Grafana datasource config       CHANGE_IN_PROD
PgBouncer userlist.txt hash         /opt/eventsnapai/pgbouncer/     Must regen when password changes
SeaweedFS accessKey                 Unraid s3.json + .env           CHANGE_IN_PROD
SeaweedFS secretKey                 Unraid s3.json + .env           CHANGE_IN_PROD
Redis password                      .env (REDIS_PASSWORD)           Not set in sandbox
JWT_SECRET                          .env                            CHANGE_IN_PROD
ADMIN_API_KEY                       .env                            CHANGE_IN_PROD
DELETE_API_KEY                      .env                            CHANGE_IN_PROD
Gmail SMTP app password             .env (SMTP_PASS)                Set by team lead
Razorpay Key ID + Secret            .env                            From Razorpay dashboard
Expo access token                   .env (EXPO_ACCESS_TOKEN)        From Expo dashboard
Bull Board password                 .env (BULL_BOARD_PASSWORD)      CHANGE_IN_PROD
```

**When rotating passwords:**
1. Update value in `.env` on both VMs
2. Run `ALTER USER ... WITH PASSWORD '...'` on Postgres PRIMARY
3. Regenerate PgBouncer userlist.txt SCRAM hash (see section 6.4 for command)
4. Restart PgBouncer: `docker restart eventsnapai-pgbouncer`
5. Do NOT update the standby — it pulls changes via WAL replication

---

*Document maintained by RaidCloud DevOps. Update after every significant infrastructure change.*