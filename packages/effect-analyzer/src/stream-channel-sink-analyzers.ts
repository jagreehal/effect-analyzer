/**
 * Stream / Channel / Sink call analyzers.
 *
 * These functions parse Stream.*, Channel.* and Sink.* call expressions into
 * their corresponding IR nodes. They analyse argument expressions recursively
 * through `deps.analyzeEffectExpression`, passed in via `AnalyzerDeps`, which
 * keeps the module acyclic.
 */

import { Effect } from "effect"
import type {
  ArrowFunction,
  CallExpression,
  FunctionExpression,
  Node,
  PropertyAccessExpression,
  SourceFile
} from "ts-morph"
import { channelOpCategory, sinkOpCategory } from "./analysis-classifiers"
import type { AnalysisContext } from "./analysis-context"
import { getNumericLiteralFromNode } from "./analysis-patterns"
import { computeDisplayName, computeSemanticRole, extractLocation, generateId } from "./analysis-utils"
import { buildCallbackSummaryNodes, buildPureCallbackSummaryNodes } from "./callback-summary"
import { loadTsMorph } from "./ts-morph-loader"
import type {
  AnalysisError,
  AnalysisStats,
  AnalysisWarning,
  AnalyzerOptions,
  ChannelOperatorInfo,
  SinkOperatorInfo,
  StaticChannelNode,
  StaticFlowNode,
  StaticPipeNode,
  StaticSinkNode,
  StaticStreamNode,
  StreamOperatorInfo
} from "./types"

/** Classify a Stream operator by name. */
function classifyStreamOperator(op: string): StreamOperatorInfo["category"] {
  if (op.startsWith("run")) return "sink"
  if (
    op === "toQueue" || op === "toPubSub" || op === "toReadableStream" || op === "toAsyncIterable" || op === "toChannel"
  ) return "conversion"
  if (op.includes("pipeThroughChannel") || op.includes("Channel") || op.includes("channel") || op.includes("duplex")) {
    return "channel"
  }
  if (
    op.includes("grouped") || op.includes("sliding") || op.includes("groupBy") || op.includes("aggregate") ||
    op.includes("window")
  ) return "windowing"
  if (op.includes("broadcast") || op === "share") return "broadcasting"
  if (op.includes("haltAfter") || op.includes("haltWhen") || op.includes("interruptAfter")) return "halting"
  if (op.includes("decodeText") || op.includes("encodeText") || op.includes("splitLines")) return "text"
  if (op.includes("merge") || op === "concat" || op.includes("interleave") || op.includes("zip")) return "merge"
  if (op.includes("buffer") || op.includes("debounce") || op.includes("throttle")) return "backpressure"
  if (
    op.includes("catch") || op.includes("catchTag") || op.includes("orElse") || op.includes("orDie") ||
    op.includes("retry")
  ) return "error"
  if (
    op.includes("filter") || op.includes("take") || op.includes("drop") || op.includes("head") || op === "first" ||
    op === "last"
  ) return "filter"
  if (
    op.includes("acquireRelease") || op.includes("scoped") || op.includes("ensuring") || op.includes("onDone") ||
    op.includes("onError")
  ) return "resource"
  if (op.includes("provide") || op.includes("withSpan") || op.includes("annotate")) return "context"
  if (
    op.includes("map") || op.includes("tap") || op.includes("flatMap") || op.includes("mapChunk") ||
    op.includes("scan") || op.includes("transduce")
  ) return "transform"
  return "other"
}

/** Classify a Stream.* constructor (Stream.make, Stream.tick, ...). */
function classifyStreamConstructor(
  callee: string,
  opName: string
): StaticStreamNode["constructorType"] {
  let constructorType: StaticStreamNode["constructorType"]
  if (callee.startsWith("Stream.")) {
    if (opName === "fromIterable" || opName === "fromChunk" || opName === "fromChunkQueue") {
      constructorType = "fromIterable"
    } else if (opName === "fromArray") constructorType = "fromArray"
    else if (opName === "fromQueue" || opName === "fromChunkQueue") constructorType = "fromQueue"
    else if (opName === "fromPubSub" || opName === "fromChunkPubSub") constructorType = "fromPubSub"
    else if (opName === "fromEffect" || opName === "unwrap" || opName === "unwrapScoped") constructorType = "fromEffect"
    else if (opName === "fromAsyncIterable") constructorType = "fromAsyncIterable"
    else if (opName === "fromReadableStream" || opName === "fromReadableStreamByob") {
      constructorType = "fromReadableStream"
    } else if (opName === "fromEventListener") constructorType = "fromEventListener"
    else if (opName === "fromSchedule") constructorType = "fromSchedule"
    else if (opName === "range") constructorType = "range"
    else if (opName === "tick") constructorType = "tick"
    else if (opName === "iterate" || opName === "iterateEffect") constructorType = "iterate"
    else if (
      opName === "unfold" || opName === "unfoldEffect" || opName === "unfoldChunk" || opName === "unfoldChunkEffect"
    ) constructorType = "unfold"
    else if (opName === "make") constructorType = "make"
    else if (opName === "empty") constructorType = "empty"
    else if (opName === "never") constructorType = "never"
    else if (opName === "succeed" || opName === "sync") constructorType = "succeed"
    else if (opName === "fail" || opName === "failSync" || opName === "failCause" || opName === "failCauseSync") {
      constructorType = "fail"
    }
  }
  return constructorType
}

/** Parse Stream.* call into StaticStreamNode (GAP 5). */
export function analyzeStreamCall(
  deps: AnalysisContext,
  call: CallExpression,
  callee: string,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats,
  serviceScope?: Map<string, string>
): Effect.Effect<StaticStreamNode | StaticPipeNode, AnalysisError> {
  return Effect.gen(function*() {
    const args = call.getArguments()
    const { SyntaxKind } = loadTsMorph()

    if (
      call.getExpression().getKind() === SyntaxKind.PropertyAccessExpression &&
      (call.getExpression() as PropertyAccessExpression).getName() === "pipe"
    ) {
      const propAccess = call.getExpression() as PropertyAccessExpression
      const baseExpr = propAccess.getExpression()
      const analyzedBase = yield* deps.analyzeEffectExpression(
        baseExpr,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )

      // `s.pipe(Stream.runDrain, ...).pipe(...)`: the base already ran its sink, so it is an Effect.
      // Keep it whole (its spans, its fork) and apply this pipe's operators as Effect transforms.
      const ranSink = (n: StaticFlowNode): boolean =>
        n.type === "stream" ? n.sink !== undefined : n.type === "pipe" && ranSink(n.initial)
      if (ranSink(analyzedBase) && args.length > 0) {
        const [piped] = yield* deps.analyzePipeTail(
          analyzedBase,
          baseExpr,
          args,
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
        if (piped && (piped.type === "pipe" || piped.type === "stream")) return piped
      }

      const effectiveSource = analyzedBase.type === "stream" ? analyzedBase.source : analyzedBase
      const pipeline = analyzedBase.type === "stream" ? [...analyzedBase.pipeline] : []
      let sink = analyzedBase.type === "stream" ? analyzedBase.sink : undefined
      let backpressureStrategy = analyzedBase.type === "stream"
        ? analyzedBase.backpressureStrategy
        : undefined
      let constructorType = analyzedBase.type === "stream" ? analyzedBase.constructorType : undefined
      // Once a sink has run the stream, the pipe holds an Effect: later operators (`Effect.forkChild`,
      // `Effect.withSpan`) apply to that Effect, not to the stream, so they go through the Effect pipe tail.
      let afterSink: Array<Node> = []

      for (const [i, arg] of args.entries()) {
        if (sink && !arg.getText().startsWith("Stream.")) {
          afterSink = args.slice(i)
          break
        }
        const analyzed = yield* deps.analyzeEffectExpression(
          arg,
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
        // A bare operator reference such as `.pipe(Stream.runDrain)` has no
        // call expression, so record it here.
        const bareOp = /^Stream\.(\w+)$/.exec(arg.getText())?.[1]
        if (analyzed.type !== "stream" && bareOp) {
          const category = classifyStreamOperator(bareOp)
          pipeline.push({
            operation: bareOp,
            isEffectful: bareOp.includes("Effect") || bareOp.startsWith("run") || bareOp.includes("tap"),
            estimatedCardinality: category === "sink" ? "fewer" : "unknown",
            category
          })
          if (!sink && bareOp.startsWith("run")) sink = bareOp
        }
        if (analyzed.type === "stream") {
          pipeline.push(...analyzed.pipeline)
          if (!sink && analyzed.sink) sink = analyzed.sink
          if (!backpressureStrategy && analyzed.backpressureStrategy) {
            backpressureStrategy = analyzed.backpressureStrategy
          }
          if (!constructorType && analyzed.constructorType) {
            constructorType = analyzed.constructorType
          }
        }
      }

      const streamNode: StaticStreamNode = {
        id: generateId(),
        type: "stream",
        source: effectiveSource,
        pipeline,
        ...(sink ? { sink } : {}),
        ...(backpressureStrategy ? { backpressureStrategy } : {}),
        ...(constructorType ? { constructorType } : {}),
        location: extractLocation(call, filePath, opts.includeLocations ?? false)
      }
      const enrichedStream: StaticStreamNode = {
        ...streamNode,
        displayName: computeDisplayName(streamNode),
        semanticRole: computeSemanticRole(streamNode)
      }
      if (afterSink.length === 0) return enrichedStream
      const [piped] = yield* deps.analyzePipeTail(
        enrichedStream,
        baseExpr,
        afterSink,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
      return piped && (piped.type === "pipe" || piped.type === "stream") ? piped : enrichedStream
    }

    const opName = callee.replace(/^Stream\./, "") || "unknown"
    const constructorType = classifyStreamConstructor(callee, opName)
    const isStreamArg = (arg: Node) =>
      arg.getKind() !== SyntaxKind.ArrowFunction &&
      arg.getKind() !== SyntaxKind.FunctionExpression &&
      arg.getKind() !== SyntaxKind.ObjectLiteralExpression
    const streamArgs = args.filter(isStreamArg)
    // A data-last call (`Stream.merge(b)` inside .pipe) returns a function and
    // gets its upstream from the pipe. Data-first `Stream.merge(a, b)` takes
    // `a` as upstream. Either way the remaining stream arguments are branches.
    const dataLast = call.getType().getCallSignatures().length > 0
    const isMerge = constructorType === undefined &&
      classifyStreamOperator(opName) === "merge" &&
      streamArgs.length >= (dataLast ? 1 : 2)
    const branchArgs = isMerge ? streamArgs.slice(dataLast ? 0 : 1) : []
    const branches: Array<StaticFlowNode> = []
    for (const arg of branchArgs) {
      const branch = yield* deps.analyzeEffectExpression(arg, sourceFile, filePath, opts, warnings, stats, serviceScope)
      branches.push(branch)
    }

    let source: StaticFlowNode
    const valueConstructor = constructorType === "make" || constructorType === "range" || constructorType === "tick" ||
      constructorType === "empty" || constructorType === "never" || constructorType === "succeed" ||
      constructorType === "fromIterable" || constructorType === "fromArray" ||
      constructorType === "iterate" || constructorType === "unfold"
    if (valueConstructor || (isMerge && dataLast)) {
      // Stream.make('a', 'b'), Stream.tick(...): the arguments are values,
      // not Effects, so there is no upstream to analyze.
      source = {
        id: generateId(),
        type: "opaque",
        reason: "stream-constructor",
        sourceText: call.getText().slice(0, 100),
        location: extractLocation(call, filePath, opts.includeLocations ?? false)
      }
    } else if (args.length > 0 && args[0]) {
      source = yield* deps.analyzeEffectExpression(
        args[0],
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    } else {
      source = {
        id: generateId(),
        type: "unknown",
        reason: "Stream source not determined"
      }
    }

    const isEffectful = opName.includes("Effect") ||
      opName.startsWith("run") ||
      opName.includes("tap")
    const callbackArg = args.find(
      (arg) =>
        arg.getKind() === SyntaxKind.ArrowFunction ||
        arg.getKind() === SyntaxKind.FunctionExpression
    )
    const callbackBody = callbackArg
      ? (
        opName.includes("Effect") || opName.includes("tap")
          ? buildCallbackSummaryNodes(
            callbackArg as ArrowFunction | FunctionExpression,
            filePath,
            opts.includeLocations ?? false
          )
          : buildPureCallbackSummaryNodes(
            callbackArg as ArrowFunction | FunctionExpression,
            filePath,
            opts.includeLocations ?? false
          )
      )
      : undefined
    const opCategory = constructorType !== undefined ? "constructor" : classifyStreamOperator(opName)
    const cardinality: StreamOperatorInfo["estimatedCardinality"] = opCategory === "filter" ?
      "fewer" :
      opCategory === "merge" ?
      "more" :
      opCategory === "broadcasting" ?
      "more" :
      opCategory === "halting" ?
      "fewer" :
      opCategory === "sink" ?
      "fewer" :
      opCategory === "windowing" ?
      "fewer" :
      "unknown"

    // Windowing detail (GAP 2): size/stride for grouped, groupedWithin, sliding
    let windowSize: number | undefined
    let stride: number | undefined
    const isWindowingOp = opName === "grouped" ||
      opName === "groupedWithin" ||
      opName.includes("sliding") ||
      opName.includes("Sliding")
    if (isWindowingOp && args.length > 0 && args[0]) {
      windowSize = getNumericLiteralFromNode(args[0])
      if (
        (opName.includes("sliding") || opName.includes("Sliding")) &&
        args.length > 1 &&
        args[1]
      ) {
        stride = getNumericLiteralFromNode(args[1])
      }
    }

    const thisOp: StreamOperatorInfo = {
      operation: opName,
      isEffectful,
      ...(callbackBody ? { callbackBody } : {}),
      ...(branches.length > 0 ? { branches } : {}),
      estimatedCardinality: cardinality,
      category: opCategory,
      ...(windowSize !== undefined ? { windowSize } : {}),
      ...(stride !== undefined ? { stride } : {})
    }

    let sink: string | undefined
    if (opName.startsWith("run")) sink = opName
    let backpressureStrategy: StaticStreamNode["backpressureStrategy"]
    if (opName.includes("buffer")) backpressureStrategy = "buffer"
    else if (opName.includes("drop") || opName.includes("Drop")) backpressureStrategy = "drop"
    else if (opName.includes("sliding") || opName.includes("Sliding")) backpressureStrategy = "sliding"

    // Flatten nested stream pipeline: if source is itself a StreamNode (data-last
    // call pattern), merge its pipeline into ours and use its base source.
    let effectiveSource = source
    let pipeline: Array<StreamOperatorInfo> = [thisOp]
    let effectiveConstructorType = constructorType
    if (source.type === "stream") {
      const srcStream = source
      // Prepend the upstream pipeline so the full chain is visible in one node
      pipeline = [...srcStream.pipeline, thisOp]
      effectiveSource = srcStream.source
      // Inherit upstream constructorType/sink/strategy if this node doesn't override
      if (!effectiveConstructorType && srcStream.constructorType) effectiveConstructorType = srcStream.constructorType
      if (!sink && srcStream.sink) sink = srcStream.sink
      if (!backpressureStrategy && srcStream.backpressureStrategy) backpressureStrategy = srcStream.backpressureStrategy
    }

    const streamNode: StaticStreamNode = {
      id: generateId(),
      type: "stream",
      source: effectiveSource,
      pipeline,
      sink,
      backpressureStrategy,
      constructorType: effectiveConstructorType,
      location: extractLocation(call, filePath, opts.includeLocations ?? false)
    }
    return {
      ...streamNode,
      displayName: computeDisplayName(streamNode),
      semanticRole: computeSemanticRole(streamNode)
    }
  })
}

/** Parse Channel.* call into StaticChannelNode (improve.md §8). */
export function analyzeChannelCall(
  deps: AnalysisContext,
  call: CallExpression,
  callee: string,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats
): Effect.Effect<StaticChannelNode, AnalysisError> {
  return Effect.gen(function*() {
    const args = call.getArguments()
    let source: StaticFlowNode | undefined
    if (args.length > 0 && args[0]) {
      source = yield* deps.analyzeEffectExpression(args[0], sourceFile, filePath, opts, warnings, stats)
    }
    const opName = callee.replace(/^Channel\./, "") || "unknown"
    const pipeline: Array<ChannelOperatorInfo> = [{ operation: opName, category: channelOpCategory(opName) }]
    if (source?.type === "channel") {
      const srcChan = source
      pipeline.unshift(...srcChan.pipeline)
      source = srcChan.source
    }
    const channelNode: StaticChannelNode = {
      id: generateId(),
      type: "channel",
      source,
      pipeline,
      location: extractLocation(call, filePath, opts.includeLocations ?? false)
    }
    return {
      ...channelNode,
      displayName: computeDisplayName(channelNode),
      semanticRole: computeSemanticRole(channelNode)
    }
  })
}

/** Parse Sink.* call into StaticSinkNode (improve.md §8). */
export function analyzeSinkCall(
  deps: AnalysisContext,
  call: CallExpression,
  callee: string,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats
): Effect.Effect<StaticSinkNode, AnalysisError> {
  return Effect.gen(function*() {
    const args = call.getArguments()
    let source: StaticFlowNode | undefined
    if (args.length > 0 && args[0]) {
      source = yield* deps.analyzeEffectExpression(args[0], sourceFile, filePath, opts, warnings, stats)
    }
    const opName = callee.replace(/^Sink\./, "") || "unknown"
    const pipeline: Array<SinkOperatorInfo> = [{ operation: opName, category: sinkOpCategory(opName) }]
    if (source?.type === "sink") {
      const srcSink = source
      pipeline.unshift(...srcSink.pipeline)
      source = srcSink.source
    }
    const sinkNode: StaticSinkNode = {
      id: generateId(),
      type: "sink",
      source,
      pipeline,
      location: extractLocation(call, filePath, opts.includeLocations ?? false)
    }
    return {
      ...sinkNode,
      displayName: computeDisplayName(sinkNode),
      semanticRole: computeSemanticRole(sinkNode)
    }
  })
}
