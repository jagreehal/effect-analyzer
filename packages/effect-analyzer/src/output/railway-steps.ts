/**
 * Shared railway step model: flatten Effect IR children to a linear happy-path
 * sequence with typed errors and error taps. Mermaid and MachineJSON both
 * render from this; they do not re-walk the IR.
 */

import { Option } from "effect"
import { ERROR_TAP_TRANSFORMS } from "../analysis-patterns"
import { DEFAULT_LABEL_MAX, extractFunctionName, truncateDisplayText } from "../analysis-utils"
import { splitTopLevelUnion } from "../type-extractor"
import { getStaticChildren, type StaticEffectNode, type StaticFlowNode } from "../types"

export interface RailwayErrorTap {
  /** The combinator, e.g. `tapError`. */
  readonly op: string
  /** What the tap's callback calls, e.g. `catalog.release`. */
  readonly label: string
}

/** Cleanup that runs when the step's scope ends, including on interruption. */
export interface RailwayFinalizer {
  /** `ensuring`, `onExit`, `onInterrupt`, or `release` for a scoped acquireRelease. */
  readonly op: string
  readonly label: string
}

export interface RailwayStep {
  readonly label: string
  /** Runs inside `uninterruptible` / `uninterruptibleMask`: interruption waits for it. */
  readonly uninterruptible: boolean
  readonly finalizers: ReadonlyArray<RailwayFinalizer>
  /** A branch returns a plain value: the program can succeed early here. */
  readonly returnsEarly: boolean
  readonly errorTypes: ReadonlyArray<string>
  /** Error taps on this step: what runs on the error rail before it continues. */
  readonly errorTaps: ReadonlyArray<RailwayErrorTap>
}

/** Prefer a TaggedError `_tag` when the signature recorded it. */
function extractErrorTypes(node: StaticFlowNode): ReadonlyArray<string> {
  const signature = node.type === "effect"
    ? node.typeSignature
    : "typeSignature" in node
    ? (node.typeSignature as { errorType?: string; errorTags?: ReadonlyArray<string> } | undefined)
    : undefined

  if (signature?.errorTags && signature.errorTags.length > 0) {
    return signature.errorTags.filter((tag) => tag !== "never")
  }

  const raw = signature?.errorType ??
    (node.type === "effect" ? node.errorType : undefined)

  if (!raw || raw === "never" || raw.trim() === "") return []

  return splitTopLevelUnion(raw).filter((s) => s !== "never")
}

/** Recursively collect error types from a node and its descendants. */
function collectErrorTypes(node: StaticFlowNode): ReadonlyArray<string> {
  const seen = new Set<string>()
  const errors: Array<string> = []

  const visit = (current: StaticFlowNode): void => {
    for (const errorType of extractErrorTypes(current)) {
      if (!seen.has(errorType)) {
        seen.add(errorType)
        errors.push(errorType)
      }
    }

    const children = Option.getOrElse(getStaticChildren(current), () => [])
    for (const child of children) {
      visit(child)
    }
  }

  visit(node)
  return errors
}

/**
 * Railway step label: the callee. A `displayName` is kept unless it already
 * baked in a yield binding (`x <- foo`) or a pipe wrapper.
 */
function computeLabel(node: StaticFlowNode): string {
  const raw = ((): string => {
    if (node.type === "parallel") return node.name ?? "Effect.all"
    if (node.type === "race") return node.name ?? "Effect.race"
    if (node.type === "error-handler") return "Error Handler"
    if (node.type === "retry") return "Retry"
    if (node.type === "conditional") return "Conditional"
    if (node.type === "decision") return node.label || node.condition
    if (node.type === "effect") {
      const lifted = liftedLabel(node)
      if (lifted) return lifted
    }
    if (
      node.displayName &&
      !node.displayName.includes(" <- ") &&
      !node.displayName.startsWith("Pipe (")
    ) {
      return node.displayName
    }
    if (node.type === "effect" && node.callee) {
      return extractFunctionName(node.callee)
    }
    if (node.name) return node.name
    return node.type
  })()
  return truncateDisplayText(raw, DEFAULT_LABEL_MAX)
}

/** Transparent: recurse into children, don't show this node itself. */
function isTransparentRailwayNode(node: StaticFlowNode): boolean {
  switch (node.type) {
    case "generator":
    case "pipe":
      return true
    default:
      return false
  }
}

/** Show as a single labeled step — don't recurse into children. */
function isOpaqueRailwayStep(node: StaticFlowNode): boolean {
  switch (node.type) {
    case "loop":
    case "conditional":
    case "decision":
    case "switch":
    case "parallel":
    case "race":
    case "retry":
    case "timeout":
    case "resource":
      return true
    default:
      return false
  }
}

/** Skip entirely — don't show, don't recurse. Shown in other views. */
function isSkippedRailwayNode(node: StaticFlowNode): boolean {
  switch (node.type) {
    case "error-handler":
    case "transform":
    case "stream":
    case "channel":
    case "sink":
    case "concurrency-primitive":
    case "fiber":
    case "interruption":
    case "try-catch":
    case "terminal":
      return true
    default:
      return false
  }
}

/**
 * A declaration rather than a step: a service method definition or a type
 * declaration. Never appears in the railway however it was reached.
 */
function isDefinitionNode(node: StaticFlowNode): boolean {
  if (node.type !== "effect") return false
  const callee = (node as { callee?: string }).callee ?? ""
  return (
    callee === "Effect.fn" ||
    callee.startsWith("Effect.fn(") ||
    callee.startsWith("Schema.") ||
    callee.startsWith("Data.")
  )
}

/**
 * An effect node the source never named — no display name and no variable. On
 * its own that is setup plumbing, not a step the reader cares about.
 */
function isAnonymousEffect(node: StaticFlowNode): boolean {
  if (node.type !== "effect") return false
  const name = node.displayName ?? node.name ?? ""
  return !name || name === node.type
}

/**
 * How the walk reached a node. A generator `yield*` is the program awaiting a
 * step, so it counts whether or not its result was bound to a name; anything
 * else is only a step if the source named it.
 */
type Arrival = { readonly kind: "yielded" } | { readonly kind: "nested" }

const YIELDED: Arrival = { kind: "yielded" }
const NESTED: Arrival = { kind: "nested" }

/**
 * The calls a tap's callback makes, for its label: named effects that aren't
 * Effect's own combinators (`catalog.release`, not `Effect.ignore`).
 */
function describeCallback(callback: StaticFlowNode): string | undefined {
  const calls: Array<string> = []
  const visit = (node: StaticFlowNode): void => {
    const name = node.type !== "effect"
      ? undefined
      : liftedLabel(node) ?? (node.callee && !node.callee.startsWith("Effect.")
        ? extractFunctionName(node.callee)
        : undefined)
    if (name && !calls.includes(name)) calls.push(name)
    for (const child of Option.getOrElse(getStaticChildren(node), () => [])) visit(child)
  }
  visit(callback)
  return calls.length > 0 ? calls.join(", ") : undefined
}

/**
 * What a lifted step does: the call it wraps (`wallet.audit`), or the field it
 * sets (`set ledger.balances`).
 */
function liftedLabel(node: StaticEffectNode): string | undefined {
  if (node.wrappedCall) return node.wrappedCall
  return node.wrappedAssignment ? `set ${node.wrappedAssignment}` : undefined
}

/** `tapError` and friends, and `onError`: what runs on the error rail. */
function asErrorTap(node: StaticFlowNode): RailwayErrorTap | undefined {
  if (node.type === "transform" && ERROR_TAP_TRANSFORMS.has(node.transformType)) {
    return {
      op: node.transformType,
      label: (node.callback && describeCallback(node.callback)) ?? node.transformType
    }
  }
  if (node.type === "resource" && node.resourceOperation === "onError") {
    return { op: "onError", label: describeCallback(node.release) ?? "onError" }
  }
  return undefined
}

const FINALIZER_OPS = new Set(["ensuring", "ensuringWith", "onExit"])

/** `ensuring` / `onExit` / `onInterrupt`: cleanup that hangs off a step rather than being one. */
function asFinalizer(node: StaticFlowNode): RailwayFinalizer | undefined {
  if (node.type === "resource" && FINALIZER_OPS.has(node.resourceOperation ?? "")) {
    return { op: node.resourceOperation!, label: describeCallback(node.release) ?? node.resourceOperation! }
  }
  if (node.type === "interruption" && node.interruptionType === "onInterrupt") {
    return { op: "onInterrupt", label: (node.handler && describeCallback(node.handler)) ?? "onInterrupt" }
  }
  return undefined
}

/** The effect a finalizer wraps in its data-first form, when the IR resolved it. */
function finalizedSource(node: StaticFlowNode): StaticFlowNode | undefined {
  const source = node.type === "resource" ? node.acquire : node.type === "interruption" ? node.source : undefined
  return source && source.type !== "unknown" ? source : undefined
}

const isUninterruptibleType = (t: string): boolean => t === "uninterruptible" || t === "uninterruptibleMask"

/**
 * `Effect.uninterruptible` / `Effect.interruptible` passed uncalled to a pipe,
 * however the IR recorded it: `true` for uninterruptible, `false` for
 * interruptible, `undefined` for anything else.
 */
function pipedRegion(node: StaticFlowNode): boolean | undefined {
  if (node.type === "interruption" && node.interruptionType !== "onInterrupt") {
    return node.source === undefined || node.source.type === "unknown"
      ? isUninterruptibleType(node.interruptionType)
      : undefined
  }
  if (node.type !== "effect") return undefined
  const m = /^Effect\.(uninterruptible|interruptible)$/.exec(node.callee)
  return m ? m[1] === "uninterruptible" : undefined
}

interface FlattenedSteps {
  readonly steps: ReadonlyArray<StaticFlowNode>
  readonly errorTaps: ReadonlyMap<StaticFlowNode, ReadonlyArray<RailwayErrorTap>>
  readonly finalizers: ReadonlyMap<StaticFlowNode, ReadonlyArray<RailwayFinalizer>>
  readonly uninterruptible: ReadonlySet<StaticFlowNode>
}

/** Flatten IR children to a linear list of concrete steps for the railway diagram. */
function flattenNodesToSteps(nodes: ReadonlyArray<StaticFlowNode>): FlattenedSteps {
  const steps: Array<StaticFlowNode> = []
  const errorTaps = new Map<StaticFlowNode, Array<RailwayErrorTap>>()

  const attach = (subject: StaticFlowNode, tap: RailwayErrorTap) =>
    errorTaps.set(subject, [...(errorTaps.get(subject) ?? []), tap])
  const finalizers = new Map<StaticFlowNode, Array<RailwayFinalizer>>()
  const attachFinalizer = (subject: StaticFlowNode, f: RailwayFinalizer) =>
    finalizers.set(subject, [...(finalizers.get(subject) ?? []), f])
  // Interruption mode of each step: the innermost region around it wins. A region
  // records how deeply it is nested, so one applied later (a piped
  // `Effect.uninterruptible`) overrides only regions outside it, not inside.
  type Mode = { readonly uninterruptible: boolean; readonly depth: number }
  const modes = new Map<StaticFlowNode, Mode>()
  let depth = 0
  let mode: Mode | undefined
  const push = (node: StaticFlowNode) => {
    steps.push(node)
    if (mode) modes.set(node, mode)
  }
  const inRegion = (isUninterruptible: boolean, run: () => void) => {
    const saved = mode
    depth++
    mode = { uninterruptible: isUninterruptible, depth }
    run()
    depth--
    mode = saved
  }
  const applyRegion = (from: number, isUninterruptible: boolean) => {
    for (const s of steps.slice(from)) {
      const m = modes.get(s)
      if (!m || m.depth <= depth) modes.set(s, { uninterruptible: isUninterruptible, depth: depth + 1 })
    }
  }

  const visit = (node: StaticFlowNode, arrival: Arrival): void => {
    if (node.type === "generator") {
      for (const yielded of node.yields) {
        visit(yielded.effect, YIELDED)
      }
      return
    }

    // Transparent: recurse into children (pipe wrappers). The arrival belongs to
    // the pipe's subject — its first child — not to its transformations.
    // An error tap in a pipe hangs off the step the pipe produced: `a.pipe(
    // Effect.tapError(f))` runs f on a's error rail. It is not a step itself.
    if (isTransparentRailwayNode(node)) {
      const children = Option.getOrElse(getStaticChildren(node), () => [])
      const before = steps.length
      children.forEach((child, index) => {
        const tap = index > 0 ? asErrorTap(child) : undefined
        const subject = steps.at(-1)
        if (tap && subject && steps.length > before) {
          attach(subject, tap)
          return
        }
        // `x.pipe(Effect.uninterruptible)` / `x.pipe(Effect.interruptible)`: a region around the subject's steps.
        const region = index > 0 ? pipedRegion(child) : undefined
        if (region !== undefined && steps.length > before) {
          applyRegion(before, region)
          return
        }
        // A piped finalizer guards everything the pipe's subject ran; hang it off the last step.
        const fin = index > 0 ? asFinalizer(child) : undefined
        if (fin && subject && steps.length > before) {
          attachFinalizer(subject, fin)
          return
        }
        visit(child, index === 0 ? arrival : NESTED)
      })
      return
    }

    // Data-first error tap: `Effect.tapError(a, f)` / `Effect.onError(a, f)`
    // is a's step with f hanging off it, same as the piped form.
    const tap = asErrorTap(node)
    const tapped = node.type === "transform" ? node.source : node.type === "resource" ? node.acquire : undefined
    if (tap && tapped && tapped.type !== "unknown") {
      const before = steps.length
      visit(tapped, arrival)
      const subject = steps.at(-1)
      if (subject && steps.length > before) attach(subject, tap)
      return
    }

    // Data-first finalizer: `Effect.ensuring(a, f)` is a's step with f hanging off it.
    const fin = asFinalizer(node)
    const finalized = fin ? finalizedSource(node) : undefined
    if (fin && finalized) {
      const before = steps.length
      visit(finalized, arrival)
      const subject = steps.at(-1)
      if (subject && steps.length > before) attachFinalizer(subject, fin)
      return
    }

    // An interruption region (`uninterruptible(x)`, `interruptible(x)`, masks) is x's
    // steps; only the uninterruptible ones are marked.
    if (
      node.type === "interruption" && node.interruptionType !== "onInterrupt" && node.source &&
      node.source.type !== "unknown"
    ) {
      const source = node.source
      inRegion(isUninterruptibleType(node.interruptionType), () => visit(source, arrival))
      return
    }

    // acquireUseRelease runs acquire -> use -> release in turn. A scoped
    // acquireRelease releases when its scope closes, after every later step,
    // so only the acquire belongs in the sequence.
    if (node.type === "resource" && node.use !== undefined) {
      for (const phase of [node.acquire, node.use, node.release]) {
        if (phase.type !== "unknown") visit(phase, YIELDED)
      }
      return
    }
    if (node.type === "resource" && node.resourceOperation?.startsWith("acquireRelease")) {
      if (node.acquire.type !== "unknown") {
        const before = steps.length
        visit(node.acquire, YIELDED)
        const subject = steps.at(-1)
        const label = describeCallback(node.release)
        if (subject && steps.length > before && label) attachFinalizer(subject, { op: "release", label })
      }
      return
    }

    // Skip entirely: error handlers, transforms, streams, etc.
    if (isSkippedRailwayNode(node)) return

    // Opaque: shown as a single box, never recursed into (loops, conditionals,
    // parallel, race, retry, timeout, other resources).
    if (isOpaqueRailwayStep(node)) {
      push(node)
      return
    }

    // Declarations are never steps; unnamed effects are steps only when a
    // generator awaited them.
    if (isDefinitionNode(node)) return
    if (arrival.kind === "nested" && isAnonymousEffect(node)) return

    push(node)
  }

  for (const node of nodes) {
    // `program.pipe(Effect.uninterruptible)`: a region around every step so far.
    const region = pipedRegion(node)
    if (region !== undefined && steps.length > 0) {
      applyRegion(0, region)
      continue
    }
    // A root-level finalizer (`program.pipe(Effect.ensuring(f))`) guards the whole program.
    const fin = asFinalizer(node)
    const subject = steps.at(-1)
    if (fin && subject && !finalizedSource(node)) {
      attachFinalizer(subject, fin)
      continue
    }
    visit(node, NESTED)
  }

  const uninterruptible = new Set(steps.filter((s) => modes.get(s)?.uninterruptible === true))
  return { steps, errorTaps, finalizers, uninterruptible }
}

/** A `return value` (no effect) somewhere inside a decision's branches. */
function hasPlainEarlyReturn(node: StaticFlowNode): boolean {
  if (node.type === "terminal") return node.terminalKind === "return" && !node.value?.length
  return Option.getOrElse(getStaticChildren(node), () => []).some(hasPlainEarlyReturn)
}

/** Build railway step descriptors from a program's IR children. */
export function railwayStepsOf(
  children: ReadonlyArray<StaticFlowNode>
): ReadonlyArray<RailwayStep> {
  const { steps, errorTaps, finalizers, uninterruptible } = flattenNodesToSteps(children)
  return steps.map((node) => ({
    label: computeLabel(node),
    uninterruptible: uninterruptible.has(node),
    finalizers: finalizers.get(node) ?? [],
    returnsEarly: node.type === "decision" && hasPlainEarlyReturn(node),
    errorTypes: collectErrorTypes(node),
    errorTaps: errorTaps.get(node) ?? []
  }))
}
