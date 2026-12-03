# Architecture Map — monorepo-turbo-demo

> Generated deterministically by **syne** v0.3.0.

| Metric | Value |
| :--- | :--- |
| Stack | typescript, nextjs, react |
| Files Scanned | 17 |
| Modules | 3 |
| Dependencies | 3 |
| API Routes | 0 |
| Data Models | 0 |
| Infra Services | 0 |
| Circular Deps | 0 |

## 1. System Container Diagram

```mermaid
flowchart LR
  c_client(["Client / Browser"])
  subgraph sg_app["Application (monorepo-turbo-demo)"]
    c_ui["UI Layer (1 modules)"]
    c_core["Core / Modules (3 modules)"]
  end
  c_client --> c_ui
  c_ui --> c_core
```

## 2. Module Dependency Graph

```mermaid
flowchart LR
  subgraph sg_ui["UI Layer"]
    m_packages_ui["packages/ui (3f)"]
  end
  subgraph sg_app["Application Entry"]
    m_apps_web["apps/web (3f)"]
  end
  subgraph sg_data["Data & Schema"]
    m_packages_db["packages/db (2f)"]
  end
  m_apps_web --> m_packages_db
  m_apps_web --> m_packages_ui
  m_packages_ui --> m_packages_db
```
