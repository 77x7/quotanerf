<div align="center">
  <a href="https://quotanerf.micr.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/proto-brand/quotanerf-horizontal-light.svg">
      <img src="apps/web/public/proto-brand/quotanerf-horizontal.svg" width="360" alt="quotanerf">
    </picture>
  </a>
  <p>track how much work you get out of 1% of your codex, claude code or antigravity quota over time.</p>
  <a href="https://www.npmjs.com/package/quotanerf">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/npm/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark">
      <img src="https://shieldcn.dev/npm/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="npm version">
    </picture>
  </a>
  <a href="https://www.npmjs.com/package/quotanerf">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/npm/dt/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark">
      <img src="https://shieldcn.dev/npm/dt/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="total npm downloads">
    </picture>
  </a>
  <a href="https://github.com/Microck/quotanerf/actions/workflows/ci.yml">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/ci/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;workflow=ci.yml&amp;branch=main&amp;mode=dark">
      <img src="https://shieldcn.dev/github/ci/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;workflow=ci.yml&amp;branch=main&amp;mode=light" alt="ci">
    </picture>
  </a>
  <a href="https://github.com/Microck/quotanerf/blob/main/LICENSE">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://shieldcn.dev/github/license/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=dark">
      <img src="https://shieldcn.dev/github/license/Microck/quotanerf.svg?variant=secondary&amp;size=xs&amp;logo=false&amp;mode=light" alt="license">
    </picture>
  </a>
</div>

## did they nerf my plan or did i just use it more?

hitting your limit by lunch feels pretty conclusive until you remember you spent the morning feeding an entire repo to a different model.

[quotanerf](https://quotanerf.micr.dev) looks at how many tokens you used between two quota readings. if the same kind of work starts costing more of your quota, you can see when that changed and whether other people on the same plan saw it too.

you can [check the charts](https://quotanerf.micr.dev) without installing anything.

## see what you'd share

```sh
npx -y quotanerf --dry-run
```

this prints the reports the collector can build from your local logs without uploading them. an empty list usually means it hasn't seen enough quota movement on a known plan yet.

reports include the provider, plan, model, effort, cli version, timing, token counts, turns and quota change. a random installation id and a signing key let the server recognize repeat reports from the same install. your private key, prompts, code, file names and credentials stay on your machine.

## contribute your usage

```sh
npx -y quotanerf share enable
```

this runs a check right away and schedules another every 15 minutes on windows, macos or linux. the collector exits between checks. while sharing is on, it checks daily for signed updates. add `--updates off` during setup to skip them.

if you use claude code, setup wraps your status line and keeps your existing command. when quota readings are missing, the collector can open claude in safe mode to read `/usage`. it can grant persistent trust to a new, empty private folder it creates for this check. claude can use extra memory and run managed hooks. antigravity setup can also add a status line reader if you don't have a custom one.

| what you want to do | command |
| --- | --- |
| check each provider and the last upload | `npx -y quotanerf share status` |
| inspect past uploads | `npx -y quotanerf log` |
| pause sharing | `npx -y quotanerf share disable` |
| remove the collector and its hooks | `npx -y quotanerf uninstall` |

see the [cli guide](packages/cli/README.md) for provider setup and update settings.

## reading the charts

say the same workload used to take 2% of your quota and now takes 3%. that's 50% more quota for the same work. to make different sessions comparable, quotanerf estimates how much of a fixed coding workload fits in a full window and prices it at frozen api rates. the dollar figure is an estimate, not a bill. here's [the math](docs/methodology.md).

a report can show up in the count before there's anything to compare it with. comparisons need older and newer readings for the same plan, model, effort and quota window. two machines on one account can also spend the same quota, so two installs don't necessarily mean two independent subscriptions.

## run it locally

use node 24, pnpm 12.11.2 and go 1.22 or newer.

```sh
pnpm install --frozen-lockfile
pnpm dev:api
```

in another terminal, run `pnpm dev:web` and open [localhost:5173](http://localhost:5173). the api runs on port 8787 with sample data in memory. set `QUOTANERF_NO_SEED=1` for an empty database or `QUOTANERF_DB_PATH` to keep a local sqlite file between runs.

the [collector](packages/cli), [report schemas and estimates](packages/shared), [api](apps/api) and [dashboard](apps/web) live in this repo. see [contributing](CONTRIBUTING.md), [self-hosting](docs/self-hosting.md) and [reporting a security issue](SECURITY.md).

## license

[mit](LICENSE) for the project code. the mit license excludes the bundled fonts. adapter mono and neue haas unica are included with permission and remain subject to their respective licenses. see the [ibm](apps/web/public/fonts/ibm-ofl.txt) and [newsreader](apps/web/public/fonts/newsreader-ofl.txt) notices.
