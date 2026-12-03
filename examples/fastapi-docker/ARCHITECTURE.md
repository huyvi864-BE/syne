# Architecture Map — fastapi-docker

> Generated deterministically by **syne** v0.3.0.

| Metric | Value |
| :--- | :--- |
| Stack | python, sql, fastapi |
| Files Scanned | 9 |
| Modules | 4 |
| Dependencies | 4 |
| API Routes | 3 |
| Data Models | 2 |
| Infra Services | 5 |
| Circular Deps | 1 |

## 1. System Container Diagram

```mermaid
flowchart LR
  c_client(["Client / Browser"])
  subgraph sg_app["Application (fastapi-docker)"]
    c_api["API Endpoints (3 routes)"]
    c_core["Core / Modules (4 modules)"]
    svc_api["api (app)"]
  end
  subgraph sg_data["Data, Cache & Messaging"]
    svc_postgres[("postgres (database)")]
    svc_rabbitmq(["rabbitmq (queue)"])
    svc_redis(["redis (cache)"])
  end
  subgraph sg_ext["External APIs & Providers"]
    ext_openai{{"openai (ai)"}}
  end
  c_client --> c_api
  c_api --> c_core
  c_core --> svc_postgres
  c_core --> svc_rabbitmq
  c_core --> svc_redis
  c_core -.-> ext_openai
```

## 2. Module Dependency Graph

```mermaid
flowchart LR
  subgraph sg_api["API Layer"]
    m_app_api["app/api (1f)"]
  end
  subgraph sg_domain["Domain & Core"]
    m_app_services["app/services (1f)"]
  end
  subgraph sg_data["Data & Schema"]
    m_app_db["app/db (1f)"]
  end
  subgraph sg_infra["Infrastructure"]
    m_app_workers["app/workers (1f)"]
  end
  m_app_api --> m_app_services
  m_app_services --> m_app_db
  m_app_services ==>|"cycle"| m_app_workers
  m_app_workers ==>|"cycle"| m_app_services
  classDef cycleNode stroke:#ef4444,stroke-width:2px;
  class m_app_services,m_app_workers cycleNode;
  linkStyle 2 stroke:#ef4444,stroke-width:2.5px,color:#ef4444;
  linkStyle 3 stroke:#ef4444,stroke-width:2.5px,color:#ef4444;
```

> **Warning:** Red thick arrows (`==>`) highlight detected circular dependencies.

## 3. Key Surface

### API Routes

- `GET /v1/tasks` -> `app/api/tasks.py`
- `POST /v1/tasks` -> `app/api/tasks.py`
- `WS /v1/tasks/stream` -> `app/api/tasks.py`

### Data Models

- **tasks** (`table`, 3 fields -> users (N:1)) — `db/init.sql`
- **users** (`table`, 2 fields) — `db/init.sql`

### Infrastructure Services

- **api** (`app` ports=[8000]) — `docker-compose.yml`
- **dockerfile** (`app` ports=[8000]) — `Dockerfile`
- **postgres** (`database` ports=[5432]) — `docker-compose.yml`
- **rabbitmq** (`queue` ports=[5672]) — `docker-compose.yml`
- **redis** (`cache` ports=[6379]) — `docker-compose.yml`
