# DM-JEPA 1.7: real terminal-context replay

Measured 2026-10-15 PDT / 2026-10-16 UTC. This is a **next diagnostic action**
pilot on private Under session incidents, not a root-cause oracle, Hunch command
benchmark, SWE-bench result, or overall coding-agent performance measurement.

**Decision: keep JEPA shadow-only.** Giving this pinned model prior task/tool
context did not establish an evaluation gain. A static-first hybrid helped a
few development cases but added no correct evaluation cases and made specific
choices on all three ambiguous controls. This does not establish that other
representations, candidate sets, or task-specific training cannot work.

## Frozen experiment

- 54 distinct captured incidents from 25 local sessions and five cwd groups.
  The extractor scanned recent bounded-size session files, capped each session
  at three incidents, and deduplicated identical normalized observations.
  This convenience sample is not a random sample of all failures or all hosts.
- An independent labeling agent reviewed redacted excerpts, without model
  predictions. Labels were frozen before inference: 51 scored incidents in 29
  families, plus three ambiguous cases retained as separate controls. Forty-eight
  labels used direct error evidence, three used later tool corroboration.
  There was no second human adjudication or confirmation that each action fixed
  the original task. These are labels for the next diagnostic step.
- One entire cwd group supplies 15 evaluation incidents; the other four supply
  36 development incidents. The investigator had already seen redacted
  observations before reserving that group. This is not a pristine unseen test
  set, and cwd groups are not proof of complete project/family independence.
- Eleven fixed actions, three input presentations, and three cyclic candidate
  orders: **486 calls, not 486 independent test cases**. All calls completed;
  no errors or truncation. No prompt, threshold or rule selection used model
  outcomes. Every arm is retained in the aggregate result.
- Output-only uses tool, arguments, exit status and output. Context adds the
  earlier user goal, cwd, and up to three causal-ancestor tool excerpts. The
  decision card puts the current failure first and adds general shell/tool
  knowledge. All inputs are bounded excerpts, not entire transcripts.
- Later recovery evidence is kept in a separate labeling-only field and never
  sent to the model. Reasoning blocks were not extracted. Credentials and
  identifying endpoint/device details were redacted. Raw logs, private corpus,
  source mappings and predictions remain outside the public payload.

## Results

All three candidate orders produced identical choices within each presentation.
Counts below are correct next-action labels, not successful repairs.

| Input presentation | Development JEPA / 36 | Development hybrid / 36 | Evaluation JEPA / 15 | Evaluation hybrid / 15 |
|---|---:|---:|---:|---:|
| Current output only | 9 | 22 | 3 | 14 |
| Prior context + output | 7 | 19 | 2 | 14 |
| Failure-first decision card + knowledge | 8 | 21 | 3 | 14 |
| Static action baseline | 18 | 18 | 14 | 14 |

The baseline is a small handcrafted **next-action** matcher co-developed after
reading observations, before independent labels and model predictions. It is
not the shipping Danger classifier. The hypothetical hybrid keeps its concrete
actions and uses JEPA only where it says `collect_evidence`; this hybrid is not
deployed. Its apparent development gains are not a held-out improvement claim.

On evaluation incidents, adding context changed one wrong JEPA choice to right
and two right choices to wrong. The decision card changed no correctness labels
relative to output-only. On each of the three ambiguity controls, the model
chose a more specific action instead of asking for evidence, in every arm. That
is a reason not to automatically replace an unknown diagnosis with its ranking.
Scores are not calibrated confidence or permission to execute a command.

Aggregating all 51 scored incidents gives static **32/51**, JEPA **12/51, 9/51,
11/51**, and hypothetical hybrid **36/51, 33/51, 35/51**, respectively. Do not
present these pooled development/evaluation counts as independent validation.
Per-family macro scores, paired changes, all orders and error denominators are
in [the aggregate JSON](result-2026-10-15.json).

## Runtime and provenance

Pinned `DangerLabs/dm-jepa-1.7` revision
`9f2f6f85a2923c0f2307cc966b7ead36723e96dc`, weights SHA-256
`2b17a23738026803ce199b860989a80fa43f9f567c06f947d80b2524b5e9987d`.
Strict artifact verification and strict state-dict load; FP32, six refinement
steps, no null option, no early exit, no DFlash-only shortcut. Torch 2.14.1 on
MPS, four CPU threads, shared remote Mac. No production inference service or
installed Under runtime was changed.

The research runner allowed 2,048 state tokens instead of the production
sidecar's unchanged 512-token default. Maximum observed state length was 1,960;
no hidden truncation. This experiment therefore does not certify those larger
packets for the current 512-token sidecar configuration.

| Presentation | Warm scoring median | p95 | Median state tokens |
|---|---:|---:|---:|
| Output only | 359 ms | 757 ms | 307 |
| Context | 663 ms | 1,292 ms | 733 |
| Decision card | 725 ms | 1,323 ms | 825 |

Model load was 23.2 seconds and the first inference 2.52 seconds, reported
separately. These are batch scoring times including tokenization and device
synchronization, excluding SSH, HTTP and CLI startup. The host was shared;
this is not a latency guarantee or a controlled energy/memory comparison.

Frozen label hash:
`0185354cb1b4141a72126ef09da211f911fe2cecaf90bdcd5db92e74162e486d`.
Frozen packet hash:
`160b75d16c48004643977d10e0c8fd79811104c0354226f38a56d2fff3e2e126`.
Source and result hashes are included in the aggregate, without raw content.

## Reproduction and next experiment

In the private development checkout, `extract.mjs` extracts causal observations,
`prepare.mjs` builds the frozen ablations, `run.py` scores them with the sibling
`sidecar.py`, and `analyze.mjs` validates hashes, completeness, model contract and
all denominators. Eight unit tests cover redaction, causal leakage, immutable
labels, incomplete results, errors, paired comparisons and ambiguous controls.
Do not regenerate inputs underneath a running or frozen experiment.

The public release materials contain only this report and the aggregate, not
the private session data. Consequently outsiders cannot reproduce these exact
scores from the public package alone. An independently releasable corpus is
required before using this as public benchmark evidence.

The next useful experiment is a fresh, separately labeled split with a narrower
set of incident-specific candidate actions, rather than another claim from
this now-inspected evaluation group. Compare it with the same static baseline,
measure mistaken confident choices as well as accuracy, and retain unknowns.
Test whether compact evidence selection helps before expanding context further.
Any rule/prompt learned from this pilot must be evaluated on new incidents.
