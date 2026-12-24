---
"@h82/agent": patch
---

Concurrent event webhooks with the same ID now share one start, even across notification and task modes. Starts in progress count toward the 50-event limit.
