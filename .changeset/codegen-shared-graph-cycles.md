---
"kitcn": patch
---

Fix `kitcn codegen` module graph sharing for Convex modules that import other Convex modules or reach import cycles or computed imports, isolating cyclic or opaque closures in their own graph so module side effects never run twice and generated metadata does not depend on read order.
