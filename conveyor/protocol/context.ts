/**
 * Project instructions: which file holds them, how much of it is read, and what main injects.
 *
 * Pure, and shared rather than main-only, for the same reason the transcript shape is: the export
 * renderer has to name the instructions file, the transcript records that name, and main reads the
 * file — three processes' worth of interest in one small rule, which is exactly the kind of thing
 * that drifts when it is written down twice.
 *
 * Nothing here touches the disk. Main resolves the candidates against the open folder and hands the
 * text in; this decides whether there is a system message at all and what it says.
 */

/**
 * The files that may hold project instructions, in the order they are tried.
 *
 * `SAMAI.md` first because it is this app's own convention, then `AGENTS.md` and `CLAUDE.md`, which
 * are the two names the wider tooling already uses — a repository that has either of those already
 * meant them as instructions for a coding agent, and this app should honour that rather than
 * requiring a second, app-specific copy.
 */
export const INSTRUCTIONS_CANDIDATES = ['SAMAI.md', 'AGENTS.md', 'CLAUDE.md'] as const

/**
 * The agent's own standing instruction, sent on every send regardless of the workspace.
 *
 * Separate from the project instructions because it is not one: this is how the agent is asked to
 * pace itself, and it holds in a folder that has never heard of this app. It earns its place in the
 * budget by paying for itself — a model that narrates its plan for four paragraphs before it emits
 * the call spends the output limit on prose, and a reply cut off at that limit is exactly the dead
 * turn the notice exists to report. Asking for the call early removes the cause rather than
 * announcing it.
 *
 * One line, and deliberately concrete: "two sentences or fewer" is a budget the model can count
 * against, where "be concise" is a preference it can agree with and then ignore.
 */
export const AGENT_SYSTEM_PROMPT =
  'Keep any narration between tool calls to two sentences or fewer, and emit the tool call early.'

/**
 * The one sentence that keeps the checklist honest while the work is happening.
 *
 * A plan is only worth reading if it says what is true now, and the model is the only thing that knows
 * a step is finished at the moment it finishes: it moves on to the next step's work in the same breath
 * as it stops working on the last one, so a plan updated afterwards is a plan that lags the run. The
 * same goes for a step that turned out not to be doable — an interrupted step is a fact the user needs
 * while the turn is still going, not after it has stopped.
 *
 * One line, and it says both halves: *when* to call it and *why then* — before starting the next step's
 * work. Ordering is the part that is easy to get wrong and easy to state.
 */
const PLAN_TIMING_CLAUSE =
  "Call set_plan immediately when a step transitions to done or interrupted, before beginning the next step's work."

/**
 * The narration clause: a named next action is a next action, so it may not end a turn.
 *
 * Live use found the model ending an answer on "I'll now run the tests" with no call behind it,
 * which leaves the user to send again for work the model had already decided to do — a turn that
 * reads as a stop while the plan still holds the step as pending. The clause closes the gap between
 * saying and doing in the same message, and its second sentence is what makes it actionable rather
 * than a mood.
 */
export const PLAN_NEXT_ACTION_CLAUSE =
  'Never end your turn on an announced next action: the narration and the tool call that performs it belong in the same message; if you name a step you are about to take, take it in this message.'

/**
 * The verification clause: a step is done when its effect stands, not when the model says so.
 *
 * A plan that marks a step done before its work exists is a checklist that lies to the user in the
 * other direction — it hides work still to do. The clause names the two places the effect can be
 * verified, the tree or the running app, so the claim is about evidence rather than confidence.
 */
export const PLAN_DONE_VERIFIED_CLAUSE =
  'Never mark a plan step done while its work remains; a step is done only when its effect is verified in the tree or in the running app.'

/**
 * The closing-marker clause: the one deliberate closing signal the protocol has, spelled exactly.
 *
 * D1's sentinel is only useful if the model knows it exists and when to emit it. The clause states
 * both halves the loop's rule relies on: the sentinel is the last non-empty line of the final message
 * and is emitted only when the work is genuinely complete, and a stop without it is continued
 * automatically — which is true of the markerless tier the loop now spends. One sentence, concrete
 * in the same way the other clauses are: the model can check its own last line against it.
 */
export const PLAN_CLOSING_MARKER_CLAUSE =
  'When the work is genuinely complete, end your final message with the line [[TURN-COMPLETE]]; emit that marker only when the work is genuinely complete, because a stop without it is continued automatically.'

/**
 * The whole plan discipline: the call-timing line with the narration, verification and closing-marker
 * clauses appended, composed so the standing instruction carries all four in one message.
 */
export const PLAN_DISCIPLINE_NOTE = `${PLAN_TIMING_CLAUSE} ${PLAN_NEXT_ACTION_CLAUSE} ${PLAN_DONE_VERIFIED_CLAUSE} ${PLAN_CLOSING_MARKER_CLAUSE}`

/**
 * The one extra line a Windows machine needs: what its terminal actually is.
 *
 * Live use found this the expensive way — most Windows sessions opened with a bash-ism (`&&`, `ls`,
 * `2>/dev/null`, `python3`), which fails before the model has any reason to suspect the shell rather
 * than the command, so it spent a step or two adapting to something it could have been told. The
 * terminal is not a guess: `shellFor` spawns `powershell.exe` on win32, so this line states a fact
 * about the machine rather than a preference about style.
 *
 * One line, and concrete in the same way the pacing line is: it names the shell and says the syntax
 * follows from it, where "be careful with the shell" is a caution the model can agree with and then
 * ignore.
 */
export const POWERSHELL_SHELL_NOTE =
  'On this machine the terminal is Windows PowerShell, so shell commands must use PowerShell syntax.'

/**
 * The second line a Windows machine needs: how to keep a literal literal.
 *
 * The shell line says what the terminal is; this one says what that costs a command carrying text.
 * A `"` inside a `"`-quoted argument, or a regex character handed to `Select-String`, is a quoting
 * question before it is a matching one, and getting it wrong fails the command for a reason that
 * reads like the model picked the wrong approach — so it spent a step adapting to something a line
 * could have stated. It names both halves concretely: quote the literal, and ask for a literal match
 * instead of letting the pattern language decide one.
 *
 * One line, and deliberately narrower than its neighbours: bounding a pipeline is
 * `COMMAND_BOUND_NOTE`'s job and never scripting an edit is `SURGICAL_EDIT_NOTE`'s, so this line
 * spends its characters on quoting alone rather than repeating a rule that already has an owner.
 */
export const POWERSHELL_QUOTING_NOTE =
  'Quote literal text explicitly: single-quote any argument containing quotes or regex characters, and use Select-String -SimpleMatch for literal matches; never nest unescaped quotes.'

/**
 * The one line about the shape of a shell command: bounded, observed, and never left to end on its own.
 *
 * A command that never exits turns a turn into a wait, and a pipeline that ends on `Select-Object -Last`
 * buffers everything before it prints a single line — the tool card stays silent for minutes and the
 * model cannot tell slow from hung. The line names mechanisms rather than a mood: a smoke budget, a
 * wait-for-tripwire on Windows, or a timeout wrapper anywhere, and progress streamed as it happens.
 *
 * One line, on every platform: the Windows mechanism is named because that is the shell this app
 * actually spawns there, and the timeout wrapper is the portable alternative, so the sentence is true
 * on either host without a second variant to keep in step.
 */
export const COMMAND_BOUND_NOTE =
  'Bound every shell command with a smoke budget, a PowerShell wait-for-tripwire (Start-Job + Wait-Job -Timeout), or a timeout wrapper; never end a pipeline with Select-Object -Last without a bound; stream progress.'

/**
 * The one line that keeps an edit surgical: swap the text, do not script it and do not rewrite the file.
 *
 * A model with a whole-file write and a shell reaches for both when asked for a one-line change — it
 * writes a patch script and runs it, or regenerates the file from what it read — and either way the
 * bytes it never looked at are at risk. The tool makes the surgical edit the cheap one, and this line
 * says it is the expected one. It names the tool because the model has to pick it, and it states the
 * two refusals together because they are the same mistake made two ways.
 *
 * One line, on every platform, of the same shape as the notes above it: a positive instruction and the
 * two things not to do.
 */
export const SURGICAL_EDIT_NOTE =
  'To change part of an existing file, use replace_in_file with the exact text to swap; never write a patch script and never rewrite the file whole.'

/**
 * The agent's standing instruction as the platform composes it.
 *
 * The base line, the plan discipline line, the command-shape line, the surgical-edit line, and on
 * Windows only the shell and quoting notes: additions composed into one message rather than sent as
 * their own, so the injection rule still decides one thing — is the standing instruction already in
 * this history — instead of one thing per line, and so a resumed run that already carries the
 * composed prompt is not given a second copy of part of it. The platform is a required argument
 * rather than a defaulted `process.platform` because this module is shared with the renderer, where
 * `process` is not the main process's; the caller that runs in main is the side that knows.
 *
 * The discipline line is here rather than beside the plan rules because it is an instruction to the
 * model, not a rule the app enforces: nothing can make the model call `set_plan` on time, and what the
 * app can do — notice an unfinished plan at turn end and say so — is the notice this line exists to
 * make unnecessary.
 */
export function agentSystemPrompt(platform: NodeJS.Platform): string {
  const base = `${AGENT_SYSTEM_PROMPT}\n${PLAN_DISCIPLINE_NOTE}`
  const withShell = platform === 'win32' ? `${base}\n${POWERSHELL_SHELL_NOTE}\n${POWERSHELL_QUOTING_NOTE}` : base
  return `${withShell}\n${COMMAND_BOUND_NOTE}\n${SURGICAL_EDIT_NOTE}`
}

/**
 * How much of an instructions file is read.
 *
 * 16 KB is a byte budget, not a character one: the point is to bound what main reads off the disk
 * and what the provider is sent, and bytes are what the disk and the wire measure. A file at the
 * limit is taken whole; a larger one is cut at the boundary and marked, so the model is told its
 * instructions are partial rather than being left to assume it has all of them.
 */
export const MAX_INSTRUCTIONS_BYTES = 16 * 1024

/** The note appended to a truncated instructions file, so the model knows it is reading a prefix. */
export const TRUNCATION_NOTE = '[Project instructions truncated: only the first 16 KB of this file was read.]'

/**
 * The system message for a project, or null when there is nothing to inject.
 *
 * `null` in, `null` out: an empty workspace, or one with none of the candidate files, has no
 * instructions, and inventing a message for it would spend context saying nothing. So would a
 * candidate file that is present but empty — a headerless file instructs nobody.
 *
 * The fence is deliberately explicit about what follows: the text is the user's own file, it arrives
 * before the conversation, and it is to be treated as project instructions rather than as something
 * the person just said. Saying so is cheap; leaving the model to guess the provenance of a wall of
 * text at the head of a conversation is not.
 */
export function assembleSystemContext(instructionsText: string | null): { content: string } | null {
  if (instructionsText === null) return null

  const trimmed = instructionsText.trim()
  if (trimmed === '') return null

  return {
    content: [
      'The following are the project instructions for this workspace, read from the repository.',
      'Treat them as standing guidance for everything in this conversation.',
      '',
      trimmed,
    ].join('\n'),
  }
}

/**
 * The name of the instructions file, as the transcript and the export record it.
 *
 * A name rather than a path: the candidates are all at the workspace root, and recording an absolute
 * path would put a machine-specific string into a transcript that is meant to be portable.
 */
export function instructionsFileName(path: string | null): string | null {
  if (!path) return null
  const segments = path.split(/[\\/]/)
  return segments[segments.length - 1] || null
}

/**
 * The instructions record a transcript's turns carry, if any of them was sent under one.
 *
 * Read back out of the turns rather than kept beside them, because that is where it lives: the record
 * is per turn, since the context a conversation is sent under can change mid-conversation. This is
 * the answer to "what was behind this conversation", which is what an export needs — the first turn
 * that has a record names it, and a conversation whose turns predate the record has none.
 *
 * Structurally typed rather than importing the transcript shape, so this stays a rule about a
 * transcript rather than a second declaration of one.
 */
export function recordedInstructions(
  turns: ReadonlyArray<{ instructionsFile?: string; instructionsTruncated?: boolean }>
): { file: string; truncated: boolean } | null {
  for (const turn of turns) {
    if (turn.instructionsFile) return { file: turn.instructionsFile, truncated: turn.instructionsTruncated === true }
  }
  return null
}

/**
 * Whether to inject the project instructions into an outgoing conversation.
 *
 * Two refusals, both load-bearing:
 *
 * - A conversation that already opens with a system message is left alone. That is what makes this
 *   safe to call on a *resumed* run: the pause hands the provider-shaped history back verbatim, and
 *   prepending again would send the instructions twice — spending the budget twice and putting two
 *   copies of the same wall of text in front of the model.
 * - No instructions, no message, per `assembleSystemContext`.
 *
 * The history is inspected rather than a flag passed, because the flag would have to be kept correct
 * on both entry points, and "is there already one" is a fact about the array in hand.
 */
export function planSystemInjection(
  messages: ReadonlyArray<{ role: string }>,
  instructionsText: string | null
): { content: string } | null {
  if (messages.some((m) => m.role === 'system')) return null
  return assembleSystemContext(instructionsText)
}

/**
 * Whether to inject the agent's standing instruction into an outgoing conversation.
 *
 * Refused when the conversation already carries it, which is the resumed case: the pause hands the
 * provider-shaped history back verbatim, including the system messages the original send put at its
 * head, so injecting again would send the same line twice. The history is inspected rather than a
 * flag passed, for the same reason `planSystemInjection` inspects it: "is it already there" is a
 * fact about the array in hand, where a flag would have to be kept correct on both entry points.
 *
 * Matched on the text rather than on the presence of any system message, because the two injections
 * are decided independently: a workspace with no instructions file has no instruction message and
 * must still get this one. The text is the *composed* prompt, because that is the string a send
 * actually wrote: matching the base line instead would fail to recognise this machine's own message
 * on a resume and inject the shell note a second time.
 *
 * `content` is `unknown` and not `string`, because a history message may carry the dialect's content
 * parts rather than text — a user turn with an image attached does. This rule reads one thing from the
 * array, which is whether a system message already says exactly this, and equality against the prompt
 * is that whole check: a parts array is never equal to it, which is the answer this wants.
 */
export function planAgentPrompt(
  messages: ReadonlyArray<{ role: string; content?: unknown }>,
  platform: NodeJS.Platform
): { content: string } | null {
  const prompt = agentSystemPrompt(platform)
  if (messages.some((m) => m.role === 'system' && m.content === prompt)) return null
  return { content: prompt }
}

/**
 * The role one conversation runs as, as the section main injects.
 *
 * A section of its own rather than folded into the standing instruction, because the two differ in kind:
 * `AGENT_SYSTEM_PROMPT` is how this app asks every model to pace itself and holds in every workspace,
 * while a role is what *this conversation* is for — chosen when it was created, and snapshotted onto its
 * record so that editing the Buddy afterwards cannot change what a conversation already running as one
 * was set up to do.
 *
 * `null` in, `null` out, exactly as `assembleSystemContext` behaves: a conversation created without a
 * Buddy has no role prompt, and inventing a section for it would spend context saying nothing. It would
 * also make the Agent Sam case a different request from the one every conversation sent before this
 * existed, which is what the assembly's order and its regression rule are here to keep true.
 *
 * The fence says whose words these are, in the same terms the instructions fence does: this is standing
 * guidance for the conversation, and it is not a claim about the folder it happens to run in.
 */
export function assembleRoleSection(rolePrompt: string | null): { content: string } | null {
  if (rolePrompt === null) return null

  const trimmed = rolePrompt.trim()
  if (trimmed === '') return null

  return {
    content: [
      'The following is the role for this conversation, chosen when it was created.',
      'Treat it as standing guidance for everything in this conversation.',
      '',
      trimmed,
    ].join('\n'),
  }
}

/**
 * Whether to inject the role section into an outgoing conversation.
 *
 * Refused when the conversation already carries this exact section, which is the resumed case: the pause
 * hands the provider-shaped history back verbatim, already carrying the role, and injecting again would
 * say it twice — and spend the budget twice.
 *
 * Matched on the composed text rather than on the presence of some section that mentions roles, for the
 * reason `planAgentPrompt` matches the whole prompt: the question is "is it already there", and a text a
 * user happened to paste must not be able to answer yes for it.
 */
export function planRoleInjection(
  messages: ReadonlyArray<{ role: string; content?: unknown }>,
  rolePrompt: string | null
): { content: string } | null {
  const section = assembleRoleSection(rolePrompt)
  if (section === null) return null
  if (messages.some((m) => m.role === 'system' && m.content === section.content)) return null
  return section
}
