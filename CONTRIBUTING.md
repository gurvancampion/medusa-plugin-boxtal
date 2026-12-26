# Contributing

Issues and pull requests are welcome. For a security problem, read [SECURITY.md](SECURITY.md) first.

## Set up

You need Node 24 (`.nvmrc`), pnpm (the version in `package.json`, which Corepack or your version manager picks up) and, for the integration tests, Postgres:

```bash
pnpm install
pnpm build          # into .medusa/server: the tests run on the build output
pnpm lint
pnpm typecheck
pnpm test           # unit tests, on Node's own runner
docker run --rm -d --name boxtal-postgres -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:17-alpine
pnpm test:integration
pnpm check:pack     # what npm would publish
```

`DB_HOST`, `DB_PORT`, `DB_USERNAME` and `DB_PASSWORD` point the integration tests at another Postgres. They create and drop their own databases. A `DB_HOST` other than `localhost`, even `127.0.0.1`, needs a Postgres that accepts TLS: Medusa asks for it. Build again after a change in `src/`.

## Rules

- **No test reaches Boxtal.** Tests use the local stand-in. Never commit a real key, order, address or pickup point: invent them.
- **A label is paid for.** Never retry a purchase, and never treat an answer you do not understand as a refusal. A change to `src/workflows/label/actions.ts` or `classifyPurchaseFailure` comes with a test for each answer it touches.
- When you learn how Boxtal really behaves, change the stand-in too, and say in the comment where you saw it.
- Add a line to [CHANGELOG.md](CHANGELOG.md).

## Where things are

| Folder | |
|---|---|
| `src/boxtal/` | Boxtal's API and the plugin's data: pure TypeScript, no Medusa import |
| `src/providers/boxtal/`, `src/modules/boxtal/` | The fulfilment provider, the module that holds the options |
| `src/workflows/` | Label actions, events, read-backs, native updates; the handlers of Medusa's hooks |
| `src/api/`, `src/jobs/`, `src/admin/` | Routes and middlewares, the scheduled read-back, the order page's panel |
| `src/stand-in/` | The stand-in |
| `test/`, `integration-tests/` | Unit tests; a bare Medusa application with the plugin |

## Another Medusa version

`peerDependencies` names only versions that passed every check above. To try one:

```bash
node scripts/use-medusa.mjs 2.25.5 && pnpm install --no-frozen-lockfile
```

A new version needs its line in that script, in the matrix of `.github/workflows/ci.yml`, in `peerDependencies` and in the README. `@medusajs/ui` has its own numbers: accept the one that version's dashboard uses, and the one Medusa's starter project pins (4.3.7 for 2.25.2 and 2.25.5; for 2.23.2 it pins 4.3.0, which was not tried and is not accepted). Before that, check that Medusa opened no new way to a fulfilment (`src/api/guarded-routes.ts`).
