export const meta = {
  name: 'overnight',
  description: 'Work a checklist unattended for hours: ask up front, checkpoint and verify every step from git, land the branch, never guess silently mid-run',
  whenToUse: 'A task with a genuinely well-defined, checkable end state -- not a vague or open-ended one. Requires a real test/build command; refuses to start without one. Pass --args \'{"task":"...","land":"merge|pr|none"}\' (a bare string is the task with land=merge).',
  requiresVerify: true,
  phases: [
    { title: 'Plan' },
    { title: 'Triage' },
    { title: 'Work' },
    { title: 'Land' },
  ],
}

// Schemas are plain JSON Schema literals -- same reason review.mjs/understand.mjs
// declare theirs inline: the script body cannot `import` a shared schema module
// and stay a single self-contained file.
const OVERNIGHT_PLAN = {
  type: 'object',
  properties: {
    endStateWellDefined: { type: 'boolean' },
    endStateNote: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          prompt: { type: 'string' },
          // Relative paths this step is allowed to touch. Named up front so the
          // digest can show what a step was supposed to change next to what it
          // actually changed.
          files: { type: 'array', items: { type: 'string' } },
          // A command that proves THIS step, when the run-level verify cannot
          // see its surface (a Kotlin step in a run whose gate is `swift build`).
          verify: { type: 'string' },
        },
        required: ['label', 'prompt'],
      },
    },
    preflightQuestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          why: { type: 'string' },
          defaultIfUnanswered: { type: 'string' },
        },
        required: ['q', 'why', 'defaultIfUnanswered'],
      },
    },
  },
  required: ['endStateWellDefined', 'steps', 'preflightQuestions'],
}

const STEP_RESULT = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    assumption: { type: 'string' },
    openQuestion: { type: 'string' },
  },
  required: ['summary', 'confidence'],
}

const failure = (error, partial = {}) => fail(error, { ...partial, error })

const task = (typeof args === 'string' ? args : args && args.task) || ''
if (!task.trim()) {
  log('under workflow overnight: no task given -- pass one via --args "<task description>" or --args \'{"task":"...","land":"merge"}\'')
  return failure('no task given')
}
const landMode = (args && typeof args === 'object' && args.land) || 'merge'
if (!['merge', 'pr', 'none'].includes(landMode)) {
  return failure(`unknown land mode '${landMode}' -- use merge, pr or none`)
}

log('under overnight is not magic. It only works as well as the task\'s own definition of done --')
log('a real test/build command every step is checked against. A vague goal ("make it better")')
log('produces hours of confidently-plausible, unverifiable work; give it a checkable end state.')

const verifyCommand = (typeof process !== 'undefined' && process.env.UNDER_WORKFLOW_VERIFY_COMMAND) || ''
if (!verifyCommand) {
  // Should be unreachable: the CLI's requiresVerify gate already refused to
  // start without this. Defensive only, in case this script is ever invoked
  // some other way that bypasses that gate.
  log('under overnight: no verify command was provided -- refusing to run unverified.')
  return failure('no verify command')
}

phase('Plan')
const plan = await agent(
  `Decompose this task into an ordered checklist of small, self-contained steps a fresh, memoryless
agent could each execute independently, one commit per step. Task:

${task}

Each step's "prompt" must be fully self-contained -- the agent executing it has NO memory of any
other step, only what you write here plus a short rolling summary of prior steps. Do not cap the
number of steps artificially; decompose to whatever granularity is genuinely small and independent.

Rules for every step (they exist because each has cost a real overnight run):
- The executing agent's cwd is the repo root of a dedicated git worktree on a dedicated branch.
  Write every path relative to the repo root. Never write an absolute path to any checkout.
- List the files the step may touch in "files" (relative paths). Name files and symbols; never quote
  line numbers -- they drift between planning and execution.
- Every step must be idempotent: it starts by checking whether its work already exists and fills
  only the gap, so a step that is re-run after a lost answer does no harm.
- The run-level verify command is: \`${verifyCommand}\`. If a step's deliverable cannot be checked by
  that command (a different language, a different build), give the step its own "verify" command
  that CAN check it in this environment. If no such command can exist here, leave that work out and
  say so in endStateNote -- an unverifiable step is not a step.
- Do not add a "final verification", "docs update the checklist" or "land the branch" step: the
  runner verifies every step itself and lands the branch at the end.

Separately: does this task have a real, checkable end state (tests that would pass, a build that
would succeed, a concrete deliverable) -- or is it vague/open-ended ("improve", "make better",
"explore")? Be honest even if it means saying no; this determines whether it is safe to leave
running unattended for hours. If genuinely ambiguous about scope, direction, or what "done" means,
list those as preflightQuestions with your own best-guess default for each, rather than silently
picking one.`,
  { schema: OVERNIGHT_PLAN, phase: 'Plan' },
)
if (!plan) return failure('planning failed -- no usable decomposition')
if (!plan.steps.length) return failure('planning produced zero steps')

phase('Triage')
const questions = [...plan.preflightQuestions]
if (!plan.endStateWellDefined) {
  questions.unshift({
    q: `The plan step doesn't think this task has a well-defined, checkable end state: "${
      plan.endStateNote || 'no reason given'
    }". Proceed anyway?`,
    why: 'Overnight mode is only trustworthy against a real, checkable definition of done -- without one, hours of confidently-wrong work look identical to hours of correct work.',
    defaultIfUnanswered: 'no -- stop and let a human re-scope the task',
  })
}

const answers = []
if (questions.length) {
  const isTTY = typeof process !== 'undefined' && process.stdin.isTTY && process.stdout.isTTY
  if (isTTY) {
    const readline = await import('node:readline/promises')
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    log(`${questions.length} question(s) before this runs unattended -- answer now, or Enter to accept the default:`)
    try {
      for (const q of questions) {
        const a = await rl.question(`  ${q.q}\n  (${q.why})\n  [default: ${q.defaultIfUnanswered}] > `)
        answers.push({ q: q.q, answer: a.trim() || q.defaultIfUnanswered, defaulted: !a.trim() })
      }
    } finally {
      rl.close()
    }
  } else {
    log(`${questions.length} preflight question(s), no TTY to ask -- accepting every default:`)
    for (const q of questions) {
      log(`  ${q.q} -> ${q.defaultIfUnanswered}`)
      answers.push({ q: q.q, answer: q.defaultIfUnanswered, defaulted: true })
    }
  }
}

if (!plan.endStateWellDefined && /^no\b/i.test(answers[0]?.answer || '')) {
  log("under overnight: stopping at the human's request -- re-scope the task with a checkable end state and try again.")
  return failure('no well-defined end state; run declined at triage', { plan })
}

const preamble = answers.length
  ? `Answers to preflight questions asked before this run started (treat as authoritative, do not re-litigate):\n${
      answers.map((a) => `- ${a.q}\n  -> ${a.answer}${a.defaulted ? ' (default, unanswered)' : ''}`).join('\n')
    }\n\n`
  : ''

phase('Work')

// ---- one shared worktree for the whole run; every step commits onto it ----
// Deterministic, not random: a `--resume` re-executes this whole script body
// from the top (only agent() calls are memoized), so the worktree/branch name
// must be derivable from the task text alone, or a resumed run would fork a
// second worktree instead of continuing the first one.
const { execFileSync, execSync } = await import('node:child_process')
const { mkdirSync, existsSync, appendFileSync } = await import('node:fs')
const { join } = await import('node:path')

const root = process.cwd()
const git = (gitArgs, cwd = root) => execFileSync('git', gitArgs, { cwd, encoding: 'utf8' }).trim()
const gitOk = (gitArgs, cwd = root) => {
  try {
    git(gitArgs, cwd)
    return true
  } catch {
    return false
  }
}

const slug = task.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task'
const branch = `overnight/${slug}`
const worktreeRoot = join(root, '.underclass', 'worktrees')
const worktreePath = join(worktreeRoot, `overnight-${slug}`)
// The branch the run forks from and lands on. Read from the root checkout at
// start; on a resume it is read again, and landing refuses if it moved.
const baseBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'])

if (!existsSync(worktreePath)) {
  mkdirSync(worktreeRoot, { recursive: true })
  const branchExists = git(['branch', '--list', branch]).length > 0
  if (branchExists) {
    git(['worktree', 'add', worktreePath, branch])
  } else {
    git(['worktree', 'add', '-b', branch, worktreePath, baseBranch])
  }
  log(`overnight: working on branch ${branch} at ${worktreePath} (from ${baseBranch}; land=${landMode})`)
} else {
  log(`overnight: resuming existing worktree at ${worktreePath} (branch ${branch}; land=${landMode})`)
}

const digestPath = `${worktreePath}.digest.jsonl`
const appendDigest = (entry) => {
  try {
    appendFileSync(digestPath, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, { mode: 0o600 })
  } catch {
    /* best effort -- a digest write failing must not fail the step it describes */
  }
}
appendDigest({ label: '(run)', status: 'start', base: baseBranch, branch, land: landMode, verify: verifyCommand, steps: plan.steps.map((s) => s.label) })

const runVerify = (command) => {
  try {
    execSync(command, { cwd: worktreePath, encoding: 'utf8', stdio: 'pipe' })
    return { ok: true, output: '', command }
  } catch (err) {
    const output = (err && (err.stdout || err.stderr || err.message)) || String(err)
    return { ok: false, output: String(output).slice(-4000), command }
  }
}

// Ground truth about a step comes from git, not from the agent's answer: an
// answer can be lost (the model call that would carry it fails after the work
// is committed) or be confidently wrong. Commits and the verify command cannot.
const headSha = () => (gitOk(['rev-parse', 'HEAD'], worktreePath) ? git(['rev-parse', 'HEAD'], worktreePath) : '')
const commitsSince = (sha) => {
  if (!sha) return 0
  try {
    return Number(git(['rev-list', '--count', `${sha}..HEAD`], worktreePath)) || 0
  } catch {
    return 0
  }
}
const filesSince = (sha) => {
  if (!sha) return []
  try {
    return git(['diff', '--name-only', `${sha}..HEAD`], worktreePath).split('\n').filter(Boolean)
  } catch {
    return []
  }
}
const dirty = () => {
  try {
    return git(['status', '--porcelain'], worktreePath) !== ''
  } catch {
    return false
  }
}

const results = []
let stopped = null
let lowConfidenceStreak = 0

for (const [i, step] of plan.steps.entries()) {
  const progress = results
    .map((r, idx) => `${idx + 1}. ${plan.steps[idx].label} -- ${r.summary}`)
    .join('\n')
  const stepVerify = (step.verify && step.verify.trim()) || verifyCommand
  const filesNote = step.files && step.files.length ? `\nFiles this step may touch (relative to the repo root): ${step.files.join(', ')}` : ''
  const basePrompt = `${preamble}Progress so far (${results.length}/${plan.steps.length} steps):\n${
    progress || '(nothing yet -- this is the first step)'
  }\n\nYour step (${i + 1}/${plan.steps.length}): ${step.label}\n\n${step.prompt}${filesNote}

Your cwd is the repo root of a git worktree on branch '${branch}'. Every path is relative to it.
Do not touch any other checkout of this repository. This step is verified with: \`${stepVerify}\`.
Start by checking whether the step's work already exists and do only what is missing.

You are running unattended -- nobody will see or answer a question. If something is genuinely
ambiguous in a way the plan could not have anticipated, pick the most conservative, reversible
interpretation, proceed, and report it via the openQuestion field rather than stopping. NEVER create
or switch git branches -- you are on a dedicated branch already; commit on it and nowhere else (a
live run once moved to its own branch and the whole report pointed at the wrong one).`

  const stepOpts = { label: step.label, phase: 'Work', schema: STEP_RESULT, worktree: { path: worktreePath, branch } }
  const startSha = headSha()
  let result
  let verify
  let commits = 0
  let recovered = false
  let replayed = false
  let checkpoint
  let verificationRetried = false

  // Run the same git+verification check after EVERY attempt, including repair.
  // Per-call metadata avoids a shared "last record" that races parallel agents.
  const attempt = async (prompt, opts) => {
    let outcome = await agentWithRecord(prompt, opts)
    checkpoint = outcome.replayed ? outcome.record.checkpoint?.head || outcome.record.committed : undefined
    if (checkpoint && !gitOk(['merge-base', '--is-ancestor', checkpoint, 'HEAD'], worktreePath)) {
      // The journal answer survived but its work did not. A cached result is
      // not evidence for a different/recreated checkout; execute this step.
      log(`  ↻ ${step.label}: cached checkpoint is absent from this worktree -- executing the step`)
      outcome = await agentWithRecord(prompt, { ...opts, replay: false })
      checkpoint = undefined
    }
    result = outcome.value
    replayed = outcome.replayed
    recovered = false
    verify = runVerify(stepVerify)
    commits = commitsSince(startSha)
    if (!result && commits > 0 && verify.ok && !dirty()) {
      recovered = true
      log(`  ⚠ ${step.label}: the agent's answer was lost, but ${commits} commit(s) landed and verification passes -- accepting the step from git`)
      result = {
        summary: `answer lost after ${commits} commit(s) landed; verification passed`,
        confidence: 'medium',
        openQuestion: 'the agent\'s answer for this step was lost -- review its commit(s) directly',
      }
    }
  }
  await attempt(basePrompt, stepOpts)
  // No blind retry of a failed mutating call: bash may have effects outside
  // git even when the tree is clean. Preserve the failure unless git proved it.

  // One retry against the failure output -- a separate process, so the only
  // way to carry the correction is to restate it in the prompt.
  if (result && !verify.ok) {
    verificationRetried = true
    log(`  ↻ ${step.label}: verification failed -- retrying once with the failure output`)
    await attempt(
      `${basePrompt}\n\nYour previous attempt at this step did not pass verification (\`${verify.command}\`):\n${verify.output}\n\nFix it.`,
      { ...stepOpts, replay: false },
    )
  }

  const files = filesSince(startSha)
  if (!result || !verify.ok) {
    appendDigest({
      label: step.label,
      status: 'failed',
      summary: result?.summary ?? 'agent call failed',
      commits,
      replayed,
      checkpoint,
      files,
      head: headSha(),
      verifyCommand: verify.command,
      verify: verify.ok ? 'passed' : `failed: ${verify.output}`,
    })
    const reason = !verify.ok ? `did not pass verification${verificationRetried ? ' after a retry' : ''}` : 'failed without a verified committed result'
    stopped = `step ${i + 1} (${step.label}) ${reason} -- worktree preserved at ${worktreePath} for review`
    log(`  ✗ ${stopped}`)
    break
  }

  // Confidence is derived, not self-reported: every step of a real 8-step run
  // reported "high" -- including two that wrote code the run could not compile.
  // A step that committed nothing, or needed a verify retry, is not high.
  // A replay is not a new commit. Its saved checkpoint must still be in HEAD,
  // and verification above must pass; a genuinely cached no-op remains low.
  const noWork = commits === 0 && !checkpoint && !dirty()
  const derived = noWork || result.confidence === 'low' ? 'low' : recovered || verificationRetried ? 'medium' : result.confidence || 'medium'
  const openQuestion = [result.openQuestion, noWork ? 'step produced no commit -- either it was a no-op or the work was not saved' : '']
    .filter(Boolean)
    .join('; ')

  appendDigest({
    label: step.label,
    status: 'done',
    summary: result.summary,
    confidence: derived,
    reportedConfidence: result.confidence,
    assumption: result.assumption,
    openQuestion,
    commits,
    replayed,
    checkpoint,
    files,
    plannedFiles: step.files ?? [],
    head: headSha(),
    verifyCommand: verify.command,
    verify: 'passed',
  })
  results.push({ ...result, confidence: derived, openQuestion })
  log(`  ✓ ${step.label} (${derived} confidence, ${commits} new commit(s)${checkpoint ? ', cached checkpoint verified' : ''})${openQuestion ? ' -- open question logged' : ''}`)

  lowConfidenceStreak = derived === 'low' || openQuestion ? lowConfidenceStreak + 1 : 0
  if (lowConfidenceStreak >= 3) {
    stopped = 'three low-confidence/open-question steps in a row -- stopping rather than compounding a bad assumption'
    log(`  ⚠ ${stopped}`)
    break
  }
}

// Ground truth, not bookkeeping: report the branch the worktree's HEAD is
// ACTUALLY on. A step's agent can `git checkout -b` despite the directive
// above (live-caught: a clean 14-step run whose report named a branch every
// real commit had left behind), and a report that names the wrong branch is
// worse than no report.
let actualBranch = branch
try {
  actualBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)
} catch {
  /* worktree gone or not a repo -- keep the intended name */
}
if (actualBranch !== branch) {
  log(`⚠ overnight: work ended up on branch '${actualBranch}', not the intended '${branch}' -- an agent switched branches mid-run`)
  appendDigest({ label: '(run)', status: 'done', summary: `branch drift: commits are on '${actualBranch}', not '${branch}'` })
}

// ---- Land: a finished run must not end as a branch nobody merges ----
// The two overnight runs that motivated this both completed their work; one
// was merged by hand a week later, the other never was and its code was
// copied out of the worktree by hand instead. The runner finishing the job
// costs a fast-forward.
phase('Land')
const landed = { mode: landMode, status: 'skipped', detail: '' }
const completed = !stopped && results.length === plan.steps.length
if (!completed) {
  landed.detail = stopped || 'run incomplete'
} else {
  // The run-level gate, even when steps used their own verify commands: a
  // Kotlin step's gradle check says nothing about whether the Swift build it
  // shares a tree with still passes.
  const finalGate = runVerify(verifyCommand)
  if (!finalGate.ok) {
    landed.status = 'blocked'
    landed.detail = `final verify (\`${verifyCommand}\`) failed on the finished branch: ${finalGate.output.slice(-800)}`
  } else if (landMode === 'none') {
    landed.detail = `land=none -- branch '${actualBranch}' left at ${worktreePath} for review`
  } else if (landMode === 'pr') {
    try {
      git(['push', '-u', 'origin', actualBranch])
      const url = execFileSync(
        'gh',
        ['pr', 'create', '--head', actualBranch, '--base', baseBranch, '--title', `overnight: ${task.slice(0, 60)}`, '--body', `Automated by \`under workflow overnight\`.\n\nTask:\n\n> ${task}\n\nDigest: ${digestPath}`],
        { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim()
      landed.status = 'pr'
      landed.detail = url
    } catch (err) {
      landed.status = 'blocked'
      landed.detail = `push/PR failed: ${err && err.message ? err.message.split('\n')[0] : String(err)} -- branch preserved`
    }
  } else {
    const rootBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
    const rootDirty = git(['status', '--porcelain', '--', '.', ':(exclude).underclass']) !== ''
    if (rootBranch !== baseBranch) {
      landed.status = 'blocked'
      landed.detail = `root checkout is on '${rootBranch}', not the base '${baseBranch}' the run forked from -- merge '${actualBranch}' by hand`
    } else if (rootDirty) {
      landed.status = 'blocked'
      landed.detail = `root working tree has uncommitted changes -- commit or stash them, then \`git merge ${actualBranch}\``
    } else if (gitOk(['merge', '--ff-only', actualBranch])) {
      landed.status = 'merged'
      landed.detail = `fast-forwarded '${baseBranch}' to ${git(['rev-parse', '--short', 'HEAD'])}`
    } else if (gitOk(['merge', '--no-ff', '-m', `Merge branch '${actualBranch}' (overnight: ${slug})`, actualBranch])) {
      landed.status = 'merged'
      landed.detail = `merged '${actualBranch}' into '${baseBranch}' at ${git(['rev-parse', '--short', 'HEAD'])}`
    } else {
      gitOk(['merge', '--abort'])
      landed.status = 'conflict'
      landed.detail = `'${actualBranch}' conflicts with '${baseBranch}' -- branch and worktree preserved; resolve with \`git merge ${actualBranch}\``
    }
    if (landed.status === 'merged') {
      landed.cleaned = gitOk(['worktree', 'remove', worktreePath]) && gitOk(['branch', '-d', actualBranch])
      if (!landed.cleaned) landed.detail += ' (worktree/branch could not be removed; clean up by hand)'
    }
  }
}
log(landed.status === 'merged' ? `  ⇒ ${landed.detail}` : `  ${landed.status}: ${landed.detail}`)
appendDigest({ label: '(land)', status: landed.status, summary: landed.detail, mode: landMode })

const report = {
  branch: actualBranch,
  intendedBranch: branch,
  base: baseBranch,
  worktree: worktreePath,
  digest: digestPath,
  completed: results.length,
  total: plan.steps.length,
  stopped,
  landed,
  endStateWellDefined: plan.endStateWellDefined,
}
const error = stopped || (!completed ? 'run incomplete' : ['blocked', 'conflict'].includes(landed.status) ? landed.detail : null)
return error ? fail(error, report) : report
