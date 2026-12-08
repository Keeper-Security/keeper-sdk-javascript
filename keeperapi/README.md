# @keeper-security/keeperapi

Keeper API client for Node.js and the browser.

## Install

```bash
npm install @keeper-security/keeperapi
```

## Master-password login policy

Before prompting for a normal or alternate master password, the SDK validates the
server-supplied 16-byte PBKDF2 salt and safe-integer iteration count. It also
validates when callers supply a password up front or call `authHashLogin` directly.

| Iterations        | Login behavior                                                                                                                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Below 10,000      | Always rejected with `kdf_iterations_below_minimum`, reported as a security concern.                                                                     |
| 10,000 to 999,999 | If configured, the application receives the exact count and decides whether login continues. By default, login continues without prompting or upgrading. |
| 1,000,000 or more | No approval required.                                                                                                                                    |

Malformed parameters are rejected with `invalid_kdf_parameters`. During `loginV3`,
`onCommandFailure` receives the rejection code as `result_code`, and login stops
with `NOT_LOGGED_IN`. Without a handler, the SDK throws the typed error.
Rejected parameters do not trigger verifier submission or a server report.

Set `onLowKdfIterations(iterations)` in the `Auth` configuration to receive the
exact count before the SDK requests a password or derives a verifier. The application owns
the decision and any UI. Return `true` to continue or `false` to reject. A
rejection or thrown error stops login with `kdf_iterations_approval_required`
without retrying. Callback errors are preserved as the cause. The decision only
applies to the current response; a new password challenge is evaluated again.
This callback works without enabling the account upgrade.

To opt in to the upgrade, set `enableLowKdfIterationUpgrade: true` in the `Auth`
or `KeeperVault` configuration. When no `onLowKdfIterations` callback is set,
the opt-in flow still uses `authUI3.approveLowKdfIterations(iterations)` and
requires explicit approval. With the upgrade enabled, a missing approval handler
also stops login with `kdf_iterations_approval_required`.

After an approved, unrestricted primary-password sign-in, the SDK uses the
same password and the unlocked data key to request a server-side increase to
1,000,000 iterations. It does not attempt this update for alternate or SSO
passwords or restricted sessions. If the upgrade cannot be confirmed, the SDK
logs a warning without treating the successful sign-in as a password failure.

Applications implementing authenticated master-password reentry must call the
exported `validateKdfParameters(parameters)` before deriving a verifier from the
response to `requestSaltAndIterations()`. It accepts an object with `salt` and
`iterations`, requires a 16-byte salt and at least 100,000 safe-integer iterations, and throws
`InvalidKdfParametersError` on failure. The REST message helpers and low-level
cryptographic functions do not enforce this authentication policy automatically.
Applications must stop verification on this error and must not retry with weaker
parameters. Consumers must update their installed SDK to a version containing
these exports; modifying a separate SDK checkout does not update an installed package.

## Local vault context

Use `createLocalVaultContext({ username, accountUid, clientKey })` to decrypt
Keeper AES-256-GCM cache blobs with an already-unlocked client key. The caller
must verify the cache belongs to the account and enforce its offline policies
before creating the context. The SDK does not perform enrollment, unlock
ceremonies, or storage in this API.

The context is not an `Auth` instance and has no session token, socket, or API
request methods. Call `close()` at logout to clear its private key copy and
prevent further decryption. The caller owns the lifetime of its own key and of
plaintext already returned. To go online, authenticate separately.

## Local development

From the `keeperapi/` directory:

```bash
npm install
npm run build
npm test
```

## Protobuf Regeneration

Manual protobuf regeneration is not recommended. Instead, use the **Update Protobuf** GitHub Actions workflow, which clones the latest `keeperapp-protobuf` master branch and regenerates `proto.js` and `proto.d.ts` automatically.

Trigger it manually via Actions → Update Protobuf → Run workflow.

If there are changes, the workflow opens a PR from `bot/update-proto`. If a PR is already open, it updates the branch in place instead of creating a duplicate.

### Modifying the generation script

If you need to change the protobuf generation script itself (e.g. `scripts/generate-proto.mjs`), push your changes to a feature branch first, then trigger the **Update Protobuf** workflow from that branch. This ensures the workflow runs with your updated script and the generated output reflects your changes correctly. See [#199](https://github.com/Keeper-Security/keeper-sdk-javascript/pull/199) as an example.
