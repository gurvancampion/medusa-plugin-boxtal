# medusa-plugin-boxtal

Boxtal shipping for any Medusa v2 shop, on Medusa's own fulfilment records. What belongs here and what does not is in [the decision](docs/adr/0001-boxtal-on-medusas-own-records.md). When a change does not fit, say so instead of making it.

This repository is public: nothing about any particular shop in the code, tests or texts.

Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing code: the commands and the rules. Two of its rules cost money when broken: no test or trial run reaches Boxtal (use the stand-in), and a purchase is never sent again.

## Folders

```text
src/
├── boxtal/              Boxtal's API clients and the plugin's data: pure TypeScript, no Medusa import
├── providers/boxtal/    The fulfilment provider: options, live prices, the check of a chosen point
├── modules/boxtal/      The module that holds the plugin's options
├── workflows/
│   ├── label/           Buying, cancelling and reading back a label; events; native updates
│   ├── hooks/           The handlers of Medusa's workflow hooks
│   └── label-workflows.ts   The workflows that the admin routes run
├── api/
│   ├── admin/boxtal/    The order panel's routes
│   ├── store/boxtal/    The pickup point search
│   ├── hooks/boxtal/    Boxtal's webhook
│   └── guarded-routes.ts    Medusa's own routes that must not touch a Boxtal fulfilment
├── admin/               The panel on the order page
├── jobs/                The scheduled read-back of labels
├── lib/                 Small helpers for locks and requests
└── stand-in/            A local Boxtal for tests and development
test/                    Unit tests, on Node's own runner
integration-tests/       A bare Medusa application with the plugin
scripts/                 Try another Medusa version; check what npm would publish
docs/                    Reference pages for shops, decisions (adr/), agent setup (agents/)
```

## Agent skills

### Issue tracker

Issues and specs live in this repository's GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels, each named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `docs/adr/`, and a `GLOSSARY.md` once a term needs it. See `docs/agents/domain.md`.
