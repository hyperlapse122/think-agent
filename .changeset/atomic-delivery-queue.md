---
"@h82/agent": patch
---

Allow a job to commit its cursor and its outgoing message together, then launch delivery after commit. The existing delivery queue recovers committed messages that missed their launch.
