# Architecture Map — syne-cli

> Generated deterministically by **syne** v0.3.0.

| Metric | Value |
| :--- | :--- |
| Stack | typescript |
| Files Scanned | 29 |
| Modules | 8 |
| Dependencies | 20 |
| API Routes | 0 |
| Data Models | 0 |
| Infra Services | 0 |
| Circular Deps | 0 |

## 1. System Container Diagram

```mermaid
flowchart LR
  c_client(["Developer / AI Agent"])
  subgraph sg_app["Application (syne-cli)"]
    c_core["Core / Modules (8 modules)"]
  end
  c_client --> c_core
```

## 2. Module Dependency Graph

```mermaid
flowchart LR
  subgraph sg_app["Application Entry"]
    m_src["src (2f)"]
    m_src_mcp["src/mcp (1f)"]
    m_src_renderers["src/renderers (2f)"]
    m_src_scanners["src/scanners (7f)"]
  end
  subgraph sg_domain["Domain & Core"]
    m_src_core["src/core (5f)"]
  end
  subgraph sg_data["Data & Schema"]
    m_src_schema["src/schema (1f)"]
  end
  subgraph sg_infra["Infrastructure"]
    m_src_config["src/config (1f)"]
  end
  subgraph sg_unknown["Modules"]
    m_root["root (2f)"]
  end
  m_src -->|"x2"| m_src_config
  m_src -->|"x10"| m_src_core
  m_src -->|"x2"| m_src_mcp
  m_src -->|"x4"| m_src_renderers
  m_src -->|"x7"| m_src_scanners
  m_src_config -->|"x2"| m_src_scanners
  m_src_core -->|"x3"| m_src_config
  m_src_core -->|"x10"| m_src_scanners
  m_src_mcp --> m_src_config
  m_src_mcp -->|"x4"| m_src_core
  m_src_mcp -->|"x2"| m_src_renderers
  m_src_renderers -->|"x6"| m_src_core
  %% Shared utilities omitted from edge mesh (>60% fan-in): src/schema
```
