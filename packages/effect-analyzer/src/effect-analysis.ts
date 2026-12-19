/**
 * Effect expression analysis: pipe chains, effect calls, and domain-specific analyzers.
 */

import { Effect } from "effect"
import type {
  ArrayLiteralExpression,
  ArrowFunction,
  Block,
  CallExpression,
  ConditionalExpression,
  ExpressionStatement,
  FunctionExpression,
  Identifier,
  NewExpression,
  Node,
  ObjectLiteralExpression,
  PropertyAccessExpression,
  PropertyAssignment,
  ReturnStatement,
  SourceFile,
  TaggedTemplateExpression
} from "ts-morph"
import {
  getAliasesForFile,
  isEffectCallee,
  isEffectLikeCallExpression,
  normalizeEffectCallee
} from "./alias-resolution"
import { bindAnalysisContext, createAnalysisContext } from "./analysis-context"
import {
  BARE_FORK_OPERATIONS,
  BUILT_IN_TYPE_NAMES,
  COLLECTION_PATTERNS,
  CONDITIONAL_PATTERNS,
  ERROR_HANDLER_PATTERNS,
  FIBER_PATTERNS,
  getSemanticDescriptionWithAliases,
  INTERRUPTION_PATTERNS,
  isCauseCall,
  isExitCall,
  isMatchCall,
  isScheduleCall,
  isTransformCall,
  KNOWN_EFFECT_NAMESPACES
} from "./analysis-patterns"
import {
  computeDisplayName,
  computeSemanticRole,
  extractJSDocDescription,
  extractJSDocTags,
  extractLocation,
  generateId,
  unwrapExpression
} from "./analysis-utils"
import { buildCallbackSummaryNodes, summarizeNamedCallbackHandlers } from "./callback-summary"
import {
  analyzeConcurrencyPrimitiveCall,
  analyzeFiberCall as _analyzeFiberCall,
  analyzeInterruptionCall as _analyzeInterruptionCall
} from "./concurrency-fiber-analyzers"
import {
  analyzeCauseCall as _analyzeCauseCall,
  analyzeConditionalCall as _analyzeConditionalCall,
  analyzeExitCall,
  analyzeLoopCall as _analyzeLoopCall,
  analyzeMatchCall,
  analyzeTransformCall as _analyzeTransformCall
} from "./control-flow-analyzers"
import { analyzeErrorHandlerCall as _analyzeErrorHandlerCall, classifyErrorHandlerName } from "./error-handler-analyzer"
import { resolveIdentifierToLayerInitializer } from "./layer-initializer-resolution"
import {
  analyzeParallelCall as _analyzeParallelCall,
  analyzeRaceCall as _analyzeRaceCall
} from "./parallel-race-analyzers"
import { analyzeResourceCall as _analyzeResourceCall } from "./resource-analyzer"
import {
  analyzeRetryCall as _analyzeRetryCall,
  analyzeScheduleCall,
  analyzeTimeoutCall as _analyzeTimeoutCall
} from "./retry-timeout-analyzers"
import { isProvideOperation, layerNodes, layerRequires, makesService } from "./service-requirements"
import {
  classifyUseCallbackKind,
  isEffectRuntimePrimitive,
  isLikelyServiceStreamProperty,
  isModuleNamespace,
  isServiceTagType,
  tryResolveServicePropertyAccess
} from "./service-type-heuristics"
import {
  analyzeChannelCall as _analyzeChannelCall,
  analyzeSinkCall as _analyzeSinkCall,
  analyzeStreamCall as _analyzeStreamCall
} from "./stream-channel-sink-analyzers"
import { loadTsMorph } from "./ts-morph-loader"
import { extractEffectTypeSignature, extractLayerServices, extractServiceRequirements } from "./type-extractor"
import type {
  AnalysisError,
  AnalysisStats,
  AnalysisWarning,
  AnalyzerOptions,
  EffectTypeSignature,
  LayerLifecycle,
  StaticDecisionNode,
  StaticEffectNode,
  StaticErrorHandlerNode,
  StaticFiberNode,
  StaticFlowNode,
  StaticLayerNode,
  StaticPipeNode,
  StaticStreamNode,
  StaticUnknownNode
} from "./types"

/**
 * Deferred reference to `analyzeEffectExpression` used by extracted analyzers
 * (stream/channel/sink) that need to recurse. The getter resolves at call time,
 * which is after the module's top-level evaluation, so the export is in scope.
 */
const analysisContext = createAnalysisContext(() => analyzeEffectExpression, () => analyzePipeTail)

const analyzeStreamCall = bindAnalysisContext(analysisContext, _analyzeStreamCall)
const analyzeChannelCall = bindAnalysisContext(analysisContext, _analyzeChannelCall)
const analyzeSinkCall = bindAnalysisContext(analysisContext, _analyzeSinkCall)
const analyzeRetryCall = bindAnalysisContext(analysisContext, _analyzeRetryCall)
const analyzeTimeoutCall = bindAnalysisContext(analysisContext, _analyzeTimeoutCall)
const analyzeFiberCall = bindAnalysisContext(analysisContext, _analyzeFiberCall)
const analyzeInterruptionCall = bindAnalysisContext(analysisContext, _analyzeInterruptionCall)
const analyzeParallelCall = bindAnalysisContext(analysisContext, _analyzeParallelCall)
const analyzeRaceCall = bindAnalysisContext(analysisContext, _analyzeRaceCall)
const analyzeErrorHandlerCall = bindAnalysisContext(analysisContext, _analyzeErrorHandlerCall)
const analyzeResourceCall = bindAnalysisContext(analysisContext, _analyzeResourceCall)
const analyzeConditionalCall = bindAnalysisContext(analysisContext, _analyzeConditionalCall)
const analyzeLoopCall = bindAnalysisContext(analysisContext, _analyzeLoopCall)
const analyzeCauseCall = bindAnalysisContext(analysisContext, _analyzeCauseCall)
const analyzeTransformCall = bindAnalysisContext(analysisContext, _analyzeTransformCall)

// Schema decode/encode operations are NOT collection operations.
const SCHEMA_OPS = [
  "Schema.decode",
  "Schema.decodeUnknown",
  "Schema.encode",
  "Schema.validate",
  "Schema.decodeOption",
  "Schema.decodeEither",
  "Schema.encodeUnknown",
  "Schema.decodeSync",
  "Schema.encodeSync",
  "Schema.decodeUnknownSync",
  "Schema.decodeUnknownOption",
  "Schema.decodeUnknownEither",
  "Schema.decodePromise",
  "Schema.encodePromise",
  "Schema.decodeUnknownPromise"
]

/**
 * Heuristic: does this `.pipe(...)` call apply Effect-level operations?
 *
 * Used to route pipe calls whose base is not literally `Effect.*` but whose
 * transformations are (e.g. `service.doThing().pipe(Effect.retry(...))`).
 * Matches the textual prefix of each arg against the Effect module's common
 * combinators — cheap, no type-checker needed.
 */
const EFFECT_PIPE_OP_REGEX =
  /^Effect\.(fork|forkChild|forkScoped|forkDaemon|forkDetach|forkIn|retry|retryOrElse|retryN|timeout(?:Fail|FailCause|Option|To)?|catch\w*|orElse|orElseSucceed|orElseFail|orElseFailWith|orDie|orDieWith|ignore|ignoreLogged|sandbox|unsandbox|flip|tap|tapBoth|tapDefect|tapError|tapErrorCause|tapErrorTag|mapError|mapBoth|withSpan|annotateLogs|annotateSpans|ensuring|ensuringWith|onError|onExit|onInterrupt|uninterruptible|interruptible|delay|repeat|repeatN|repeatOrElse|zip|zipLeft|zipRight|matchEffect|match)\s*(?:\(|$)/

// `x.pipe(Stream.runDrain, Effect.forkChild)`: the stream analyzer must see the pipe first so the sink is kept;
// it hands operators after the sink back as Effect transformations.
const isStreamMethodPipe = (call: CallExpression): boolean => {
  const expr = call.getExpression()
  if (expr.getKind() !== loadTsMorph().SyntaxKind.PropertyAccessExpression) return false
  if ((expr as PropertyAccessExpression).getName() !== "pipe") return false
  if ((expr as PropertyAccessExpression).getExpression().getText().startsWith("Stream.")) return true
  return call.getArguments().some((arg) => arg.getText().startsWith("Stream."))
}

const pipeArgsIncludeEffectOp = (call: CallExpression): boolean => {
  for (const arg of call.getArguments()) {
    if (EFFECT_PIPE_OP_REGEX.test(unwrapExpression(arg).getText())) return true
  }
  return false
}

/**
 * `Effect.orDie` and `Effect.ignore` are unary, so a pipe passes them uncalled
 * and the call-based handler analyzer never sees them.
 */
const asErrorHandler = (
  analyzed: StaticFlowNode,
  arg: Node,
  stats: AnalysisStats
): StaticFlowNode => {
  if (analyzed.type !== "effect") return analyzed
  if (arg.getKind() === loadTsMorph().SyntaxKind.CallExpression) return analyzed
  const text = arg.getText()
  if (!ERROR_HANDLER_PATTERNS.some((pattern) => text.includes(pattern))) {
    return analyzed
  }
  const handlerType = classifyErrorHandlerName(text)
  stats.errorHandlerCount++
  const node: StaticErrorHandlerNode = {
    id: generateId(),
    type: "error-handler",
    handlerType,
    // Uncalled combinator: the effect it applies to is the pipe's own base,
    // which `walkPropagation` already has in hand when it reaches this node.
    source: { id: generateId(), type: "effect", callee: text, description: "pipe-input" },
    ...(analyzed.location ? { location: analyzed.location } : {})
  }
  return {
    ...node,
    displayName: computeDisplayName(node),
    semanticRole: computeSemanticRole(node)
  }
}

export const analyzePipeChain = (
  node: CallExpression,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats,
  serviceScope?: Map<string, string>
): Effect.Effect<ReadonlyArray<StaticFlowNode>, AnalysisError> =>
  Effect.gen(function*() {
    const { SyntaxKind } = loadTsMorph()
    const args = node.getArguments()
    const expr = node.getExpression()
    const isMethodPipe = expr.getKind() === SyntaxKind.PropertyAccessExpression &&
      (expr as PropertyAccessExpression).getName() === "pipe"
    const baseExpr = isMethodPipe
      ? (expr as PropertyAccessExpression).getExpression()
      : args[0]
    const transformArgs = isMethodPipe ? args : args.slice(1)
    if (!baseExpr) return []

    // GAP: pipe-chain when base is a variable — resolve to Layer initializer (same- or cross-file)
    const baseNode = resolveIdentifierToLayerInitializer(baseExpr)
    let baseSourceFile = baseNode.getSourceFile()
    const basePath = baseSourceFile.getFilePath()
    const project = sourceFile.getProject()
    // Ensure the resolved file is in the project so alias resolution (e.g. L→Layer) works
    if (!project.getSourceFile(basePath)) {
      const added = project.addSourceFileAtPath(basePath)
      if (added) baseSourceFile = added
    } else {
      const inProject = project.getSourceFile(basePath)
      if (inProject) baseSourceFile = inProject
    }
    const initial = yield* analyzeEffectExpression(
      baseNode,
      baseSourceFile,
      baseSourceFile.getFilePath(),
      opts,
      warnings,
      stats,
      serviceScope
    )

    return yield* analyzePipeTail(
      initial,
      baseExpr,
      transformArgs,
      sourceFile,
      filePath,
      opts,
      warnings,
      stats,
      serviceScope
    )
  })

/**
 * Applies a pipe's transforms to an already-analyzed base: error-handler normalization,
 * `withSpan` folding and type flow. The stream analyzer hands it the operators after a sink.
 */
export const analyzePipeTail = (
  initial: StaticFlowNode,
  baseExpr: Node,
  transformArgs: ReadonlyArray<Node>,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats,
  serviceScope?: Map<string, string>
): Effect.Effect<ReadonlyArray<StaticFlowNode>, AnalysisError> =>
  Effect.gen(function*() {
    const transformations: Array<StaticFlowNode> = []
    for (const arg of transformArgs) {
      if (arg) {
        const analyzed = yield* analyzeEffectExpression(
          arg,
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
        transformations.push(asErrorHandler(analyzed, arg, stats))
      }
    }

    // Detect Effect.withSpan in transformations and merge as annotation
    const sourceOrderedSpanNames: Array<string> = []
    let spanNameDynamic = false
    const filteredTransformations = transformations.filter((t) => {
      if (t.type === "effect" && t.callee.includes("withSpan")) {
        return false // Remove withSpan from transformations list
      }
      return true
    })

    // Extract span name from the AST transform arguments
    for (const arg of transformArgs) {
      if (arg) {
        const argText = arg.getText()
        if (argText.includes("withSpan")) {
          const match = /withSpan\s*\(\s*["']([^"']+)["']/.exec(argText)
          if (match?.[1]) {
            sourceOrderedSpanNames.push(match[1])
          } else {
            spanNameDynamic = true
          }
        }
      }
    }
    const spanNames = [...sourceOrderedSpanNames].reverse()
    const spanName = spanNames.at(-1)

    // Extract type flow through pipe chain
    let typeFlow: Array<EffectTypeSignature> | undefined
    // oxlint-disable-next-line effecttsgo/effect-try-without-catch -- failure is swallowed below
    yield* Effect.try(() => {
      const typeChecker = sourceFile.getProject().getTypeChecker()
      const flow: Array<EffectTypeSignature> = []
      // Extract initial type
      const initialSig = extractEffectTypeSignature(baseExpr, typeChecker)
      if (initialSig) flow.push(initialSig)
      // Extract type at each transform step
      for (const argNode of transformArgs) {
        if (argNode) {
          const sig = extractEffectTypeSignature(argNode, typeChecker)
          if (sig) flow.push(sig)
        }
      }
      if (flow.length > 0) typeFlow = flow
      // Type extraction can fail; leaving typeFlow unset is the fallback.
    }).pipe(Effect.ignore)

    // A pipe whose only transforms were annotations (Effect.withSpan) adds no
    // step of its own. Emitting a "Pipe (0 steps)" node between every real call
    // buries the flow; collapse to the base effect and carry the span across.
    if (filteredTransformations.length === 0) {
      // Chained annotation pipes stack: `x.pipe(withSpan('inner')).pipe(
      // withSpan('outer'))` collapses twice onto the same base, so the names
      // already on it are the inner ones. Concatenating keeps `spanNames`
      // outermost-first, which is the order `indexIR` builds span paths in;
      // overwriting would drop the inner span and lose the trace match.
      const innerSpanNames = initial.spanNames ?? (initial.spanName ? [initial.spanName] : [])
      const mergedSpanNames = [...spanNames, ...innerSpanNames]
      const innermost = mergedSpanNames.at(-1)
      return [{
        ...initial,
        ...(innermost ? { spanName: innermost } : {}),
        ...(mergedSpanNames.length > 0 ? { spanNames: mergedSpanNames } : {}),
        ...(spanNameDynamic || initial.spanNameDynamic
          ? { spanNameDynamic: true }
          : {})
      }]
    }

    const pipeNode: StaticPipeNode = {
      id: generateId(),
      type: "pipe",
      initial,
      transformations: filteredTransformations,
      ...(typeFlow ? { typeFlow } : {}),
      ...(spanName ? { spanName } : {}),
      ...(spanNames.length > 0 ? { spanNames } : {}),
      ...(spanNameDynamic ? { spanNameDynamic: true } : {})
    }
    const enrichedPipeNode: StaticPipeNode = {
      ...pipeNode,
      displayName: computeDisplayName(pipeNode),
      semanticRole: computeSemanticRole(pipeNode)
    }

    return [enrichedPipeNode]
  })

// =============================================================================
// Effect Expression Analysis
// =============================================================================

export const analyzeEffectExpression = (
  node: Node,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats,
  serviceScope?: Map<string, string>
): Effect.Effect<StaticFlowNode, AnalysisError> =>
  Effect.gen(function*() {
    const { SyntaxKind } = loadTsMorph()

    /**
     * A type assertion is not a program. Look through `as`, `satisfies`, `!`,
     * `<T>` and parentheses before deciding what this expression is, or the
     * walker stops at the wrapper and reports an unknown node.
     *
     * Auditing Effect's own source found this was the analyzer's single
     * largest resolution gap: 108 of the 141 nodes in the `Could not determine
     * effect type` bucket were `AsExpression`.
     */
    node = unwrapExpression(node)

    // `cond ? effectA : effectB` picks one of two programs. Same decision node
    // as a ternary over `yield*` in a generator; unknown if neither branch is
    // an Effect.
    if (node.getKind() === SyntaxKind.ConditionalExpression) {
      const ternary = node as ConditionalExpression
      const analyzeBranch = (branch: Node) =>
        analyzeEffectExpression(branch, sourceFile, filePath, opts, warnings, stats, serviceScope)
      const whenTrue = yield* analyzeBranch(ternary.getWhenTrue())
      const whenFalse = yield* analyzeBranch(ternary.getWhenFalse())
      if (whenTrue.type !== "unknown" || whenFalse.type !== "unknown") {
        const condition = ternary.getCondition().getText()
        const decisionNode: StaticDecisionNode = {
          id: generateId(),
          type: "decision",
          decisionId: generateId(),
          label: condition.length > 40 ? condition.slice(0, 40) + "..." : condition,
          condition,
          source: "raw-ternary",
          onTrue: [whenTrue],
          onFalse: [whenFalse],
          location: extractLocation(node, filePath, opts.includeLocations ?? false)
        }
        stats.decisionCount++
        return decisionNode
      }
    }

    // Handle function wrappers that return an Effect (common in workflow APIs)
    if (
      node.getKind() === SyntaxKind.ArrowFunction ||
      node.getKind() === SyntaxKind.FunctionExpression
    ) {
      const fnNode = node as ArrowFunction | FunctionExpression
      const body = fnNode.getBody()

      if (!body) {
        const unknownNode: StaticUnknownNode = {
          id: generateId(),
          type: "unknown",
          reason: "Function has no body",
          sourceCode: node.getText().slice(0, 100),
          location: extractLocation(
            node,
            filePath,
            opts.includeLocations ?? false
          )
        }
        stats.unknownCount++
        return unknownNode
      }

      if (body.getKind() === SyntaxKind.Block) {
        const statements = (
          body as Block
        ).getStatements()
        const returnStmt = statements.find(
          (stmt) => stmt.getKind() === SyntaxKind.ReturnStatement
        ) as ReturnStatement | undefined

        const returnedExpr = returnStmt?.getExpression()
        if (returnedExpr) {
          return yield* analyzeEffectExpression(
            returnedExpr,
            sourceFile,
            filePath,
            opts,
            warnings,
            stats,
            serviceScope
          )
        }
      } else {
        return yield* analyzeEffectExpression(
          body,
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
      }

      const opaqueNode = {
        id: generateId(),
        type: "opaque" as const,
        reason: "Function body is a non-Effect callback",
        sourceText: node.getText().slice(0, 100),
        location: extractLocation(node, filePath, opts.includeLocations ?? false)
      }
      return opaqueNode
    }

    // Handle call expressions
    if (node.getKind() === SyntaxKind.CallExpression) {
      return yield* analyzeEffectCall(
        node as CallExpression,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    // Handle property access chains (Effect.succeed(...))
    if (node.getKind() === SyntaxKind.PropertyAccessExpression) {
      const text = node.getText()
      // Fiber.roots / Fiber.getCurrentFiber — property access that yields an Effect (GAP 5)
      if (text === "Fiber.roots" || text === "Fiber.getCurrentFiber") {
        const operation: StaticFiberNode["operation"] = text === "Fiber.roots" ? "roots" : "getCurrentFiber"
        return {
          id: generateId(),
          type: "fiber",
          operation,
          isScoped: false,
          isDaemon: false,
          location: extractLocation(
            node,
            filePath,
            opts.includeLocations ?? false
          )
        }
      }
      // `x.pipe(Effect.forkScoped)`: the operator is referenced, not called, but a pipe applies it.
      // Anywhere else (`Effect.sync(() => Effect.forkChild)`) it is just a function value.
      const bareFork = BARE_FORK_OPERATIONS.get(normalizeEffectCallee(text, sourceFile))
      // Climb through `as`, `satisfies`, `!` and parens: `.pipe(Effect.forkChild as typeof Effect.forkChild)`.
      let arg: Node = node
      while (arg.getParent() && unwrapExpression(arg.getParent()!) === node) arg = arg.getParent()!
      const parent = arg.getParent()
      // `x.pipe(f)` applies every argument; `pipe(x, f)` takes its first argument as the input value.
      const pipeCallee = parent?.getKind() === SyntaxKind.CallExpression
        ? (parent as CallExpression).getExpression().getText()
        : ""
      const argIndex = pipeCallee ? (parent as CallExpression).getArguments().indexOf(arg) : -1
      const appliedByPipe = (pipeCallee.endsWith(".pipe") && argIndex >= 0) ||
        (pipeCallee === "pipe" && argIndex >= 1)
      if (bareFork && appliedByPipe) {
        return {
          id: generateId(),
          type: "fiber",
          operation: bareFork,
          isScoped: bareFork === "forkScoped",
          isDaemon: bareFork === "forkDaemon",
          location: extractLocation(node, filePath, opts.includeLocations ?? false)
        }
      }
      const objectText = (node as PropertyAccessExpression).getExpression().getText()
      const propertyName = (node as PropertyAccessExpression).getName()
      const serviceId = serviceScope?.get(objectText)
      if (serviceId) {
        const serviceEffectNode: StaticEffectNode = {
          id: generateId(),
          type: "effect",
          callee: text,
          description: "service-call",
          requiredServices: [
            {
              serviceId,
              serviceType: serviceId,
              requiredAt: extractLocation(
                node,
                filePath,
                opts.includeLocations ?? false
              ) ?? {
                filePath,
                line: 1,
                column: 0
              }
            }
          ],
          serviceCall: {
            serviceType: serviceId,
            methodName: propertyName,
            objectName: objectText
          },
          location: extractLocation(
            node,
            filePath,
            opts.includeLocations ?? false
          )
        }
        stats.totalEffects++
        if (isLikelyServiceStreamProperty(propertyName)) {
          const streamNode: StaticStreamNode = {
            id: generateId(),
            type: "stream",
            source: {
              ...serviceEffectNode,
              displayName: computeDisplayName(serviceEffectNode),
              semanticRole: computeSemanticRole(serviceEffectNode)
            },
            pipeline: [],
            constructorType: "other",
            location: extractLocation(
              node,
              filePath,
              opts.includeLocations ?? false
            )
          }
          return {
            ...streamNode,
            displayName: computeDisplayName(streamNode),
            semanticRole: computeSemanticRole(streamNode)
          }
        }
        return {
          ...serviceEffectNode,
          displayName: computeDisplayName(serviceEffectNode),
          semanticRole: computeSemanticRole(serviceEffectNode)
        }
      }

      const inferredServiceCall = tryResolveServicePropertyAccess(
        node as PropertyAccessExpression
      )
      if (inferredServiceCall) {
        const serviceEffectNode: StaticEffectNode = {
          id: generateId(),
          type: "effect",
          callee: text,
          description: "service-call",
          requiredServices: [
            {
              serviceId: inferredServiceCall.serviceType,
              serviceType: inferredServiceCall.serviceType,
              requiredAt: extractLocation(
                node,
                filePath,
                opts.includeLocations ?? false
              ) ?? {
                filePath,
                line: 1,
                column: 0
              }
            }
          ],
          serviceCall: inferredServiceCall,
          serviceMethod: {
            serviceId: inferredServiceCall.serviceType,
            methodName: inferredServiceCall.methodName
          },
          location: extractLocation(
            node,
            filePath,
            opts.includeLocations ?? false
          )
        }
        stats.totalEffects++
        if (isLikelyServiceStreamProperty(propertyName)) {
          const streamNode: StaticStreamNode = {
            id: generateId(),
            type: "stream",
            source: {
              ...serviceEffectNode,
              displayName: computeDisplayName(serviceEffectNode),
              semanticRole: computeSemanticRole(serviceEffectNode)
            },
            pipeline: [],
            constructorType: "other",
            location: extractLocation(
              node,
              filePath,
              opts.includeLocations ?? false
            )
          }
          return {
            ...streamNode,
            displayName: computeDisplayName(streamNode),
            semanticRole: computeSemanticRole(streamNode)
          }
        }
        return {
          ...serviceEffectNode,
          displayName: computeDisplayName(serviceEffectNode),
          semanticRole: computeSemanticRole(serviceEffectNode)
        }
      }

      if (isEffectCallee(text, getAliasesForFile(sourceFile), sourceFile)) {
        const effectNode: StaticEffectNode = {
          id: generateId(),
          type: "effect",
          callee: normalizeEffectCallee(text, sourceFile),
          location: extractLocation(
            node,
            filePath,
            opts.includeLocations ?? false
          )
        }
        stats.totalEffects++
        return effectNode
      }
    }

    // Handle identifier references
    if (node.getKind() === SyntaxKind.Identifier) {
      const isServiceTag = isServiceTagType(node)
      const effectNode: StaticEffectNode = {
        id: generateId(),
        type: "effect",
        callee: node.getText(),
        ...(isServiceTag === undefined ? {} : { isServiceTag }),
        location: extractLocation(
          node,
          filePath,
          opts.includeLocations ?? false
        )
      }
      stats.totalEffects++
      return effectNode
    }

    // Handle object literal with known Effect handler properties (match-style APIs)
    if (node.getKind() === SyntaxKind.ObjectLiteralExpression) {
      const objLit = node as ObjectLiteralExpression
      const HANDLER_PROPS = new Set(["onNone", "onSome", "onFailure", "onSuccess", "onLeft", "onRight"])
      const props = objLit.getProperties()
      const handlerEntries: Array<StaticFlowNode> = []
      let hasKnownHandler = false

      for (const prop of props) {
        if (prop.getKind() !== SyntaxKind.PropertyAssignment) continue
        const assignment = prop as PropertyAssignment
        const propName = assignment.getName()
        if (!HANDLER_PROPS.has(propName)) continue
        hasKnownHandler = true
        const initializer = assignment.getInitializer()
        if (initializer) {
          const analyzed = yield* analyzeEffectExpression(
            initializer,
            sourceFile,
            filePath,
            opts,
            warnings,
            stats,
            serviceScope
          )
          handlerEntries.push(analyzed)
        }
      }

      if (hasKnownHandler && handlerEntries.length > 0) {
        return handlerEntries.length === 1 ? handlerEntries[0]! : {
          id: generateId(),
          type: "parallel",
          callee: "match-handlers",
          mode: "sequential" as const,
          children: handlerEntries,
          location: extractLocation(node, filePath, opts.includeLocations ?? false)
        }
      }
    }

    // Handle tagged template expressions (e.g. sql`CREATE TABLE...`)
    // These are commonly used in Effect SQL clients and return Effects
    if (node.getKind() === SyntaxKind.TaggedTemplateExpression) {
      const taggedTemplate = node as TaggedTemplateExpression
      const tagText = taggedTemplate.getTag().getText()
      const effectNode: StaticEffectNode = {
        id: generateId(),
        type: "effect",
        callee: tagText,
        description: "side-effect",
        location: extractLocation(node, filePath, opts.includeLocations ?? false)
      }
      stats.totalEffects++
      return {
        ...effectNode,
        displayName: computeDisplayName(effectNode),
        semanticRole: "side-effect" as const
      }
    }

    // Handle yielded error instances: `yield* new SomeTaggedError(...)`
    // Common in Effect codebases where TaggedError is yieldable.
    if (node.getKind() === SyntaxKind.NewExpression) {
      const newExpr = node as NewExpression
      const ctorText = newExpr.getExpression().getText()
      const ctorName = ctorText.split(".").pop() ?? ctorText
      const type = newExpr.getType()
      const typeText = type.getText()
      // A subclass (`class PageSkipped extends Data.TaggedError(...)`) prints
      // as its own name. An instance that is both an Effect and an Error is a
      // yieldable error.
      const isYieldableError = type.getProperty("~effect/Effect") !== undefined &&
        type.getProperty("message") !== undefined
      const isErrorLike = ctorName.endsWith("Error") ||
        typeText.includes("YieldableError") ||
        typeText.includes("TaggedError") ||
        isYieldableError
      if (isErrorLike) {
        const effectNode: StaticEffectNode = {
          id: generateId(),
          type: "effect",
          callee: "Effect.fail",
          errorType: ctorName,
          description: "error-handling",
          location: extractLocation(node, filePath, opts.includeLocations ?? false)
        }
        stats.totalEffects++
        return {
          ...effectNode,
          displayName: computeDisplayName(effectNode),
          semanticRole: computeSemanticRole(effectNode)
        }
      }
    }

    // Default: unknown. Classify by node kind so the audit's "unknown node
    // reasons" histogram is actionable instead of one opaque bucket. Most of
    // these are non-Effect sub-expressions the walker reached in a position
    // that isn't an Effect program (option objects, predicates, service impls).
    const unknownReason = ((): string => {
      switch (node.getKind()) {
        case SyntaxKind.ObjectLiteralExpression:
          return "Non-Effect object literal (e.g. service impl or options argument)"
        case SyntaxKind.BinaryExpression:
        case SyntaxKind.PrefixUnaryExpression:
          return "Non-Effect predicate or boolean expression"
        case SyntaxKind.NewExpression:
          return "Unrecognized constructor (not an error-like type)"
        case SyntaxKind.PropertyAccessExpression:
        case SyntaxKind.ElementAccessExpression:
          return "Unresolved property access (not tied back to an Effect)"
        case SyntaxKind.Identifier:
          return "Unresolved identifier (not tied back to an Effect)"
        case SyntaxKind.ConditionalExpression:
          return "Non-Effect conditional expression"
        case SyntaxKind.ArrowFunction:
        case SyntaxKind.FunctionExpression:
          return "Non-Effect function expression"
        default:
          return "Could not determine effect type"
      }
    })()
    const unknownNode: StaticUnknownNode = {
      id: generateId(),
      type: "unknown",
      reason: unknownReason,
      sourceCode: node.getText().slice(0, 100),
      location: extractLocation(node, filePath, opts.includeLocations ?? false)
    }
    stats.unknownCount++
    return unknownNode
  })

export const analyzeEffectCall = (
  call: CallExpression,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats,
  serviceScope?: Map<string, string>
): Effect.Effect<StaticFlowNode, AnalysisError> =>
  Effect.gen(function*() {
    const { SyntaxKind } = loadTsMorph()
    // Source text keeps the line breaks of a wrapped member chain
    // (`deps\n  .fetchRate`), which surfaces in every label as `deps .fetchRate`.
    const callee = call.getExpression().getText().replace(/\s*\n\s*/g, "")
    const normalizedCallee = normalizeEffectCallee(callee, sourceFile)
    const calleeOperation = (/([A-Za-z_$][\w$]*)$/.exec(normalizedCallee))?.[1] ?? normalizedCallee
    const location = extractLocation(
      call,
      filePath,
      opts.includeLocations ?? false
    )

    // pipe(base, ...fns) or <base>.pipe(...fns) inside generator → analyze as pipe chain so transformations (e.g. RcRef.update) are classified
    // For method-style .pipe(), route Effect-based pipes, plus any pipe whose
    // transformations include explicit Effect.* operations (e.g. retry, timeout, catch)
    // on a non-Effect-prefixed base like `serviceCall().pipe(Effect.retry(...))`.
    const isEffectMethodPipe = callee.endsWith(".pipe") &&
      callee !== "pipe" &&
      (callee.startsWith("Effect.") || (pipeArgsIncludeEffectOp(call) && !isStreamMethodPipe(call)))
    if (
      (callee === "pipe" || isEffectMethodPipe) &&
      call.getArguments().length >= 1
    ) {
      const nodes = yield* analyzePipeChain(
        call,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
      if (nodes.length > 0 && nodes[0]) return nodes[0]
    }

    const isMethodPipe = call.getExpression().getKind() === SyntaxKind.PropertyAccessExpression &&
      (call.getExpression() as PropertyAccessExpression).getName() === "pipe"
    if (isMethodPipe) {
      const baseExpr = (call.getExpression() as PropertyAccessExpression).getExpression()
      const baseCallText = baseExpr.getKind() === SyntaxKind.CallExpression
        ? (baseExpr as CallExpression).getExpression().getText()
        : ""
      if (/\blayerProtocol[A-Za-z0-9_]*$/.test(baseCallText)) {
        const nodes = yield* analyzePipeChain(
          call,
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
        if (nodes.length > 0 && nodes[0]) return nodes[0]
      }
      if (baseCallText.startsWith("Stream.") || isStreamMethodPipe(call)) {
        return yield* analyzeStreamCall(
          call,
          "Stream.pipe",
          sourceFile,
          filePath,
          opts,
          warnings,
          stats,
          serviceScope
        )
      }
    }

    // Context.pick / Context.omit are pure operations (not Effects) but are useful
    // to preserve context-shaping steps inside Effect.gen bodies.
    if (
      normalizedCallee === "Context.pick" ||
      normalizedCallee === "Context.omit"
    ) {
      const effectNode: StaticEffectNode = {
        id: generateId(),
        type: "effect",
        callee: normalizedCallee,
        description: "context",
        location
      }
      stats.totalEffects++
      return {
        ...effectNode,
        displayName: computeDisplayName(effectNode),
        semanticRole: computeSemanticRole(effectNode)
      }
    }

    if (normalizedCallee.startsWith("Layer.")) {
      return yield* analyzeLayerCall(
        call,
        normalizedCallee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    // Protocol client factories often return layers that are then composed via Layer.provide(...)
    // e.g. RpcClient.layerProtocolHttp(...).pipe(Layer.provide([...])).
    if (/\blayerProtocol[A-Za-z0-9_]*$/.test(normalizedCallee)) {
      const layerNode: StaticLayerNode = {
        id: generateId(),
        type: "layer",
        name: normalizedCallee,
        operations: [],
        isMerged: false,
        location
      }
      return {
        ...layerNode,
        displayName: computeDisplayName(layerNode),
        semanticRole: computeSemanticRole(layerNode)
      }
    }

    if (normalizedCallee.startsWith("Stream.")) {
      return yield* analyzeStreamCall(
        call,
        normalizedCallee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    if (normalizedCallee.startsWith("Channel.")) {
      return yield* analyzeChannelCall(
        call,
        normalizedCallee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (callee.startsWith("Sink.")) {
      return yield* analyzeSinkCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    const isConcurrencyPrimitiveCallee = callee.startsWith("Queue.") ||
      callee.startsWith("PubSub.") ||
      callee.startsWith("Deferred.") ||
      callee.startsWith("Semaphore.") ||
      callee.startsWith("Mailbox.") ||
      callee.startsWith("SubscriptionRef.") ||
      callee.startsWith("RateLimiter.") ||
      callee.startsWith("PartitionedSemaphore.") ||
      callee.startsWith("FiberHandle.") ||
      callee.startsWith("FiberSet.") ||
      callee.startsWith("FiberMap.") ||
      callee.startsWith("Cache.") ||
      callee.startsWith("ScopedCache.") ||
      callee.startsWith("RcRef.") ||
      callee.includes(".RcRef.") ||
      callee.startsWith("RcMap.") ||
      callee.includes(".RcMap.") ||
      callee.startsWith("Reloadable.") ||
      callee.includes(".Reloadable.") ||
      callee.includes("makeLatch") ||
      callee.includes("Latch.")
    if (isConcurrencyPrimitiveCallee) {
      return yield* analyzeConcurrencyPrimitiveCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (FIBER_PATTERNS.some((p) => callee.includes(p) || callee.startsWith(p))) {
      return yield* analyzeFiberCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (INTERRUPTION_PATTERNS.some((p) => callee.includes(p))) {
      return yield* analyzeInterruptionCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    // Handle different Effect patterns
    if (callee.includes(".all") || callee === "all") {
      return yield* analyzeParallelCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    if (callee.includes(".race") || callee === "race") {
      return yield* analyzeRaceCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (ERROR_HANDLER_PATTERNS.some((pattern) => callee.includes(pattern))) {
      return yield* analyzeErrorHandlerCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    if (callee.includes(".retry")) {
      return yield* analyzeRetryCall(
        call,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (callee.includes(".timeout")) {
      return yield* analyzeTimeoutCall(
        call,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    const resourceOps = new Set([
      "acquireRelease",
      "acquireUseRelease",
      "ensuring",
      "addFinalizer",
      "onExit",
      "onError",
      "parallelFinalizers",
      "sequentialFinalizers",
      "finalizersMask",
      "using",
      "withEarlyRelease"
    ])
    const resourceOpPrefixes = ["acquireRelease", "acquireUseRelease"] as const
    const isResourceOp = (op: string) => resourceOps.has(op) || resourceOpPrefixes.some((p) => op.startsWith(p))
    if (calleeOperation === "pipe" && call.getExpression().getKind() === SyntaxKind.PropertyAccessExpression) {
      const propAccess = call.getExpression() as PropertyAccessExpression
      const baseExpr = propAccess.getExpression()
      if (baseExpr.getKind() === SyntaxKind.CallExpression) {
        const baseCall = baseExpr as CallExpression
        const baseCallee = baseCall.getExpression().getText()
        const baseOperation = (/([A-Za-z_$][\w$]*)$/.exec(baseCallee))?.[1] ?? baseCallee
        if (isResourceOp(baseOperation)) {
          return yield* analyzeResourceCall(
            baseCall,
            baseOperation,
            sourceFile,
            filePath,
            opts,
            warnings,
            stats,
            serviceScope
          )
        }
      }
    }
    if (isResourceOp(calleeOperation)) {
      return yield* analyzeResourceCall(
        call,
        calleeOperation,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    // Match CONDITIONAL_PATTERNS against the final method name, not the full callee text
    const conditionalOp = `.${calleeOperation}`
    if (CONDITIONAL_PATTERNS.some((pattern) => conditionalOp === pattern || callee.endsWith(pattern))) {
      return yield* analyzeConditionalCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    const isSchemaOp = SCHEMA_OPS.some((op) => callee.startsWith(op) || normalizedCallee.startsWith(op))

    // Match COLLECTION_PATTERNS against the final method name (calleeOperation), not
    // the full callee text which can contain arbitrary source code from curried functions.
    const collectionOp = `.${calleeOperation}`
    if (!isSchemaOp && COLLECTION_PATTERNS.some((pattern) => collectionOp === pattern || callee.endsWith(pattern))) {
      return yield* analyzeLoopCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (isTransformCall(callee)) {
      return yield* analyzeTransformCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats,
        serviceScope
      )
    }

    if (isMatchCall(callee)) {
      return analyzeMatchCall(call, callee, filePath, opts)
    }

    if (isCauseCall(callee)) {
      return yield* analyzeCauseCall(
        call,
        callee,
        sourceFile,
        filePath,
        opts,
        warnings,
        stats
      )
    }

    if (isExitCall(callee)) {
      return analyzeExitCall(call, callee, filePath, opts)
    }

    if (isScheduleCall(callee)) {
      return yield* analyzeScheduleCall(call, callee, filePath, opts)
    }

    // Default effect node
    stats.totalEffects++

    // Effect.sync/promise/async callback body (one level only)
    let callbackBody: ReadonlyArray<StaticFlowNode> | undefined
    let usePattern: StaticEffectNode["usePattern"]
    const CONSTRUCTOR_CALLBACK_CALLEES = [
      "Effect.sync",
      "Effect.promise",
      "Effect.callback",
      "Effect.asyncEffect",
      "Effect.callback",
      "Effect.tryPromise",
      "Effect.suspend"
    ]
    const isConstructorWithCallback = CONSTRUCTOR_CALLBACK_CALLEES.some((c) => callee.includes(c)) &&
      call.getArguments().length > 0 &&
      call.getArguments()[0]
    let asyncCallback: StaticEffectNode["asyncCallback"]
    if (isConstructorWithCallback) {
      const firstArg = call.getArguments()[0]!
      const { SyntaxKind } = loadTsMorph()
      const isFn = firstArg.getKind() === SyntaxKind.ArrowFunction ||
        firstArg.getKind() === SyntaxKind.FunctionExpression
      if (isFn) {
        const fn = firstArg as
          | ArrowFunction
          | FunctionExpression
        const body = fn.getBody()
        const innerNodes: Array<StaticFlowNode> = []
        if (body) {
          if (body.getKind() === SyntaxKind.Block) {
            const block = body as Block
            for (const stmt of block.getStatements()) {
              if (stmt.getKind() === SyntaxKind.ReturnStatement) {
                const retExpr = (stmt as ReturnStatement).getExpression()
                if (retExpr && isEffectCallee(retExpr.getText(), getAliasesForFile(sourceFile), sourceFile)) {
                  const analyzed = yield* analyzeEffectExpression(
                    retExpr,
                    sourceFile,
                    filePath,
                    opts,
                    warnings,
                    stats,
                    undefined
                  )
                  innerNodes.push(analyzed)
                }
              } else if (stmt.getKind() === SyntaxKind.ExpressionStatement) {
                const expr = (stmt as ExpressionStatement).getExpression()
                if (
                  expr.getKind() === SyntaxKind.CallExpression &&
                  isEffectLikeCallExpression(
                    expr as CallExpression,
                    sourceFile,
                    getAliasesForFile(sourceFile),
                    opts.knownEffectInternalsRoot
                  )
                ) {
                  const analyzed = yield* analyzeEffectExpression(
                    expr,
                    sourceFile,
                    filePath,
                    opts,
                    warnings,
                    stats,
                    undefined
                  )
                  innerNodes.push(analyzed)
                }
              }
            }
          } else {
            if (isEffectCallee(body.getText(), getAliasesForFile(sourceFile), sourceFile)) {
              const analyzed = yield* analyzeEffectExpression(
                body,
                sourceFile,
                filePath,
                opts,
                warnings,
                stats,
                undefined
              )
              innerNodes.push(analyzed)
            }
          }
        }
        if (innerNodes.length > 0) callbackBody = innerNodes

        // Effect.callback/asyncEffect: resume/canceller patterns (GAP async callback interop)
        if (
          callee.includes("Effect.callback") ||
          callee.includes("Effect.asyncEffect") ||
          callee.includes("Effect.callback")
        ) {
          const resumeParamName = fn.getParameters()[0]?.getName?.() ?? "resume"
          let resumeCallCount = 0
          const visit = (node: Node) => {
            if (node.getKind() === SyntaxKind.CallExpression) {
              const callNode = node as CallExpression
              const expr = callNode.getExpression()
              if (
                expr.getKind() === SyntaxKind.Identifier &&
                (expr as Identifier).getText() === resumeParamName
              ) {
                resumeCallCount++
              }
            }
            node.getChildren().forEach(visit)
          }
          if (body) visit(body)
          let returnsCanceller = false
          if (body?.getKind() === SyntaxKind.Block) {
            const block = body as Block
            for (const stmt of block.getStatements()) {
              if (stmt.getKind() === SyntaxKind.ReturnStatement) {
                const retExpr = (stmt as ReturnStatement).getExpression()
                if (retExpr) {
                  const k = retExpr.getKind()
                  if (
                    k === SyntaxKind.ArrowFunction ||
                    k === SyntaxKind.FunctionExpression
                  ) {
                    returnsCanceller = true
                    break
                  }
                }
              }
            }
          } else if (
            body &&
            (body.getKind() === SyntaxKind.ArrowFunction ||
              body.getKind() === SyntaxKind.FunctionExpression)
          ) {
            returnsCanceller = true
          }
          asyncCallback = {
            resumeParamName,
            resumeCallCount,
            returnsCanceller
          }

          if (callee.includes("Effect.callback")) {
            const handlerSummaries = yield* summarizeNamedCallbackHandlers(
              fn,
              sourceFile,
              filePath,
              opts,
              warnings,
              stats,
              resumeParamName
            )
            if (handlerSummaries && handlerSummaries.length > 0) {
              callbackBody = handlerSummaries
            }
          }
        }
      }
    }

    if (call.getExpression().getKind() === SyntaxKind.PropertyAccessExpression) {
      const propAccess = call.getExpression() as PropertyAccessExpression
      if (propAccess.getName() === "use") {
        const callbackArg = call.getArguments().find(
          (arg) =>
            arg.getKind() === SyntaxKind.ArrowFunction ||
            arg.getKind() === SyntaxKind.FunctionExpression
        )
        if (callbackArg) {
          const callbackFn = callbackArg as ArrowFunction | FunctionExpression
          const callbackNodes = buildCallbackSummaryNodes(
            callbackFn,
            filePath,
            opts.includeLocations ?? false
          )
          if (callbackNodes) {
            callbackBody = [...(callbackBody ?? []), ...callbackNodes]
          }
          const wrapperExpr = propAccess.getExpression().getText()
          usePattern = {
            wrapperName: serviceScope?.get(wrapperExpr) ?? wrapperExpr,
            callbackKind: classifyUseCallbackKind(callbackFn)
          }
        }
      }
    }

    // Extract JSDoc from the call statement
    const effectJSDoc = extractJSDocDescription(call)

    // Extract type signature and service requirements
    const typeChecker = sourceFile.getProject().getTypeChecker()
    const typeSignature = extractEffectTypeSignature(call, typeChecker)
    const requiredServices = extractServiceRequirements(call, typeChecker)

    // Try to identify service method calls
    const serviceCall = tryResolveServiceCall(call, sourceFile)

    // Resolve serviceMethod from generator scope or requiredServices fallback
    let serviceMethod: StaticEffectNode["serviceMethod"]
    const expr = call.getExpression()
    if (expr.getKind() === loadTsMorph().SyntaxKind.PropertyAccessExpression) {
      const propAccess = expr as PropertyAccessExpression
      const objectText = propAccess.getExpression().getText()
      const methodName = propAccess.getName()
      if (serviceScope) {
        const serviceId = serviceScope.get(objectText)
        if (serviceId) serviceMethod = { serviceId, methodName }
      }
      if (!serviceMethod && requiredServices?.length === 1 && requiredServices[0]) {
        serviceMethod = { serviceId: requiredServices[0].serviceId, methodName }
      }
    }

    // Effect.provide: infer provideKind from context arg (GAP 6: Runtime vs Layer/Context)
    // Two forms: Effect.provide(effect, layer) → 2 args, layer is args[1]; pipe(effect, Effect.provide(layer)) → 1 arg, layer is args[0]
    let provideKind: StaticEffectNode["provideKind"]
    if (
      callee === "Effect.provide" ||
      (callee.startsWith("Effect.") && callee.includes(".provide") && !callee.includes("provideService"))
    ) {
      const args = call.getArguments()
      const contextArgText = (args.length >= 2 ? args[1] : args[0])?.getText() ?? ""
      if (
        /Runtime\.|defaultRuntime|\.runSync|\.runPromise|\.runFork|\.runCallback/.test(contextArgText) ||
        /^\s*runtime\s*$|^\s*rt\s*$/i.test(contextArgText.trim())
      ) {
        provideKind = "runtime"
      } else if (contextArgText.includes("Layer.")) {
        provideKind = "layer"
      } else {
        provideKind = "context"
      }
    }

    // Determine constructorKind
    let constructorKind: StaticEffectNode["constructorKind"]
    if (
      callee.endsWith(".sync") || callee.endsWith(".succeed") || callee.endsWith(".fail") || callee.endsWith(".try") ||
      callee.endsWith(".suspend")
    ) constructorKind = "sync"
    else if (callee.endsWith(".promise")) constructorKind = "promise"
    else if (callee.endsWith(".async") || callee.endsWith(".asyncEffect")) constructorKind = "async"
    else if (callee.endsWith(".callback")) constructorKind = "callback"
    else if (callee.endsWith(".never")) constructorKind = "never"
    else if (callee.endsWith(".void")) constructorKind = "void"
    else if (callee.endsWith(".fromNullable")) constructorKind = "fromNullable"
    else if (callee.endsWith(".fn")) constructorKind = "fn"
    else if (callee.endsWith(".fnUntraced")) constructorKind = "fnUntraced"

    // Extract FiberRef built-in name
    let fiberRefName: string | undefined
    const KNOWN_FIBER_REFS = [
      "currentConcurrency",
      "currentLogLevel",
      "currentScheduler",
      "currentTracerEnabled",
      "currentLogSpan",
      "currentLogAnnotations",
      "currentContext",
      "currentRequestBatching",
      "currentMaxOpsBeforeYield",
      "currentSupervisor",
      "currentMetricLabels",
      "interruptedCause",
      "unhandledLogLevel"
    ] as const
    for (const refName of KNOWN_FIBER_REFS) {
      if (callee.includes(refName)) {
        fiberRefName = refName
        break
      }
    }

    // Extract Effect.fn traced name
    let tracedName: string | undefined
    if (constructorKind === "fn" || constructorKind === "fnUntraced") {
      const args = call.getArguments()
      if (args.length > 0) {
        const firstArg = args[0]!.getText()
        const strMatch = /^["'`](.+?)["'`]$/.exec(firstArg)
        if (strMatch) tracedName = strMatch[1]
      }
    }

    if (
      constructorKind === undefined &&
      call.getExpression().getKind() === loadTsMorph().SyntaxKind.CallExpression
    ) {
      const innerCall = call.getExpression() as CallExpression
      const innerCallee = innerCall.getExpression().getText()
      if (innerCallee.endsWith(".fn") || innerCallee.endsWith(".fnUntraced")) {
        constructorKind = innerCallee.endsWith(".fnUntraced") ? "fnUntraced" : "fn"
        const fnArgs = innerCall.getArguments()
        if (fnArgs.length > 0) {
          const firstArg = fnArgs[0]!.getText()
          const strMatch = /^["'`](.+?)["'`]$/.exec(firstArg)
          if (strMatch) tracedName = strMatch[1]
        }
      }
    }

    const wrappedCall = LIFTING_CALLEES.has(normalizedCallee) ? liftedCallName(call) : undefined
    const wrappedAssignment = LIFTING_CALLEES.has(normalizedCallee) && !wrappedCall
      ? liftedAssignmentTarget(call)
      : undefined

    const filteredRequiredServices = requiredServices?.filter(
      (service) => !isEffectRuntimePrimitive(service.serviceId)
    )

    const effectNode: StaticEffectNode = {
      id: generateId(),
      type: "effect",
      callee: normalizedCallee,
      description: usePattern
        ? `use-pattern (${usePattern.callbackKind})`
        : serviceCall || serviceMethod
        ? "service-call"
        : getSemanticDescriptionWithAliases(normalizedCallee, getAliasesForFile(sourceFile)),
      location,
      jsdocDescription: effectJSDoc,
      jsdocTags: extractJSDocTags(call),
      typeSignature,
      requiredServices: filteredRequiredServices,
      serviceCall,
      serviceMethod,
      ...(usePattern ? { usePattern } : {}),
      callbackBody,
      ...(asyncCallback ? { asyncCallback } : {}),
      ...(provideKind ? { provideKind } : {}),
      ...(constructorKind ? { constructorKind } : {}),
      ...(fiberRefName ? { fiberRefName } : {}),
      ...(tracedName ? { tracedName } : {}),
      ...(wrappedCall ? { wrappedCall } : {}),
      ...(wrappedAssignment ? { wrappedAssignment } : {})
    }
    // A repeat is only as clear as its schedule, the last argument in both call forms.
    const repeatSchedule = normalizedCallee.endsWith(".repeat") ? call.getArguments().at(-1)?.getText() : undefined
    const enrichedEffectNode: StaticEffectNode = {
      ...effectNode,
      displayName: repeatSchedule ? `repeat(${repeatSchedule.replace(/\s+/g, " ")})` : computeDisplayName(effectNode),
      semanticRole: computeSemanticRole(effectNode)
    }
    return enrichedEffectNode
  })

/** Constructors that lift one promise-returning or throwing call into an Effect. */
const LIFTING_CALLEES = new Set(["Effect.tryPromise", "Effect.promise", "Effect.try", "Effect.sync"])

/**
 * The call a lifting constructor wraps: `wallet.getBalance` in
 * `Effect.tryPromise({ try: () => wallet.getBalance(id), catch })` or
 * `Effect.tryPromise(() => wallet.getBalance(id))`.
 */
const liftedCallName = (call: CallExpression): string | undefined => {
  const { Node: TsNode } = loadTsMorph()
  const returned = liftedResult(call)
  if (!returned) return undefined
  let inner = unwrapExpression(returned)
  if (TsNode.isAwaitExpression(inner)) inner = unwrapExpression(inner.getExpression())
  if (!TsNode.isCallExpression(inner)) return undefined
  const name = inner.getExpression().getText()
  return /^[\w$.]+$/.test(name) ? name : undefined
}

/**
 * The thunk a lifting constructor runs: the first argument, or its `try`
 * property in the `{ try, catch }` form.
 */
const liftedThunk = (call: CallExpression): Node | undefined => {
  const { Node: TsNode } = loadTsMorph()
  let thunk: Node | undefined = call.getArguments()[0]
  if (thunk && TsNode.isObjectLiteralExpression(thunk)) {
    const tryProp = thunk.getProperty("try")
    thunk = tryProp && TsNode.isPropertyAssignment(tryProp) ? tryProp.getInitializer() : tryProp
  }
  return thunk
}

/** The expression a lifted thunk evaluates to, when the thunk is a function. */
const liftedResult = (call: CallExpression): Node | undefined => {
  const { Node: TsNode } = loadTsMorph()
  const thunk = liftedThunk(call)
  if (
    !thunk ||
    !(TsNode.isArrowFunction(thunk) || TsNode.isFunctionExpression(thunk) || TsNode.isMethodDeclaration(thunk))
  ) {
    return undefined
  }
  const body = thunk.getBody()
  return body && TsNode.isBlock(body) ? blockResult(body.getStatements()) : body
}

/**
 * The field a lifted thunk assigns when its body is one assignment:
 * `ledger.balances` in `Effect.sync(() => { ledger.balances = snapshot })`.
 */
const liftedAssignmentTarget = (call: CallExpression): string | undefined => {
  const { Node: TsNode, SyntaxKind } = loadTsMorph()
  const result = liftedResult(call)
  if (!result) return undefined
  const expr = unwrapExpression(result)
  if (!TsNode.isBinaryExpression(expr) || expr.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) {
    return undefined
  }
  const target = expr.getLeft().getText()
  return /^[\w$.]+$/.test(target) ? target : undefined
}

/**
 * The expression a block body hands back: its `return` value, or the call in a
 * block that is a single statement, as in `Effect.sync(() => { release(c) })`.
 */
const blockResult = (statements: ReadonlyArray<Node>): Node | undefined => {
  const { Node: TsNode } = loadTsMorph()
  const returned = statements.find(TsNode.isReturnStatement)?.getExpression()
  if (returned) return returned
  const [only] = statements
  return statements.length === 1 && only && TsNode.isExpressionStatement(only) ? only.getExpression() : undefined
}

/**
 * Try to resolve a service method call from a CallExpression.
 * Returns metadata if the callee is `obj.method()` where `obj` has a
 * known, non-built-in type — indicating a yielded service method call.
 */
const tryResolveServiceCall = (
  call: CallExpression,
  sourceFile: SourceFile
): StaticEffectNode["serviceCall"] => {
  const { SyntaxKind } = loadTsMorph()
  const expr = call.getExpression()

  // Must be a property access (obj.method form)
  if (expr.getKind() !== SyntaxKind.PropertyAccessExpression) return undefined

  const propAccess = expr as PropertyAccessExpression
  const objExpr = propAccess.getExpression()
  const methodName = propAccess.getName()
  const objectName = objExpr.getText()

  // `.pipe` is Effect's Pipeable protocol (Effect, Stream, Layer, Option...), never a service method: the
  // receiver's type is a data type, and naming it would list `Stream` as a required service.
  if (methodName === "pipe") return undefined

  // Skip if first segment is a known Effect/JS namespace (resolve aliases first)
  const firstSegment = objectName.split(".")[0] ?? objectName
  if (KNOWN_EFFECT_NAMESPACES.has(firstSegment)) return undefined
  // Resolve aliases: e.g. "M" -> "Match", "S" -> "Schema"
  const normalized = normalizeEffectCallee(objectName, sourceFile)
  const normalizedFirstSegment = normalized.split(".")[0] ?? normalized
  if (KNOWN_EFFECT_NAMESPACES.has(normalizedFirstSegment)) return undefined

  // `Repo.find(id)` on `import * as Repo` calls a module's export, not a service method.
  if (isModuleNamespace(objExpr)) return undefined

  try {
    const type = objExpr.getType()
    const symbol = type.getSymbol() ?? type.getAliasSymbol()
    if (!symbol) return undefined
    // A static call on a class by name (`Render.decode(body)`) is a service call only when the
    // class is a tag, and every tag carries its `key`. A value that happens to be a class
    // (`const driver = yield* DriverService`) is whatever the service handed over.
    const named = objExpr.getSymbol()
    const namesClass = (named?.getAliasedSymbol() ?? named)?.getDeclarations()
      .some((declaration) => declaration.getKind() === SyntaxKind.ClassDeclaration)
    if (namesClass === true && !type.getProperty("key")) return undefined

    const typeName = symbol.getName()
    // Skip anonymous structural types, built-ins, and error sentinels
    if (
      !typeName ||
      typeName === "__type" ||
      typeName === "unknown" ||
      typeName === "any" ||
      BUILT_IN_TYPE_NAMES.has(typeName)
    ) {
      return undefined
    }

    return { serviceType: typeName, methodName, objectName }
  } catch {
    return undefined
  }
}

// =============================================================================
// Specific Pattern Analysis
// =============================================================================

const nonEmpty = <A>(items: ReadonlyArray<A>): ReadonlyArray<A> | undefined => items.length > 0 ? items : undefined

const analyzeLayerCall = (
  call: CallExpression,
  rawCallee: string,
  sourceFile: SourceFile,
  filePath: string,
  opts: Required<AnalyzerOptions>,
  warnings: Array<AnalysisWarning>,
  stats: AnalysisStats
): Effect.Effect<StaticLayerNode, AnalysisError> =>
  Effect.gen(function*() {
    const args = call.getArguments()
    const operations: Array<StaticFlowNode> = []
    const { SyntaxKind } = loadTsMorph()

    // `Layer.effect(Tag, make).pipe(Layer.provide(dep))` arrives here with the whole base call as
    // its callee text. Operator checks on that text would read the base's arguments as operators
    // and the pipe's first argument as the tag, so a pipe is its base followed by its arguments.
    const callTarget = call.getExpression()
    const pipeBase = callTarget.getKind() === SyntaxKind.PropertyAccessExpression &&
        (callTarget as PropertyAccessExpression).getName() === "pipe"
      ? (callTarget as PropertyAccessExpression).getExpression()
      : undefined
    const callee = pipeBase ? "Layer.pipe" : rawCallee
    // The piped layer is still its base: it provides the same services, with the same lifecycle.
    let baseLayer: StaticLayerNode | undefined
    if (pipeBase) {
      const base = yield* analyzeEffectExpression(pipeBase, sourceFile, filePath, opts, warnings, stats)
      operations.push(base)
      if (base.type === "layer") baseLayer = base
    }

    if (args.length > 0 && args[0]) {
      const firstArg = args[0]
      const isMergeAll = callee.includes("mergeAll") &&
        firstArg.getKind() === SyntaxKind.ArrayLiteralExpression

      if (isMergeAll) {
        const elements = (
          firstArg as ArrayLiteralExpression
        ).getElements()
        for (const elem of elements) {
          const analyzed = yield* analyzeEffectExpression(
            elem,
            sourceFile,
            filePath,
            opts,
            warnings,
            stats
          )
          operations.push(analyzed)
        }
      } else {
        for (const arg of args) {
          if (!arg) continue
          const toAnalyze = resolveIdentifierToLayerInitializer(arg)
          const argSourceFile = toAnalyze.getSourceFile()
          const analyzed = yield* analyzeEffectExpression(
            toAnalyze,
            argSourceFile,
            argSourceFile.getFilePath(),
            opts,
            warnings,
            stats
          )
          operations.push(analyzed)
        }
      }
    }

    const isMerged = callee.includes("merge") || callee.includes("mergeAll")

    let lifecycle: LayerLifecycle | undefined
    if (baseLayer?.lifecycle) lifecycle = baseLayer.lifecycle
    else if (callee.includes("fresh")) lifecycle = "fresh"
    else if (callee.includes("memoize")) lifecycle = "memoized"
    else if (callee.includes("scoped")) lifecycle = "scoped"
    else lifecycle = "default"

    // Layer error-handling / utility ops — track as semantic description on the node
    // These don't change the primitive provides/requires but are important to detect:
    // catch, orDie, orElse, retry, tap, mapError, build, launch, toRuntime,
    // passthrough, project, flatMap, flatten, annotateLogs, annotateSpans,
    // setConfigProvider, setClock, setTracer, locally, withSpan

    // the Layer function alone: `Layer.provide(dep)(base)` is a call to `provide`
    const operation = callee.replace(/^Layer\./, "").split("(")[0] ?? ""
    const provides: Array<string> = [...(baseLayer?.provides ?? [])]
    // Helper: extract one or more tag names from an arg.
    const extractTagNames = (node: Node): Array<string> => {
      if (node.getKind() === SyntaxKind.ArrayLiteralExpression) {
        const items = (node as ArrayLiteralExpression).getElements()
        return items.flatMap((item) => extractTagNames(item))
      }
      if (node.getKind() === SyntaxKind.CallExpression) {
        const callNode = node as CallExpression
        const callExpr = callNode.getExpression().getText()
        if (callExpr.startsWith("Layer.") && callNode.getArguments().length > 0) {
          const first = callNode.getArguments()[0]
          if (first) return extractTagNames(first)
        }
      }
      if (node.getKind() === SyntaxKind.Identifier) {
        return [(node as Identifier).getText()]
      }
      if (node.getKind() === SyntaxKind.PropertyAccessExpression) {
        // e.g. SomeService.Default → 'SomeService'
        const pae = node as PropertyAccessExpression
        const obj = pae.getExpression()
        // `Sql.SqlClient` on a module namespace → 'SqlClient': the tag is the member
        if (isModuleNamespace(obj) && /^[A-Z]/.test(pae.getName())) return [pae.getName()]
        if (obj.getKind() === SyntaxKind.Identifier) {
          return [(obj as Identifier).getText()]
        }
        return [pae.getText().split(".")[0] ?? pae.getText()]
      }
      return []
    }

    // Layer.succeed(Tag, value) / Layer.sync(Tag, fn) / Layer.effect(Tag, eff) / Layer.scoped(Tag, eff)
    if (makesService(callee) && args[0]) {
      provides.push(...extractTagNames(args[0]))
    }
    // Layer.provide / Layer.provideMerge — method call: outerLayer.pipe(Layer.provide(innerLayer))
    // In this case, callee is Layer.provide or Layer.provideMerge
    // The first arg is the layer being provided (i.e., the dependency)
    const isProvideCall = isProvideOperation(operation)

    // Layer.provide(base, dep) [2-arg]: the composed layer provides what base (args[0]) does
    const twoArgProvide = isProvideCall && args.length >= 2
    if (twoArgProvide && args[0]) {
      provides.push(...extractTagNames(args[0]))
    }
    // Layer.provideService(tag, value) — provides a service inline
    if (operation === "provideService" && args[0]) {
      provides.push(...extractTagNames(args[0]))
    }
    // What is fed to the base: the provide steps of a pipe, or the second argument's layers.
    const fed = pipeBase
      ? layerNodes(operations.slice(1)).filter((op) => isProvideOperation(op.operation))
      : twoArgProvide
      ? layerNodes(operations.slice(1))
      : []
    const requiresSet = layerRequires(operations, fed, pipeBase !== undefined || twoArgProvide)
    // `Layer.provide(dep)` on its own is a step, not a layer: it provides what it feeds to whatever
    // it is applied to.
    if (isProvideCall && args.length === 1 && args[0]) {
      const fedArgs = args[0].getKind() === SyntaxKind.ArrayLiteralExpression
        ? (args[0] as ArrayLiteralExpression).getElements()
        : [args[0]]
      // A layer says what it provides in its type, not its name (`FetchHttpClient.layer`, or a
      // variable holding it). Without a type, a bare identifier is only a variable name.
      const fedProvides = (node: Node): ReadonlyArray<string> =>
        extractLayerServices(node)?.provides ?? (node.getKind() === SyntaxKind.Identifier ? [] : extractTagNames(node))
      provides.push(...layerNodes(operations).flatMap((layer) => layer.provides ?? []), ...fedArgs.flatMap(fedProvides))
    }
    // provideMerge also passes on what was fed in
    const merged = pipeBase
      ? fed.filter((op) => op.operation === "provideMerge")
      : operation === "provideMerge"
      ? fed
      : []
    provides.push(...merged.flatMap((layer) => layer.provides ?? []))

    // The layer's own type, where it resolves, says what it provides and requires; the reading of
    // the call above is the fallback.
    const fromType = extractLayerServices(call)

    // Extract a semantic name for utility Layer ops
    const layerOpName = callee.replace(/^Layer\./, "").replace(/^[a-zA-Z]+\./, "")
    const UTILITY_LAYER_OPS = new Set([
      "catch",
      "catchCause",
      "orDie",
      "orElse",
      "retry",
      "tap",
      "mapError",
      "mapErrorCause",
      "build",
      "launch",
      "toRuntime",
      "passthrough",
      "project",
      "flatMap",
      "flatten",
      "annotateLogs",
      "annotateSpans",
      "setConfigProvider",
      "setClock",
      "setTracer",
      "locally",
      "withSpan",
      "withLogger",
      "withTracer",
      "withClock",
      "mock",
      "suspend",
      "unwrapEffect",
      "unwrapScoped"
    ])
    let layerName = UTILITY_LAYER_OPS.has(layerOpName) ? `Layer.${layerOpName}` : undefined
    if (layerOpName === "unwrapEffect" && operations.some((op) => op.type === "generator")) {
      layerName = "Layer.unwrapEffect(gen)"
    }

    // GAP Layer.MemoMap: dedicated memo-map analysis
    const isMemoMap = callee.includes("MemoMap") ||
      operations.some(
        (op) => op.type === "layer" && op.isMemoMap === true
      )

    const layerNode: StaticLayerNode = {
      id: generateId(),
      type: "layer",
      name: layerName,
      operations,
      isMerged,
      operation,
      provides: nonEmpty(fromType?.provides ?? [...new Set(provides)]),
      requires: nonEmpty(Array.from(fromType?.requires ?? requiresSet).sort()),
      lifecycle,
      ...(isMemoMap ? { isMemoMap: true } : {}),
      location: extractLocation(
        call,
        filePath,
        opts.includeLocations ?? false
      )
    }
    return {
      ...layerNode,
      displayName: computeDisplayName(layerNode),
      semanticRole: computeSemanticRole(layerNode)
    }
  })
