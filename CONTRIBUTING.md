# contributing

if a provider changes its log format, a tiny made-up example is the most useful thing you can send. include the cli version, operating system, plan, expected quota change and what quotanerf showed instead. leave out real transcripts, account details, installation ids and local paths.

for anything that could expose someone's data, follow the [security policy](SECURITY.md).

## getting started

follow the [local setup](README.md#run-it-locally). the dashboard uses sample reports by default. keep test traffic on your own machine and use disposable config and data directories for collector tests.

- provider parsing lives in [typescript](packages/cli/src/parsers) and the [scheduled go collector](packages/cli/runner). check both against the same example.
- changes to report fields start in the [shared schemas](packages/shared/src/schemas.ts). explain why each field needs to leave the machine.
- for changes to estimates, include the input and the calculation you expect. keep different plans and reset windows separate.

## before opening a pull request

run the checks that cover your change. for example, run `pnpm exec vitest run packages/cli/test/cli.test.ts` for the cli and `go test ./...` from `packages/cli/runner` for the scheduled collector. the [ci workflow](.github/workflows/ci.yml) lists the full checks.

describe what changed, how you verified it and any effect on data collection. use sample data in screenshots. don't include generated binaries, local databases, deployment state or signing keys.
