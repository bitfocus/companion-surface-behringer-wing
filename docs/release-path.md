# Release path: from this repo to "installable in Companion"

Written 2026-12-05. Question: what does it take to get `companion-surface-behringer-wing` listed and installable in
Companion, once the outstanding console checks are done? Sources are cited inline: a URL, `file:line` in this repo,
or `module:` for `../companion-module-behringer-wing`.

## 1. The ordered checklist

Steps marked **(person)** need Janik: an account, a decision, a console or a human contact. The rest is repo work.

1. **Console checks that block the release** (§4): C1 including repeated presses, C3, and C2/Q1 (or decide to ship
   without native mode). Fold the results into the code and HELP.md.
2. **Decide the scope of the first release (person).** Full and Rack support (C10, C12) can't be checked on the
   Compact. Either ship them marked "unverified", or limit `products`. Decide whether the first version is a
   prerelease (§3.5).
3. **Fix the repo gaps** (§3, the table). The ones CI fails on are: `@companion-module/tools` below 2.8.0, and the
   tag/version mismatch. Also fix `engines.node`, the test job in CI and the stale README and research §3.
4. **Run the CI checks locally**: `yarn typecheck`, `yarn lint`, `yarn test`, `yarn companion-surface-check`,
   `yarn package`. Import the `.tgz` into Companion 5.1+ through the Modules page and try it on the Compact
   (https://companion.free/for-developers/module-development/module-lifecycle/module-packaging).
5. **Request the repository (person).** Log in to https://developer.bitfocus.io/ with GitHub, then use
   "Create Module Repository". Ask for `companion-surface-behringer-wing`
   (https://companion.free/for-developers/module-development/module-lifecycle/releasing-your-module). Janik has push
   (not admin) on `bitfocus/companion-module-behringer-wing` (GitHub API `permissions`), so he can't create the repo
   himself. Bitfocus creates an empty repo; `bitfocus/companion-surface-skaarhoj-rawpanel` is an example, created
   empty on 2026-11-20.
6. **Push the existing history** to the new repo (`git remote add origin …`, push `main`). Check that both
   workflows run green on `main`: "Companion Module Checks" and "Node CI".
7. **Tag the release (person).** Set `package.json` `version`, commit, and create tag `v<version>` (GitHub release
   or pushed tag). The tag must equal `v` + the `package.json` version, or the portal build fails
   (`bitfocus/actions` `module-checks.yaml`, step "Collect info").
8. **Submit the version in the portal (person).** In "My Modules" (the docs say "My Connections"; that page is for
   connection modules), choose the surface, click "Submit Version", pick the tag, and tick "Is Prerelease" for a
   beta. The status becomes "Pending"
   (https://companion.free/for-developers/module-development/module-lifecycle/releasing-your-module).
9. **Review (wait, then person).** Volunteers review it and send feedback through the portal (same page). Fix the
   findings, tag again, and submit again.
10. **After approval**, Companion installs the surface on demand from the store. With base 1.4, only Companion
    5.1+ can run it (§2.4).
11. **Close the loop (person).** Comment on issue #19 with the release. Close or update draft PR #148 (the
    Satellite-based CC attempt in the module repo, authored by janikwitzig, open since 2025-10-26). Mention the
    surface in the Wing module's HELP.md, because the two compete for the OSC Subscription.

## 2. The release pipeline, step by step

### 2.1 Shared with connection modules

The surface docs send you to the connection docs for setup, packaging and releasing: "Surface and connection modules
share almost all of their setup" (https://companion.free/for-developers/surface-development/home, "Shared setup").
The steps that apply:

| Step         | What                                                                                                                                                                        | Source                                                                                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repo         | Request a repository in the Bitfocus Developer Portal, giving the name. Push the code before releasing                                                                      | https://companion.free/for-developers/module-development/module-lifecycle/releasing-your-module                                                          |
| Naming       | Connection modules use `companion-module-<manufacturer>-<product>`. Surfaces use `companion-surface-<…>`: CI accepts only these two prefixes and derives the type from them | https://companion.free/for-developers/module-development/module-development-101 ; `bitfocus/actions/.github/workflows/module-checks.yaml` "Collect info" |
| Version      | `package.json` `major.minor.patch`. The build copies it into the manifest                                                                                                   | releasing page, step 1–2                                                                                                                                 |
| Tag          | Git tag `v1.2.3`, through a GitHub release or a pushed tag                                                                                                                  | releasing page, step 3                                                                                                                                   |
| Submit       | Portal, select the module, "Submit Version", pick the tag, optional "Is Prerelease", then Submit. The status becomes "Pending"                                              | releasing page, step 4                                                                                                                                   |
| Review       | "Only versions submitted through the developer portal are reviewed." Volunteers do it, and feedback comes through the portal                                                | releasing page, "Review"                                                                                                                                 |
| Distribution | Modules are installed on demand from the API "since Companion 4.0"                                                                                                          | releasing page                                                                                                                                           |
| Semver       | Major = breaking/dropped device; minor = user-visible additions; patch = fixes, help, libs. Extra tags (e.g. a channel) are allowed                                         | https://companion.free/for-developers/git-workflows/versioning                                                                                           |
| Packaging    | The build writes `pkg/` and `<name>-<version>.tgz`. Load the `.tgz` on the Companion Modules page to test it as if from the store                                           | https://companion.free/for-developers/module-development/module-lifecycle/module-packaging                                                               |

### 2.2 What the portal build (CI) enforces

The portal and the repo workflow both run `bitfocus/actions/.github/workflows/module-checks.yaml@main`
(`.github/workflows/companion-module-checks.yaml:15`; the workflow has an `is-developer-portal` input). It checks:

- `runtime.type` is `node22` or `node26`.
- No `package-lock.json` (it must be yarn) and `yarn.lock` is present.
- The repo name starts with `companion-surface-`, and manifest `id` equals the name without the prefix.
- When building a tag, `package.json` `version` (with or without `v`) equals the tag.
- The manifest has no `your-module-name` and a non-empty `products`. `runtime.apiVersion` is `"0.0.0"` in source.
- `companion/HELP.md` exists.
- `@companion-module/tools` is **≥ 2.8.0** (on 2.x) or ≥ 3.1.0 (on 3.x). Below that, a repo build fails, and the
  portal forces the version up.
- `yarn run build`, then `yarn companion-surface-build --output=pkg [--prerelease]`.
- The built manifest uses surface API ≥ **1.2.0** (`@companion-surface/base`) on node ≥ 18.
- `node pkg/behringer-wing/main.js` loads.

### 2.3 What is specific to surfaces

- **Manifest** `"type": "surface"` and the surface-only `usbIds`
  (https://companion.free/for-developers/surface-development/surface-basics/overview). The schema
  (`node_modules/@companion-surface/base/assets/manifest.schema.json`) requires `type, id, name, shortname,
description, version, license, repository, bugs, maintainers, runtime{type,apiVersion,entrypoint}, products (≥1),
keywords, usbIds`. `runtime.type` is `node22|node26`. There is no `runtime.api` and no `manufacturer`. The
  connection manifest requires `runtime.api: nodejs-ipc`; that rule does not apply here.
- **Tools**: `companion-surface-build` and `companion-surface-check` (`@companion-module/tools` `package.json` "bin").
- **No official template**: "There is no template yet, as surface plugins vary a lot" (README of
  https://github.com/bitfocus/companion-surface-api). The base README links `bitfocus/companion-surface-template-ts`,
  which returns 404 (`node_modules/@companion-surface/base/README.md:31`; GitHub API). Precedent repos are the
  reference: `companion-surface-elgato-stream-deck` (network remote pattern), `-mackie-control` (network,
  community-maintained, v1.0.3), `-blackmagic-videohub-panel` (network, v1.0.1), `-yamaha-cc1` (community,
  prerelease v0.6.0), `-barco-eventcontroller` (community, first tag `v1.0.0-beta.1`).
- **The portal lists surfaces separately**: "Discover Surfaces" sits next to "Discover Connections"
  (https://developer.bitfocus.io/modules/companion-surface/discover). The releases API uses type `surface`. For
  example, `https://developer.bitfocus.io/api/v1/modules/surface/yamaha-cc1/releases` returns v0.6.0, prerelease,
  api 1.3.0. `…/surface/behringer-wing/releases` currently returns 404 "Module not found".
- **Review is not the same reviewer as for the Wing module.** The AI review workspace that reviewed the Wing
  module (https://github.com/digitaldrummerj/companion-module-review, `reviews/TRACKER.md`: behringer-wing v2.3.0 …
  v2.4.0-alpha.2) "only handle[s] connection modules". It drops `companion-surface` entries from the pending queue
  (`digitaldrummerj/bitfocus-companion-skills`, `plugins/companion-module-review/scripts/lib/ReviewState.ps1:899-904`;
  `plugins/companion-bitfocus-dashboard/SKILL.md:69`). Surface versions still enter the same portal "Pending Review"
  queue (same sources). No public source says who reviews surfaces. Open question Q-A.

### 2.4 Companion and API versions

- Surface modules arrived in Companion 4.3
  (https://companion.free/for-developers/surface-development/api-changes/).
- API 1.4 needs Companion 5.1+. It adds rotation deltas (`rotateById`), LEDs driven by a gauge, and layout
  validation (same page). This plugin uses `rotateById` (`src/surface.ts:149`), so it needs 1.4.
- The base README maps v4.3 → 1.2, v5.0 → 1.3 and v5.1 → 1.4 (`node_modules/@companion-surface/base/README.md:35-39`).
  The website says 1.3 → 4.3+. The two disagree about 1.3, which doesn't matter for us.
- Companion 5.1.0 was released 2026-10-11; the latest is 5.1.3 (2026-11-12) (`gh release list --repo bitfocus/companion`).
- This repo targets `@companion-surface/base ^1.4.1` (`package.json:29`, installed 1.4.1, also npm `latest`), and
  HELP.md says "Needs Companion 5.1 or later" (`companion/HELP.md:6`). Consistent.
- Not confirmed: whether the store hides a 1.4 surface from Companion 5.0 users, or offers it and fails. Open
  question Q-C.

## 3. Gap list against each requirement

Checked on 2026-12-05. `yarn typecheck`, `yarn lint`, `prettier --check`, `yarn test` (7 files, 65 tests) and
`yarn companion-surface-check` all pass locally. So the gaps below are about the release process, not the build.

| #   | Requirement                                      | State in this repo                                                                                                                                                                                                                                                       | Gap / action                                                                                                                                                                                                                                                                                                                                                                                 | Blocks                                                |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| G1  | Repo `bitfocus/companion-surface-behringer-wing` | No remote. GitHub returns 404. `package.json:22` and `companion/manifest.json` already point at it                                                                                                                                                                       | Request it in the portal (step 5)                                                                                                                                                                                                                                                                                                                                                            | **yes**                                               |
| G2  | `@companion-module/tools` ≥ 2.8.0                | `^2.5.0` (`package.json:34`), locked at **2.7.1** (`yarn.lock:8-10`)                                                                                                                                                                                                     | Bump to `^2.9.1` (2.x hotfix tag) or 3.x (`latest` 3.2.1, needs eslint ≥ 9.39.3, prettier ≥ 3.8.1, typescript-eslint ≥ 8.56.1, node ^22.22). `blackmagic-videohub-panel` uses `^2.8.0`                                                                                                                                                                                                       | **yes** (repo CI fails; the portal would force it up) |
| G3  | Tag = `package.json` version                     | `version` is `1.0.1` (`package.json:3`). Nothing was ever released; the `.tgz` in the root is a local build                                                                                                                                                              | Choose the first version (G11), then tag `v<that>`                                                                                                                                                                                                                                                                                                                                           | **yes**                                               |
| G4  | Manifest `id` = repo name without the prefix     | `behringer-wing`                                                                                                                                                                                                                                                         | none                                                                                                                                                                                                                                                                                                                                                                                         | –                                                     |
| G5  | Manifest required fields / schema                | All present. `usbIds: []` (fine for a network surface; videohub-panel and mackie-control do the same). `version` and `apiVersion` are `0.0.0`                                                                                                                            | Optional: `shortname` "behringer-wing" becomes the default label, so "WING" is friendlier. `keywords` repeat the manufacturer and product, which the connection manifest docs advise against (https://companion.free/for-developers/module-development/module-setup/manifest.json). `name` "Behringer Wing" could say "WING Custom Controls" so it isn't confused with the connection module | no                                                    |
| G6  | License                                          | MIT in `package.json`, manifest and `LICENSE`. `LICENSE` says "Copyright (c) 2022 Bitfocus AS", which is the template default used across bitfocus repos                                                                                                                 | none (optionally add your name)                                                                                                                                                                                                                                                                                                                                                              | no                                                    |
| G7  | `companion/HELP.md`                              | Present and current                                                                                                                                                                                                                                                      | Re-check after the console results (§4)                                                                                                                                                                                                                                                                                                                                                      | no                                                    |
| G8  | Node engines                                     | `engines.node ^22.14` (`package.json:25`), but `@companion-surface/base` 1.4.1 needs `^22.21 \|\| ^26.5` (npm)                                                                                                                                                           | Raise it to `^22.21`                                                                                                                                                                                                                                                                                                                                                                         | no                                                    |
| G9  | CI                                               | Both workflows exist (`.github/workflows/companion-module-checks.yaml`, `node.yaml`). The test job is commented out (`node.yaml:53-72`)                                                                                                                                  | Enable the test job (`yarn test`, about 15 s)                                                                                                                                                                                                                                                                                                                                                | no (reviewers like it)                                |
| G10 | Docs in the repo                                 | README tells you to set "Banks to use: `U1, D1`" (`README.md:27`), but the field is "Layers to use" with `U, D` (`src/config.ts:43`). Research §3 describes the old attempt (`src/instance.ts`, `src/server/*`), which is gone                                           | Fix README:27. Mark research §3 as historical, or trim it                                                                                                                                                                                                                                                                                                                                    | no                                                    |
| G11 | Version / prerelease                             | Nothing is released yet. The first community surfaces started as a prerelease (barco `v1.0.0-beta.1`, yamaha-cc1 0.x prerelease)                                                                                                                                         | Recommended: `1.0.0-beta.1` with "Is Prerelease" while Full and Rack are unverified, then `1.0.0`                                                                                                                                                                                                                                                                                            | decision                                              |
| G12 | Maintainers                                      | Janik Witzig with email                                                                                                                                                                                                                                                  | Optional: add `"github": "janikwitzig"` (the schema allows it)                                                                                                                                                                                                                                                                                                                               | no                                                    |
| G13 | Lockfile / package manager                       | `yarn.lock` committed. `package-lock.json` exists locally but is gitignored, so CI won't see it                                                                                                                                                                          | Delete the local `package-lock.json` to avoid confusion                                                                                                                                                                                                                                                                                                                                      | no                                                    |
| G14 | Root clutter                                     | `behringer-wing-1.0.1.tgz`, `pkg/`, `dist/`, `.DS_Store` are gitignored                                                                                                                                                                                                  | none                                                                                                                                                                                                                                                                                                                                                                                         | no                                                    |
| G15 | Emulator dependency                              | The Wing module Emulator's CC support (#314) is merged (`gh pr view 314`: MERGED). This plugin's tests use their own fake (`src/__tests__/fake-wing.ts`), so the release doesn't depend on the Emulator (`module:docs/adr/0003-emulator-serves-surface-plugin-tests.md`) | none                                                                                                                                                                                                                                                                                                                                                                                         | no                                                    |

## 4. The console checks: what blocks and what can follow

Source of the checks: `docs/research-custom-control-surface.md` §5 (lines 361-393). The handoff lists C1–C4, C10,
C2/Q1 and C12 as open (`module:.scratch/handoff-2026-12-03.md:62,92`). Only a WING Compact is available
(`docs/research-custom-control-surface.md:361`).

### Must do before release

**C1: press over OSC, and repeated presses.**
The default event source is the OSC Subscription (`src/config.ts:27`). Every button press depends on `…/bu/val`
127 → 0 in `MIDICCP`. The only evidence so far is one Compact bank, U1, from issue #19 (research:33-37).

Add one step to C1: press the same button **three times**, then Get `…/bu/val`. The claim writes `val` = 127 once
(`src/ownership/claims.ts`). If the console stores the release value (0), later presses may send 0 → 0, and the
decoder would see no press (`src/events/decoder.ts:16-17`). This is also the "did the press change the stored
value?" half of C4.

If C1 comes out differently:

- Another path or value: change `parseValPath` (`src/wing/banks.ts`) and the decoder.
- No event at all: the design fails; release is off.
- Stored `val` drops to 0: re-write `val` after each release in `src/ownership/claims.ts` / `src/ownership/ownership.ts`, or use a mode
  that keeps it.

**C3: Compact bank → physical button, and `cscmode` views.**
The Compact is the maintainer's console. Two assumptions decide its grid and its page following:

- U1/U2 are the left set and U3/U4 the right set (`src/wing/compact.ts:5-18`).
- `cscmode` USER/DCA/MAIN selects U/D/MM (`src/wing/banks.ts:72-86`).

If C3 comes out differently:

- Other button positions: change `compactPhysicalPosition` (`src/wing/compact.ts:42-46`), which is a one-place
  change by design (compact.ts:17).
- `cscmode` doesn't switch the banks (for example, `dcacc` drives them instead): change `COMPACT_VIEWS` and
  `compactViewForMode` (`src/wing/banks.ts:82-103`), the view polling (`src/console.ts:203-207`), the `views`
  config text (`src/config.ts:43-47`), HELP.md:12-15 and the "assumption" bullet in HELP.md:29-30.

**C2/Q1: native TCP events alongside the Wing module.**
Most WING owners who want this also run the Wing module, which holds `/*S` (research:38-42). Without C2 the only
reliable mode is "turn off the Wing module".

You can skip C2 for the release only by either removing the `native` choice from `src/config.ts:68-78`, or keeping
it labelled "experimental" as now (`src/config.ts:73,77`; HELP.md:49-50). A reviewer may question shipping an
unverified mode that writes to the console.

If C2 comes out differently:

- Works: drop "experimental" from config and HELP, and consider making it the default (`src/config.ts:27`).
- Events arrive in another form: fix `src/events/native/` (the assumptions are listed in
  `src/events/native/index.ts:9-43`).
- No events without a subscription: remove the native source, and keep the HELP note that the modes are exclusive.

### Can follow later (ship with them marked unverified, or in a prerelease)

**C10: Full/Rack encoders** (needs a Full or Rack, not the Compact).
Encoders are read as an absolute `val` and parked at 64 (`src/events/decoder.ts:4-6,18-20`). HELP already says
"unverified on hardware" (`companion/HELP.md:54`).

If it comes out differently:

- `val` is relative: drop the re-centring and treat the value as a delta in `decoder.ts`.
- A Set of `val` doesn't move the counter: re-centring fails, and turns stop at 0 or 127. Then rework the
  `onRecentre` logic.

You can't test it here. Ask a #19 participant (open question Q-D), or keep Full and Rack in a prerelease.

**C12: Rack model string.**
`parseModel` treats anything containing "rack" as the Rack, and anything unknown as the Full console
(`src/wing/info.ts:39-50`). The Rack and the Full console share the `/$ctl/user/1..16` tree
(research:113-114). A wrong guess mostly changes the product name, not the controls.

If it comes out differently: add the string in `parseModel`. Low risk, so it can follow later.

**C4 (toggle half).** `MIDICCT` is not used: the plugin claims `MIDICCP` only (`src/claims.ts:7`). Toggle
matters only for a future latch feature. The "stored val" half of C4 belongs to C1 above.

**C5–C9, C11** (colour index, LED, label prefix, snapshot event, non-visible layer, `bd`/`gpio` on Full): the code
already works around each one:

- Colour is written as ascii (`src/console.ts:318`, `src/wing/palette.ts:5`).
- Claims are checked again every 10 s (`src/console.ts:24`).

Two of them are worth doing when the console is out anyway:

- **C9**, because the plugin writes labels to non-visible layers. If the LCD doesn't refresh on a layer switch, it
  needs a rewrite on `sel` change.
- **C5**, for the palette RGB.

## 5. Steps that need a person

- **Portal account**: log in to https://developer.bitfocus.io/ with GitHub (releasing page).
- **Repo request**: "Create Module Repository" in the portal, name `companion-surface-behringer-wing`. Naming can
  be discussed in Slack `#module-development` (https://bfoc.us/ke7e9dqgaz, releasing page).
- **Console time**: run C1 (with repeats), C3 and C2 on the Compact at 192.168.1.10. Agents must not touch it.
- **Hardware you don't have**: a Full or Rack owner for C10 and C12 (for example from issue #19).
- **Tag and submit**: create the tag, submit in the portal and tick prerelease. Respond to review feedback.
- **Housekeeping**: comment on #19 and resolve draft PR #148 in the module repo.

## 6. Open questions

- **Q-A** Who reviews surface submissions, and is there a surface checklist? The public AI review workspace skips
  surfaces (§2.3). Ask in `#module-development`.
- **Q-B** Is the portal entry point for a surface "My Modules" (the portal sidebar) or "My Connections" (the
  docs)? Confirm when logged in.
- **Q-C** Does the store hide an API-1.4 surface from Companion < 5.1, or offer it and fail to load it?
- **Q-D** Who can run C10 and C12 on a Full or Rack, and is it acceptable to list `Behringer WING` and
  `Behringer WING Rack` in `products` before that?
- **Q-E** First version number: `1.0.0-beta.1` (recommended) versus the current local `1.0.1`.
- **Q-F** Keep or drop the experimental native mode in the first release if C2 isn't done (§4).
