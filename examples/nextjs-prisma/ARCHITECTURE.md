# Architecture Map — nextjs-prisma-shop

> Generated deterministically by **syne** v0.3.0.

| Metric | Value |
| :--- | :--- |
| Stack | typescript, nextjs, prisma, react |
| Files Scanned | 11 |
| Modules | 6 |
| Dependencies | 6 |
| API Routes | 4 |
| Data Models | 3 |
| Infra Services | 0 |
| Circular Deps | 1 |

## 1. System Container Diagram

```mermaid
flowchart LR
  c_client(["Client / Browser"])
  subgraph sg_app["Application (nextjs-prisma-shop)"]
    c_api["API Endpoints (4 routes)"]
    c_core["Core / Modules (6 modules)"]
  end
  subgraph sg_data["Data, Cache & Messaging"]
    svc_db[("Database (3 models)")]
  end
  subgraph sg_ext["External APIs & Providers"]
    ext_stripe{{"stripe (http)"}}
  end
  c_client --> c_api
  c_api --> c_core
  c_core --> svc_db
  c_core -.-> ext_stripe
```

## 2. Module Dependency Graph

```mermaid
flowchart LR
  subgraph sg_api["API Layer"]
    m_app_api["app/api (2f)"]
  end
  subgraph sg_app["Application Entry"]
    m_app["app (1f)"]
    m_app_dashboard["app/dashboard (1f)"]
  end
  subgraph sg_domain["Domain & Core"]
    m_src_domain_orders["src/domain/orders (1f)"]
    m_src_domain_users["src/domain/users (1f)"]
  end
  subgraph sg_data["Data & Schema"]
    m_src_db["src/db (1f)"]
  end
  m_app_api --> m_src_domain_orders
  m_app_api --> m_src_domain_users
  m_src_domain_orders --> m_src_db
  m_src_domain_orders ==>|"cycle"| m_src_domain_users
  m_src_domain_users --> m_src_db
  m_src_domain_users ==>|"cycle"| m_src_domain_orders
  classDef cycleNode stroke:#ef4444,stroke-width:2px;
  class m_src_domain_orders,m_src_domain_users cycleNode;
  linkStyle 3 stroke:#ef4444,stroke-width:2.5px,color:#ef4444;
  linkStyle 5 stroke:#ef4444,stroke-width:2.5px,color:#ef4444;
```

> **Warning:** Red thick arrows (`==>`) highlight detected circular dependencies.

## 3. Key Surface

### API Routes

- `GET /api/orders` -> `app/api/orders/route.ts`
- `POST /api/orders` -> `app/api/orders/route.ts`
- `DELETE /api/users/[id]` -> `app/api/users/[id]/route.ts`
- `GET /api/users/[id]` -> `app/api/users/[id]/route.ts`

### Data Models

- **Order** (`model`, 4 fields -> User (N:1)) — `prisma/schema.prisma`
- **OrderStatus** (`enum`, 3 fields) — `prisma/schema.prisma`
- **User** (`model`, 2 fields -> Order (1:N)) — `prisma/schema.prisma`
