- Core Infrastructure  
  - Network Topology  
    1. Segment traffic by environment (dev, staging, prod)  
    2. Implement zero-trust between subnets  
    3. Use private links for all PaaS services  
  - Compute Resources  
    * Auto-scaling policies  
      - Baseline: minimum 2 instances per AZ  
      - Peak: scale up to 12 instances under 60s threshold  
      - Cool-down: 5 minutes post-scale event  
    * Container runtime configuration  
      - Enforce read-only filesystems  
      - Drop all capabilities except NET_BIND_SERVICE  
      - Limit CPU/memory via resource quotas  
  - Data Layer  
    - Database security  
      1. Encrypt at rest using KMS with monthly key rotation  
      2. Audit logs retained for 365 days  
      3. Failover tested quarterly via Chaos Monkey  
    - Backup strategy  
      * Incremental backups every 6 hours  
      * Full snapshot daily at 02:00 UTC  
      * Offsite replication to secondary region every 24h  

- Observability & Monitoring  
  * Service health dashboards  
    - Real-time latency percentiles (p50, p95, p99)  
    - Error budget burn rate tracking  
    - Dependency health indicators per service  
  * Alerting hierarchy  
    - PagerDuty escalation:  
      1. Tier 1: automated remediation (auto-rollback, restart)  
      2. Tier 2: on-call engineer notification  
      3. Tier 3: engineering lead & VP Eng if unresolved after 30 min  
    - Slack notifications per channel:  
      * #ops-critical (P0 only)  
      * #team-alerts (P1–P2)  
      * #monthly-reports (aggregated KPIs)  

- Security & Compliance  
  - Secrets management  
    * Vault integration for all microservices  
      - Dynamic DB credentials rotated every 15 minutes  
      - Static secrets encrypted at rest in transit  
    * Audit trail for all secret access  
      1. Log source IP and user identity  
      2. Flag anomalous access patterns (e.g., off-hours, new ASN)  
      3. Auto-suspend compromised tokens  
  - Penetration testing  
    * Quarterly external tests  
      - Scope includes all public-facing endpoints  
      - Findings tracked in Jira with SLA deadlines  
      - Remediation validated via automated regression suite  
  - Data governance  
    - Classification policy:  
      1. Public, Internal, Confidential, Restricted  
      2. Label enforcement at ingestion point  
      3. Automated redaction for restricted fields (PII, PCI)  
    - Retention scheduling:  
      * User data retained for 24 months post-account deletion  
      * Audit logs retained separately for 7 years  
      * Temporary files auto-deleted after 72 hours  

An architecture review should be conducted biannually, with the checklist updated after each major incident postmortem—especially when new failure modes emerge that weren’t previously accounted for.
