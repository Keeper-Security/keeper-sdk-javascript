# Unit tests

Unit tests for the Keeper JavaScript SDK (`KeeperSdk`). They import the SDK source directly from
`KeeperSdk/src`, so no SDK build is needed, and they never call a real Keeper server.

## Running

```bash
# One-time setup: the SDK must be installed and linked to the local keeperapi
cd keeperapi && npm install && npm run build
cd ../KeeperSdk && npm install && npm run link-local

# Install and run the tests
cd ../unit-test
npm install
npm test              # all tests
npm run test:pam      # PAM tests only
npm run test:coverage # with coverage report (unit-test/coverage)
npm run types:ci      # type-check the tests
```

`keeperapi` resolves to `KeeperSdk/node_modules/@keeper-security/keeperapi`, the same copy the SDK uses.
The PAM commands use `keeperapi` APIs that are not in a published release yet, so the SDK must be linked
to the local `keeperapi` (`npm run link-local`).

## Layout

```
unit-test/
├── helpers/
│   ├── fakeAuth.ts   # stand-in for keeperapi Auth: routes requests by REST path, records every call
│   └── fixtures.ts   # records, storage, PAM graph (DAG) edges and decoders
└── pam/
    ├── action/       # pam action rotate
    ├── connection/   # pam connection edit (incl. DAG meta/ACL merging)
    └── rbi/          # pam rbi edit
```

## Writing tests

- Use the real `InMemoryStorage` and add records with `addRecord()`.
- Register a handler on `FakeAuth` for each request the code under test should make
  (`auth.on(PATHS.recordsUpdate, ...)`). A request without a handler fails the test, so
  unexpected network calls are caught.
- Requests are built by the real `keeperapi` message factories. Check them with
  `auth.callsTo(path)`, `writtenEdges(auth)` for graph writes, and `decryptRecordUpdate()` for
  record updates.
