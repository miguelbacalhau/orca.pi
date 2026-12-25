# Where to trim the Orca test suite

## Cleanup on main · 25 December 2026

The cleanup started from `110263d`, four commits after the audit. It removed **408 lines net** while strengthening three checks that missed defects. All changes to the suite are under `tests/`.

| Measurement | Before | After |
|---|---:|---:|
| Test files collected | 197 | 195 |
| Vitest cases passed | 3,148 | 3,134 |
| Failed or skipped | 0 | 0 |
| TypeScript lines under `tests/`, including helpers | 90,175 | 89,767 |
| Full suite wall time | 80.68 s | 82.31 s |
| One-minute load, start → finish | 3.48 → 11.11 | 2.19 → 13.97 |
| Summed time of fifth-review cases | 5.99 s | 4.01 s |

**The benefit is clearer coverage.** The full run took 1.63 seconds longer in the second measurement. One run each under different loads cannot establish a speed change. The fifth-review group now runs one fewer build. The [clean final review](../tests/workflows/orca/loop.test.ts#L5343) is covered by the existing recovery test, alongside separate [low and blocking findings](../tests/workflows/orca/loop.test.ts#L2789).

The 14 fewer runtime cases break down as follows.

- Five type and factory cases moved to [mode](../tests/core/modal/color.types.ts), [subagent](../tests/core/subagents/api.types.ts) and [workflow](../tests/core/workflow/contracts.types.ts) typecheck fixtures. The existing runner tests exercise workflow execution and ordering.
- Two standalone checks joined the rules startup and research request cases. The dismissed-agent test now observes whether a released entry still sends notifications.
- Three duplicate or overlapping prompt cases were consolidated. Three whole-source scans gave way to [checks of the shipped prompts](../tests/workflows/orca/index.test.ts#L542). Comments and arbitrary TypeScript strings are outside this check.
- Two passing fifth-review scenarios now share one build. The loop tests also share [interruption and ad-hoc phase setup](../tests/workflows/orca/loop.test.ts#L435), and several command tests share [the same objective setup](../tests/workflows/orca/index.test.ts#L1548).

Typecheck, Biome and Vitest passed. In a separate copy, the revised tests rejected missing rules outside Git, a retained dismissed agent, a research schema missing `approaches`, and an obsolete `/obj loop` instruction. They accepted a harmless tool reorder and a rewrapped prompt. TypeScript also caught deliberately invalid examples in all three fixtures.

## Original audit · main at `c465529`

The figures and recommendations below describe the earlier snapshot. Links point to the corresponding checks in the updated worktree.

**The tests are getting longer. The number of cases is roughly in proportion to the code.** Since September, the number of test declarations per 1,000 source lines went from 35.5 to 34.7. The average declaration now accounts for 31.7 lines of test file, up from 26.7. That includes shared setup and comments. The clearest opportunities are repeated setup, brittle checks of wording and a few tests that can pass when the behavior disappears.

I would keep the regression scenarios, remove four standalone runtime cases in a first pass, and measure the expensive workflow tests separately. There is little evidence for a suite-wide percentage cut.

## What grew

| Snapshot | Source lines | Test file lines | Test support lines | All test lines per source line | Test declarations |
|---|---:|---:|---:|---:|---:|
| Sep 30 · `34077bf` | 28,543 | 27,068 | 1,242 | 0.99 | 1,012 |
| Oct 7 · `bc7c3aa` | 31,448 | 31,258 | 1,390 | 1.04 | 1,173 |
| Nov 11 · `e61cf89` | 38,798 | 35,723 | 1,779 | 0.97 | 1,312 |
| Dec 13 · `458b21d` | 36,935 | 33,850 | 1,324 | 0.95 | 1,260 |
| Dec 20 · `c0bde52` | 46,052 | 48,310 | 2,013 | 1.09 | 1,620 |
| Dec 25 · `c465529` | 77,806 | 85,661 | 3,751 | 1.15 | 2,703 |

Source grew **173%**, test declarations **167%**, and all test lines **216%**. The increase in the ratio came in December. Orca workflows account for 35,075 of the 61,102 added test lines since September (57%). The largest file, [loop.test.ts](../tests/workflows/orca/loop.test.ts), grew from 811 lines on November 11 to 10,409 today.

Counts cover TypeScript under `src/` and `tests/` in each Git snapshot, including blanks and comments. Support covers files outside `*.test.ts` under `tests/`. I counted each written test declaration once before Vitest expands tables and loops. Vitest ran 3,130 cases. Comparing the 2,703 callback bodies found no exact duplicates. Similar setup and overlapping behavior still need review.

## Which tests give false confidence?

I changed production code in disposable copies and ran the relevant tests. In these three examples the original checks stayed green. I then tried the proposed assertions. Each caught its injected failure and passed on the original code. These were targeted experiments, so they do not estimate the fraction of weak tests across the suite.

| Test | What still passed | What to change |
|---|---|---|
| [Rules outside Git](../tests/core/rules/index.test.ts#L317) | All 15 rules wiring cases passed when I skipped rule loading after Git lookup failed. `undefined` satisfies `.not.toBe("base")`. | Assert that the prompt contains the fixture text `Always rule.`. Fold the no-notice check at line 145 into the stronger adjacent prompt test. |
| [Dismissed agent](../tests/core/subagents/live.test.ts#L219) | All 11 cases in this file passed when dismissed entries stayed in memory indefinitely. Listings already hide them, and [retainLiveAgent](../src/core/subagents/live.ts#L201) returns a function even for a missing ID. | After release, flush the fake timer, subscribe, touch the old ID and advance one notification interval. A retained entry still emits a change. Assert silence. |
| [Research schema](../tests/workflows/orca/objective-research.test.ts#L82) | Both selected tests passed when I removed `approaches` from the schema sent to the agent. The standalone check inspects the exported schema. The agent stub always returns the complete example. | Fold this into the existing request test. Use TypeBox `Check` on `request.schema` to accept the complete example and reject the same example without `approaches`. |

A useful control was [the terminal marker test](../tests/core/subagents/view.test.ts#L293). It has a single negative assertion. Removing the OSC 133 cleanup made it fail. Keep it.

## What can go with little risk?

- **Three runtime cases belong in typecheck.** [Mode colors](../tests/core/modal/color.types.ts) reads back the two literals the test itself assigned. [Workflow typing](../tests/core/workflow/contracts.types.ts) and [spawnAgent typing](../tests/core/subagents/api.types.ts) confirm that locally declared functions are functions. Preserve the `@ts-expect-error` and `expectTypeOf` checks in ordinary TypeScript fixtures included by [tsconfig.json](../tsconfig.json). Keep the calls in uninvoked functions. The compiler checks them during `bun run typecheck`.
- **One standalone schema case can be folded into the request test** as described above. Together with the three typing cases, this removes four Vitest cases. Merging the rules startup pair would remove a fifth.
- **Two brittle checks can be made precise.** Swapping `grep` and `find` broke both [drafter cases](../tests/agents/drafters.test.ts#L6). Replacing a newline with a space broke [web research](../tests/agents/web-research.test.ts#L20). Comparing sorted grant lists and normalizing whitespace made all three pass. Keep the explicit tool allowlist and extension restriction. Rename the drafter test to describe the grants it checks. An allowlist containing `bash` cannot establish that files are impossible to edit.
- **Review prompt wording in one pass.** [Eight cases](../tests/workflows/orca/prompts.test.ts#L190) span 118 lines and contain 32 `expect` calls about static prompts. Keep critical instructions such as the branch restriction. Trim duplicate phrasing where a behavior test already exercises the rule. In [tool registration](../tests/workflows/orca/index.test.ts#L542), keep schema validation and the comparison of documented tool names with registered tools. The 13 prose fragments and a hard-coded line break are much more sensitive to editing.
- **Retire or narrow the three [old-name scans](../tests/workflows/orca/index.test.ts#L590).** Each walks the full source tree, including comments. [Command dispatch](../tests/workflows/orca/index.test.ts#L370) and the registration test already exercise part of that contract. Keep a focused check for stale names in shipped prompts and help where those other tests do not reach. Retain the broad scan only if banning historical names in comments is intentional.

## Where to save time

Both full runs passed all **3,130 cases**. The four proposed cuts cost less than **4 ms combined** per run in the test bodies. Their value is clarity. Even the 1,957 cases under 10 ms in the second run together accounted for only 0.26% of measured case time.

| Area | Cases | Share of summed time, run 1 | Run 2 |
|---|---:|---:|---:|
| Orca workflow, all files | 1,147 | 84.5% | 90.0% |
| ↳ Loop | 297 | 47.7% | 54.4% |
| ↳ Objective spike | 43 | 4.8% | 7.9% |
| ↳ Commands and tools (`index`) | 59 | 6.3% | 5.5% |
| Core | 1,515 | 9.0% | 6.4% |
| Real Pi RPC | 11 | 4.7% | 2.4% |

Shares use the sum of Vitest case durations across parallel workers, including waits. The indented rows are part of Orca. File loading and worker startup are outside those sums. Wall time was **96.8 s** and **107.5 s** on macOS with Node 26.15.1 and Vitest 4.1.11. I ran `bun run test --reporter=json` against an isolated Git archive using the installed dependencies and combined the shards by file. One-minute load averages went from 31.31 to 25.90 and 13.29 to 29.85. The first run overlapped a sandboxed attempt that blocked `ps`, which I stopped and excluded. Treat these numbers as a guide to where time goes. The [360-second CI budget](../.github/workflows/ci.yml) covers typecheck, lint and tests on a different machine.

**Try merging two build scenarios.** The [three fifth-review cases](../tests/workflows/orca/loop.test.ts#L2789) all simulate four repairs before the final review. The clean and low-severity variants both check that P1 finishes after four repairs without escalation. Move the review count and finding-ID prompt assertion into the low-severity case. Preserve the clean versus low distinction in a cheaper test of the [review decision](../src/workflows/orca/pipeline.ts#L1212) if that logic is separated. Keep the still-blocking scenario. The clean variant alone cost 1.9–2.0 seconds of summed test time. That is an upper bound on the work avoided, with no guaranteed wall-clock saving.

**Reduce setup where it obscures the scenario.** The loop helper [creates a worktree, writes an objective and installs a plan](../tests/workflows/orca/loop.test.ts#L321). Of 232 loop declarations, 186 directly contain `await setup(`. Share the [repeated interruption setup](../tests/workflows/orca/loop.test.ts#L435). Extract the repeated “Add notes” input and the [command test’s repeated objective and decision setup](../tests/workflows/orca/index.test.ts#L1548). These changes mostly save maintenance. To save execution time, use the existing pattern of [direct policy tests](../tests/workflows/orca/loop.test.ts#L706) for additional decision combinations.

**Protect the expensive cases that exercise different failures.** The [nine interruptions while setting a phase aside](../tests/workflows/orca/loop.test.ts#L4869) cover different points in Git and journal writes. Each checks that work survives and agents do not run twice. Likewise, keep real RPC shutdown, ownership and recovery tests. Keep [extension wiring order](../tests/index.test.ts) and [saved record validation](../tests/workflows/orca/objective-store.test.ts#L719) because order and shape are part of those contracts.

For the first cleanup, run typecheck and the affected files, repeat the three defect probes, then time the full suite at comparable load. Judge the change by the regressions it still catches and the time it saves. A lower case count alone would miss both.
