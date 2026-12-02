# Convex 1.50 and 1.51 support

Status: executed, ready for review
Playbook: build

## Brief

### What will change?

New KitCN apps use Convex 1.51.0. Existing apps can use either new stable minor with kitcn and @kitcn/resend. KitCN dev, init and codegen use the deployment selected by an explicit environment file.

### What could go wrong?

An internal CLI command can use a different Convex account from the main dev process when the account comes from a custom environment file. Raising the peer ceiling also requires checking both ends of the supported range.

## Teach

KitCN pins the Convex SDK for new apps. Its packages declare a wider peer range so existing apps can upgrade on their own schedule. Both published packages previously excluded Convex 1.50 and 1.51.

Convex 1.50 added account selection to its CLI. A shell account takes precedence over an account in the selected file. The main dev command and its supporting commands need the same account and deployment. Standalone codegen generates types for the selected deployment.

## Release audit

The npm registry lists two stable releases and one prerelease after 1.49.0 through 1.51.0. The official package changelog and Ship agree on the stable releases. The prerelease comparison uses the TypeScript sources in the published npm tarballs.

| Release | Source changes | KitCN impact |
| --- | --- | --- |
| [1.50.0](https://ship.convex.dev/changelog/convex-1-50-0) | Added account aliases and owner-only credential files. Exports can stay on the server. One-shot dev commands now propagate child failures and clean up local backends. Nested component codegen resolves imports from the containing component. JWT signing requires an audience. A scheduled mutation that cancels itself fails and an uncaught error rolls back its writes. | KitCN now passes the file through dev startup. The previous preflight dropped its account. KitCN forwards scheduler cancellation to Convex, and its migration cancellation records a request on the migration row. There are no KitCN calls to `ctx.auth.signJwt`. [Source comparison](https://github.com/convex/convex-backend/compare/8a68c036295e...b556136b92dd) |
| [1.51.0-alpha.0](https://www.npmjs.com/package/convex/v/1.51.0-alpha.0) | The CLI reads and pushes `node.defaultMemoryMb`, removes skills marked as deleted by the upstream catalog, and shows deployment class in help. | These operations belong to Convex. Scaffold installation targets the stable release. |
| [1.51.0](https://ship.convex.dev/changelog/convex-1-51-0) | Node actions support 2048 MiB with a 512 MiB default. The final package adds export timestamp validation and internal component initialization and argument serialization. | Apps can opt into the upstream memory setting. KitCN retains the upstream default and uses the public component API. [Source comparison](https://github.com/convex/convex-backend/compare/b556136b92dd...c491ca3eaa75) |

## Main changes

- Extend both published Convex peer ranges from `>=1.42 <1.50.0` to `>=1.42 <1.52.0`.
- Use `convex@1.51.0` in new apps, examples, fixtures and the current-version type tests. Keep the minimum type check on 1.42.3.
- Use the same Convex target for dev startup, env sync, migrations and backfills. Local verification checks the effective target before starting Convex. Bootstrap honors migration and backfill switches.

- For standalone init and codegen, resolve the explicit file before running native codegen. Reject conflicting flags or a project-wide key that can create a deployment.
- When adopting a project with its functions at `convex/`, use `getEnv.ts` for the default env helper so the backend accepts the module name. Existing custom paths receive a repair message when invalid.

## Defaults

| Decision | Pick | Alternative | Word | Impact |
| --- | --- | --- | --- | --- |
| Release the SDK update | Ship account selection and the version change in one PR | Split the changes between two PRs | split step 3 | small |

## Steps

- [x] Compare the releases and reproduce the dropped account at the CLI boundary.
- [x] Update dependency pins and regenerate scaffold fixtures.
- [x] Fix the dev command and test custom account selection.
- [x] Support explicit deployment selection for standalone init and codegen.
- [x] Verify compatibility and prepare the pull request against main.

## Completion gates

| Check | Scope | Result |
| --- | --- | --- |
| Dependency warning tests | Installed and declared versions through the next unsupported minor | 18 tests passed |
| CLI regression | Account selection in the main command and its supporting commands | Regression tests and the packaged CLI check file and shell selection |
| Package build and Convex type checks | Published artifacts and both supported type endpoints | Both packages built, types passed at 1.42.3 and 1.51.0 |
| Scaffold regeneration and comparison | All eight templates | All eight matched fresh CLI output |
| Standalone init and codegen | Custom file, conflicting defaults and generated types | Real loopback backend. Both commands succeeded and preserved the deployed function inventory and default environment file |
| Repository and Convex scenario checks | Repository and generated apps | All 12 final repository checks passed. The full Convex matrix and focused regression tests passed. |

## Verification

| Release examined | Evidence used in this upgrade |
| --- | --- |
| [Convex 1.50.0](https://ship.convex.dev/changelog/convex-1-50-0) | Compared the multi-account CLI, one-shot dev cleanup, nested component codegen, JWT types and scheduler changes against KitCN. [Source diff](https://github.com/convex/convex-backend/compare/8a68c036295e...b556136b92dd) |
| [Convex 1.51.0-alpha.0](https://www.npmjs.com/package/convex/v/1.51.0-alpha.0) | Compared the published TypeScript sources against 1.50.0 and 1.51.0. The prerelease introduced the memory configuration, agent skill cleanup and deployment class help. |
| [Convex 1.51.0](https://ship.convex.dev/changelog/convex-1-51-0) | Checked the stable Node action memory option, export timestamp check and component changes. The additional component initialization overload is internal. [Source diff](https://github.com/convex/convex-backend/compare/b556136b92dd...c491ca3eaa75) |

- Packaged KitCN initialized a Next.js app and restored deleted Convex API bindings against a loopback backend. The default project env file pointed elsewhere and had a conflicting account. Its bytes and the backend function inventory stayed identical. Codegen also passed with the actual 1.50.0 and 1.42.3 SDKs.
- Checked the file-selected account and shell override with the packaged CLI. Both probes used synthetic invalid aliases so native Convex named the selection source and exited before connecting to a deployment.
- Compared every generated template with a fresh installation, checked the minimum and current SDK type contracts, and built both packages. Scaffold regeneration also refreshed dependency versions supplied by the upstream framework templates.

- Ran all 12 repository checks with the pinned Bun 1.3.9. The additional Convex scenario matrix passed with Bun 1.4.2, including the Next all-plugins case, both raw framework adoption cases and the Node CLI env smoke. Bun 1.3.9 stalled when installing the local Resend tarball in the all-plugins case.

## Close

The published peer ranges and scaffold pins cover both stable releases. The final repository gate passed all 12 steps with Bun 1.3.9. Packaged commands selected the explicit loopback deployment and preserved the decoy default and the deployed function inventory. The final review also covered direct credentials, verification on local deployments, legacy preflight and nested component roots.
