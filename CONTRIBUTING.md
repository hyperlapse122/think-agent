# Contributing

1. Read [Architecture and development](docs/platform.md), above all the SDK-first rule.
2. Name the branch `<type>/<slug>`, for example `fix/reminder-zone`.
3. Add a regression test for each bug you fix. It must fail without the fix.
4. Run `pnpm run check`, and in `apps/agent` run each suite that your change touches. CI runs all of them.
5. Run `pnpm changeset` and commit its file. [Releases](docs/platform.md#releases) explains the bumps.
6. Open a pull request against `main`. A merge deploys to production.

Test what the owner can observe: the message that arrives, the file, or the call that was made. Use the fakes in `apps/agent/test/harness.ts`, and put no real token, account ID or chat text in a test.

Your contribution is under the [MIT license](LICENSE).
