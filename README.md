# dsh-sandbox-local

Standalone DSH sandbox bundle: configurable access rules, per-permission-preset overrides, subagent preset inheritance, `dev` device binds and a per-preset host PID namespace.

This repository is extracted from the `dsh-plugin` monorepo; it has no `upstream` remote, no `vendor/deepseek-harness` checkout and no pnpm workspace. The capability is built from source against the published DSH packages.

## Layout

- `capability/` — sandbox provider/plugin source (`src`, `locale`, tests); the bundle exports it as `dsh-sandbox-local/capability`.
- `cordis.patch.yml` — the profile bundle patch: disables the shipped `sandbox`/`fs-sandbox` rows and inserts this capability.
- `scripts/prepare.mjs` — builds the capability into `capability/dist`; the bundle ships that subpath directly.
- `dist/index.mjs` — the tiny bundle entry (the patch does the work).

## Install from GitHub

The root package is a bundle that also ships the capability subpath. On install, `prepare` builds it, so the package is independent of the monorepo:

```sh
dsh plugin add https://github.com/<owner>/<repo>
# or, if using the Harness UI, install the repository URL.
```

Do not install it alongside `@morlay/sandbox-profile` in one profile: both insert the same `sandbox-local` row.

## Development

```sh
npm install
npm run prepare
npm test
npm pack
```

The capability peer-depends on the published DSH packages; the exact versions in `devDependencies` are the build/test target. The bundle patch is static; edit it only when the inserted row or its defaults change.
