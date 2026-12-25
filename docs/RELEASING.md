# Releasing

This is the evergreen release procedure for the The Last Harness (tlh) fork and
`@diegopetrucci/pi-web-access`. The npm package is a selective Exa-only port;
its release tag follows the evergreen `tlh-v<version>` convention.

## Trusted publishing

Use the **Release to npm** workflow (`.github/workflows/release.yml`) through
GitHub Actions `workflow_dispatch`:

1. Merge the release changes and create/push the release tag, normally
   `tlh-v<version>`.
2. Dispatch **Release to npm** with the required `ref=<release tag>` input.
   The workflow requires the exact `tlh-v<package-version>` value and rejects
   branches, `main`, and mismatched tags.
3. The workflow checks out the tag, uses Node 24.22.1, runs `npm ci`, `npm test`,
   `npm run typecheck`, `npm run audit:runtime`, `npm audit`, and `npm run package:check`,
   then fails if the exact `name@version` is already on npm.
4. On success it runs `npm publish --access public --provenance`.

The workflow keeps `contents: read` and `id-token: write` only. npm trusted
publishing must be configured for package
`@diegopetrucci/pi-web-access`, repository
`diegopetrucci/pi-web-access`, workflow `release.yml`. No npm token belongs in
repository secrets.

`npm ci` runs `prepare` to build LinkeDOM and Defuddle as separate lazy modules.
If install scripts were disabled, run `npm run prepare` before testing. The full
audit covers these build inputs because npm ignores the extension's overrides
when another project installs it. Check the packed parser versions in
`dist/THIRD_PARTY_LICENSES.txt` when updating either parser or the override.

`package:check` verifies the exact package file set. It includes
`package.json`, the required runtime TypeScript files, `dist/linkedom.cjs`,
`dist/defuddle.cjs`, `dist/THIRD_PARTY_LICENSES.txt`, `README.md`,
`CHANGELOG.md`, `SECURITY.md`, `NOTICE`, and `LICENSE`. Tests, docs, skills,
media, `.gnosis`, `.tickets`, lockfiles, and release artifacts must remain out
of the tarball.

## Human fallback

A shell `npm publish` is not the default. Use it only when trusted publishing
is unavailable, record the reason in the release handoff, and preserve
`--access public --provenance` where the local npm version supports provenance.

## Post-publication follow-up

After npm propagation, verify the package and the exact install target. Then,
in a separately authorized change to the external tlh repository, update its
pin to `@diegopetrucci/pi-web-access@<version>` and remove or correct obsolete
curator/search documentation. This repository release does not edit that
external repository or pin.
