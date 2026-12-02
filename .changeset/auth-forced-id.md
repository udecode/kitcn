---
"kitcn": patch
---

## Patches

- Support Convex 1.50.x and 1.51.x in `kitcn`. New apps install Convex 1.51.0.
- Support `--env-file` in standalone `kitcn init` and `kitcn codegen` to generate bindings against an existing deployment while keeping the project default.
- Fix `kitcn dev --env-file` using a different Convex account during initialization or environment sync than during the main dev process.
- Fix Better Auth creates that carry their own id (`forceAllowId`) failing with ``Unexpected field `_id` ``: organization invitations on Better Auth 1.7.16 with default options, and `reserveVerificationValue` (magic link and email OTP for unverified users, SIWE, SAML). The row now gets its Convex id, and Better Auth reads it back under that id. A second `reserveVerificationValue` for the same identifier is still refused while the first row exists. A forced-id `oauthClientAssertion` create (`private_key_jwt`) is refused, so a replayed assertion cannot get in.
