/**
 * Type Signature Extractor
 *
 * Uses ts-morph's TypeChecker to extract Effect type parameters:
 * - A (Success type)
 * - E (Error type)
 * - R (Requirements/Context type)
 */

import type { CallExpression, Node, PropertyAccessExpression, Type, TypeChecker, VariableDeclaration } from "ts-morph"
import { loadTsMorph } from "./ts-morph-loader"
import type {
  CauseTypeSignature,
  EffectTypeSignature,
  LayerTypeSignature,
  ScheduleTypeSignature,
  ServiceRequirement,
  SourceLocation,
  StreamTypeSignature
} from "./types"

// =============================================================================
// Type Extraction
// =============================================================================

/** Regex to parse Effect<A, E, R> from type text when Type API fails */
const EFFECT_TYPE_REGEX_3 = /Effect(?:\.Effect)?<([^,]+),\s*([^,]+),\s*([^>]+)>/
/** Regex to parse Effect<A, E> (2 params, R defaults to never) */
const EFFECT_TYPE_REGEX_2 = /Effect(?:\.Effect)?<([^,>]+),\s*([^,>]+)>/

/**
 * Read `_tag` string literals off an error type (including unions).
 * `Data.TaggedError("NOT_FOUND")` exposes `_tag: "NOT_FOUND"`.
 */
export function taggedErrorTagsFromType(type: Type | undefined): ReadonlyArray<string> {
  if (!type) return []
  if (type.isUnion()) {
    return [...new Set(type.getUnionTypes().flatMap((part) => taggedErrorTagsFromType(part)))]
  }

  const apparent = tagsFromTagProperty(type.getApparentType())
  if (apparent.length > 0) return apparent
  const own = tagsFromTagProperty(type)
  if (own.length > 0) return own

  const symbol = type.getSymbol() ?? type.getAliasSymbol()
  if (!symbol) return []
  const tags: Array<string> = []
  for (const declaration of symbol.getDeclarations()) {
    const tagged = /TaggedError\s*\(\s*['"]([^'"]+)['"]\s*\)/.exec(declaration.getText())
    if (tagged?.[1]) tags.push(tagged[1])
  }
  return tags
}

function tagsFromTagProperty(type: Type): ReadonlyArray<string> {
  const tagProperty = type.getProperty("_tag")
  if (!tagProperty) return []
  const tags: Array<string> = []
  for (const declaration of tagProperty.getDeclarations()) {
    let tagType
    try {
      tagType = declaration.getType()
    } catch {
      continue
    }
    if (tagType.isLiteral()) {
      const value = tagType.getLiteralValue()
      if (typeof value === "string") tags.push(value)
      continue
    }
    const quoted = /^(?:["'])([^"']+)(?:["'])$/.exec(tagType.getText())
    if (quoted?.[1]) tags.push(quoted[1])
  }
  return tags
}

const withErrorTags = (
  signature: EffectTypeSignature,
  errorType: Type | undefined,
  node?: Node
): EffectTypeSignature => {
  const fromType = taggedErrorTagsFromType(errorType)
  const fromSource = node ? taggedErrorTagsFromSource(node, signature.errorType) : []
  const errorTags = fromType.length > 0 ? fromType : fromSource
  return errorTags.length > 0 ? { ...signature, errorTags } : signature
}

function taggedErrorTagsFromSource(node: Node, errorTypeName: string): ReadonlyArray<string> {
  const sourceFile = node.getSourceFile()
  const tags: Array<string> = []
  for (const name of errorTypeName.split("|").map((part) => part.trim())) {
    const cls = sourceFile.getClass(name)
    if (!cls) continue
    const text = cls.getText()
    const tagged = /TaggedError\s*\(\s*['"]([^'"]+)['"]\s*\)/.exec(text)
    if (tagged?.[1]) {
      tags.push(tagged[1])
      continue
    }
    const field = /(?:readonly\s+)?_tag\s*=\s*['"]([^'"]+)['"]/.exec(text)
    if (field?.[1]) tags.push(field[1])
  }
  return tags
}

/**
 * Build EffectTypeSignature from type text using regex (fallback when Type API has no type args).
 */
export function effectTypeSignatureFromTypeText(
  typeText: string
): EffectTypeSignature | undefined {
  const clean = (s: string) =>
    limitTypeText(
      s
        .replace(/import\([^)]+\)\./g, "")
        .replace(/typeof\s+/g, "")
        .trim()
    )

  // Try 3-param: Effect<A, E, R>
  const match3 = EFFECT_TYPE_REGEX_3.exec(typeText)
  if (match3) {
    return {
      successType: clean(match3[1]!),
      errorType: clean(match3[2]!),
      requirementsType: clean(match3[3]!),
      isInferred: false,
      typeConfidence: "inferred",
      rawTypeString: typeText
    }
  }

  // Try 2-param: Effect<A, E> (R defaults to never)
  const match2 = EFFECT_TYPE_REGEX_2.exec(typeText)
  if (match2) {
    return {
      successType: clean(match2[1]!),
      errorType: clean(match2[2]!),
      requirementsType: "never",
      isInferred: false,
      typeConfidence: "inferred",
      rawTypeString: typeText
    }
  }

  return undefined
}

/**
 * When an error type is a single-letter generic (e.g., "E"), try to resolve
 * the concrete type from the inner expression (pipe base or call argument).
 */
function tryResolveGenericFromInnerExpression(
  node: Node,
  typeChecker: TypeChecker
): { errorType: string } | undefined {
  try {
    const { SyntaxKind } = loadTsMorph()
    if (node.getKind() === SyntaxKind.CallExpression) {
      const call = node as CallExpression
      const expr = call.getExpression()
      // For pipe chains: base.pipe(Effect.withSpan("x")) — check the base expression
      if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
        const propAccess = expr as PropertyAccessExpression
        if (propAccess.getName() === "pipe") {
          const baseExpr = propAccess.getExpression()
          if (baseExpr) {
            const baseSig = extractEffectTypeSignature(baseExpr, typeChecker)
            if (baseSig && !/^[A-Z]$/.test(baseSig.errorType)) {
              return { errorType: baseSig.errorType }
            }
          }
        }
      }
      // For curried calls: Effect.withSpan("name")(effect) — check the argument
      for (const arg of call.getArguments()) {
        const argSig = extractEffectTypeSignature(arg, typeChecker)
        if (argSig && !/^[A-Z]$/.test(argSig.errorType)) {
          return { errorType: argSig.errorType }
        }
      }
    }
  } catch {
    // Type resolution can fail; return undefined
  }
  return undefined
}

/**
 * Extract Effect type signature from a node, or from `type` when the caller
 * already resolved it (e.g. the input of a pipe's run terminator).
 */
export const extractEffectTypeSignature = (
  node: Node,
  _typeChecker: TypeChecker,
  type?: Type
): EffectTypeSignature | undefined => {
  // Get the type of the node (can throw when type checker is unavailable)
  let nodeType
  try {
    nodeType = type ?? node.getType()
  } catch {
    return undefined
  }

  // Check if it's an Effect type
  if (!isEffectType(nodeType)) {
    return undefined
  }

  // Extract type arguments (A, E, R)
  const typeArgs = extractTypeArguments(nodeType)

  if (typeArgs) {
    const [aType, eType, rType] = typeArgs
    const errorTypeStr = typeToString(eType)

    // An unresolved type parameter (e.g. "E"): resolve it from the call's inner expression
    if (eType.isTypeParameter()) {
      const resolved = tryResolveGenericFromInnerExpression(node, _typeChecker)
      if (resolved) {
        return withErrorTags(
          {
            successType: typeToString(aType),
            errorType: resolved.errorType,
            requirementsType: typeToString(rType),
            isInferred: true,
            typeConfidence: "inferred",
            rawTypeString: nodeType.getText()
          },
          eType,
          node
        )
      }
    }

    return withErrorTags(
      {
        successType: typeToString(aType),
        errorType: errorTypeStr,
        requirementsType: typeToString(rType),
        isInferred: true,
        typeConfidence: "declared",
        rawTypeString: nodeType.getText()
      },
      eType,
      node
    )
  }

  // Fallback: parse A, E, R from type text when Type API doesn't provide type args
  const typeText = nodeType.getText()
  const fromText = effectTypeSignatureFromTypeText(typeText)
  if (fromText) {
    const eTrim = fromText.errorType.trim()
    if (/^[A-Z]$/.test(eTrim)) {
      const resolved = tryResolveGenericFromInnerExpression(node, _typeChecker)
      if (resolved) {
        return {
          ...fromText,
          errorType: resolved.errorType,
          isInferred: true,
          typeConfidence: "inferred",
          rawTypeString: nodeType.getText()
        }
      }
    }
    return withErrorTags(fromText, undefined, node)
  }

  // Fallback: resolve the callee function's return type annotation
  const fromCallee = tryExtractFromCalleeReturnType(node)
  if (fromCallee) return withErrorTags(fromCallee, undefined, node)

  return {
    successType: "unknown",
    errorType: "never",
    requirementsType: "never",
    isInferred: false,
    typeConfidence: "unknown",
    rawTypeString: typeText
  }
}

/**
 * When a call expression's resolved type lacks type args, try to extract
 * Effect<A, E, R> from the callee function's declared return type annotation.
 *
 * For `yield* validate(input)` where `validate` is declared as:
 *   `const validate = (input: T): Effect.Effect<A, E, R> => ...`
 * We resolve `validate` → get its return type annotation text → parse Effect<A, E, R>.
 */
function tryExtractFromCalleeReturnType(node: Node): EffectTypeSignature | undefined {
  try {
    // Only works for call expressions
    if (!("getExpression" in node)) return undefined
    const call = node as CallExpression
    const callee = call.getExpression()

    // Try to get the callee's return type from its signature
    const calleeType = callee.getType()
    const callSignatures = calleeType.getCallSignatures()
    if (callSignatures.length > 0) {
      const returnType = callSignatures[0]!.getReturnType()

      // Try type arguments on the return type
      const returnArgs = extractTypeArguments(returnType)
      if (returnArgs) {
        const [aType, eType, rType] = returnArgs
        return withErrorTags(
          {
            successType: typeToString(aType),
            errorType: typeToString(eType),
            requirementsType: typeToString(rType),
            isInferred: true,
            typeConfidence: "inferred",
            rawTypeString: returnType.getText()
          },
          eType,
          node
        )
      }

      // Try regex on the return type text
      const returnText = returnType.getText()
      const fromReturnText = effectTypeSignatureFromTypeText(returnText)
      if (fromReturnText) return fromReturnText
    }

    // Try to resolve the callee to its declaration and read the return type annotation
    const symbol = callee.getSymbol()
    if (!symbol) return undefined

    for (const decl of symbol.getDeclarations()) {
      // Get the return type annotation text from the declaration
      let returnTypeText: string | undefined

      if ("getReturnType" in decl) {
        // Function/method declarations
        const declType = (decl as { getReturnType: () => Type }).getReturnType()
        returnTypeText = declType.getText()
      } else if ("getType" in decl) {
        // Variable declarations: get the type of the variable, then its call signatures
        const varType = (decl as { getType: () => Type }).getType()
        const sigs = varType.getCallSignatures()
        if (sigs.length > 0) {
          const retType = sigs[0]!.getReturnType()
          const retArgs = extractTypeArguments(retType)
          if (retArgs) {
            const [aType, eType, rType] = retArgs
            return withErrorTags(
              {
                successType: typeToString(aType),
                errorType: typeToString(eType),
                requirementsType: typeToString(rType),
                isInferred: true,
                typeConfidence: "inferred",
                rawTypeString: retType.getText()
              },
              eType,
              node
            )
          }
          returnTypeText = retType.getText()
        }
      }

      if (returnTypeText) {
        const fromAnnotation = effectTypeSignatureFromTypeText(returnTypeText)
        if (fromAnnotation) {
          return { ...fromAnnotation, typeConfidence: "inferred" }
        }
      }
    }
  } catch {
    // Callee resolution can fail for dynamic or unresolvable expressions
  }
  return undefined
}

/**
 * Check if a type is an Effect type
 */
export const isEffectType = (type: Type): boolean => {
  const symbol = type.getSymbol()
  const typeText = type.getText()

  // Check by symbol name
  if (symbol) {
    const name = symbol.getName()
    if (name === "Effect" || name.includes("Effect")) {
      return true
    }
  }

  // Check by type text pattern
  if (typeText.includes("Effect<") || typeText.startsWith("Effect.")) {
    return true
  }

  // Check for Effect interface
  const aliasSymbol = type.getAliasSymbol()
  if (aliasSymbol) {
    const aliasName = aliasSymbol.getName()
    if (aliasName === "Effect" || aliasName.includes("Effect")) {
      return true
    }
  }

  return false
}

/**
 * Extract type arguments from an Effect type
 * Returns [A, E, R] or undefined
 */
const extractTypeArguments = (type: Type): [Type, Type, Type] | undefined => {
  try {
    const typeArgs = type.getTypeArguments?.()
    if (!typeArgs || typeArgs.length < 3) {
      const aliasTypeArgs = type.getAliasTypeArguments?.()
      if (aliasTypeArgs && aliasTypeArgs.length >= 3) {
        return [aliasTypeArgs[0]!, aliasTypeArgs[1]!, aliasTypeArgs[2]!]
      }
      return undefined
    }
    return [typeArgs[0]!, typeArgs[1]!, typeArgs[2]!]
  } catch {
    return undefined
  }
}

/** Types longer than this are cut, with a marker so the cut can't be read as the type. */
const limitTypeText = (s: string): string => (s.length > 200 ? `${s.slice(0, 200)}…` : s)

/**
 * Convert a Type to a readable string
 */
const typeToString = (type: Type): string => {
  const text = type.getText()

  // Clean up the type string
  return limitTypeText(
    text
      .replace(/import\([^)]+\)\./g, "") // Remove import paths
      .replace(/typeof\s+/g, "") // Remove typeof
  )
}

// =============================================================================
// Service Requirement Extraction
// =============================================================================

/**
 * Extract service requirements from a Context type
 */
export const extractServiceRequirements = (
  node: Node,
  _typeChecker: TypeChecker,
  type?: Type
): Array<ServiceRequirement> => {
  const requirements: Array<ServiceRequirement> = []

  // Try to get the type - first from `type`, then the node, then its type annotation
  let nodeType = type ?? node.getType()
  let locationNode: Node = node

  // If node type doesn't have the required info, try to get declared type from variable
  let nodeTypeArgs: ReadonlyArray<Type> | undefined
  try {
    nodeTypeArgs = typeof nodeType.getTypeArguments === "function" ? nodeType.getTypeArguments() : undefined
  } catch {
    nodeTypeArgs = undefined
  }
  if (!nodeTypeArgs || nodeTypeArgs.length < 3) {
    const parent = node.getParent()
    if (parent?.getKindName() === "VariableDeclaration") {
      const varDecl = parent as VariableDeclaration
      const declaredType = varDecl.getType()
      if (declaredType) {
        nodeType = declaredType
        locationNode = varDecl
      }
    }
  }

  // A factory that returns one of several effects requires what any of them does.
  const rTypes = (nodeType.isUnion() ? nodeType.getUnionTypes() : [nodeType]).flatMap((member) => {
    const rType = extractRequirementsType(member)
    return rType ? [rType] : []
  })

  // Extract individual services from the Context types, each once
  const services = [
    ...new Map(rTypes.flatMap(extractServicesFromRequirements).map((service) => [service.id, service])).values()
  ]

  for (const service of services) {
    const sourceFile = locationNode.getSourceFile()
    const offset = locationNode.getStart()
    const { line, column } = sourceFile.getLineAndColumnAtPos(offset)
    const location: SourceLocation = {
      filePath: sourceFile.getFilePath(),
      line,
      column,
      offset
    }

    requirements.push({
      serviceId: service.id,
      serviceType: service.typeName,
      requiredAt: location
    })
  }

  return requirements
}

/**
 * Extract the R (requirements) type from an Effect type
 */
const extractRequirementsType = (type: Type): Type | undefined => {
  const typeArgs = extractTypeArguments(type)
  if (typeArgs) return typeArgs[2] // R is the third type parameter
  // `interface Report extends Effect.Effect<number, never, Db>` inherits its R
  try {
    return type.getBaseTypes().map(extractRequirementsType).find((inherited) => inherited !== undefined)
  } catch {
    return undefined
  }
}

/**
 * Whether a program's type says what it requires. An unresolved import leaves `any`, and so does
 * an effect whose R a legacy dependency widened to `any`: neither lists anything. An R of
 * `unknown` is a type that resolved, to one that names no service.
 */
export const requirementsKnown = (type: Type): boolean =>
  (type.isUnion() ? type.getUnionTypes() : [type]).every((member) =>
    !member.isAny() && !member.isUnknown() && !extractRequirementsType(member)?.isAny()
  )

/** What an R type can hold that is no service: nothing a layer could provide. */
const NOT_A_SERVICE = new Set(["never", "unknown", "any", "void", "undefined", "null", "object", "{}"])

/** `Db` or `Sql.SqlClient`. */
const TYPE_NAME = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/

/**
 * Extract individual service types from a Context type
 */
// R is Context<Svc> in an annotation, or lists the service types directly: Db | Mailer
const extractServicesFromRequirements = (requirementsType: Type): Array<{ id: string; typeName: string }> => {
  // Read from the type's text, where `Route.Context<Routes[number]>` matches too: keep only names.
  const contextTags = splitTopLevelUnion(requirementsType.getText())
    .map((part) => /Context<([^>]+)>/.exec(part)?.[1])
    .filter((tag): tag is string => tag !== undefined)
  if (contextTags.length > 0) {
    return contextTags.map((typeName) => ({ id: extractTagIdentifier(typeName), typeName }))
      .filter((service) => TYPE_NAME.test(service.id) && !NOT_A_SERVICE.has(service.id))
  }

  const members = requirementsType.isUnion() ? requirementsType.getUnionTypes() : [requirementsType]
  const services: Array<{ id: string; typeName: string }> = []
  for (const member of members) {
    // Still generic: a type parameter, or `Exclude<R, X>` and `Routes[number]` over one. Not yet a service.
    if ((member.compilerType.flags & loadTsMorph().ts.TypeFlags.Instantiable) !== 0) continue
    if (member.isTypeParameter() || member.isAny() || member.isUnknown()) continue
    // Any other type identifies a service: a class, a string key, an inline shape, a tuple.
    const typeName = typeToString(member)
    if (!NOT_A_SERVICE.has(typeName)) services.push({ id: extractTagIdentifier(typeName), typeName })
  }
  return services
}

/**
 * What a layer provides and requires, read from its `Layer<ROut, E, RIn>` type. Each side is
 * undefined when that type argument did not resolve, so the caller falls back to reading the
 * call for it; the other side, and an `unknown` error type, do not come into it.
 */
export const extractLayerServices = (
  node: Node
): { readonly provides: Array<string> | undefined; readonly requires: Array<string> | undefined } | undefined => {
  try {
    const type = node.getType()
    if ((type.getSymbol() ?? type.getAliasSymbol())?.getName() !== "Layer") return undefined
    const [rOut, , rIn] = extractTypeArguments(type) ?? []
    const services = (arg: Type | undefined) =>
      !arg || arg.isAny() || arg.isUnknown()
        ? undefined
        : extractServicesFromRequirements(arg).map((service) => service.id)
    return { provides: services(rOut), requires: services(rIn) }
  } catch {
    return undefined
  }
}

/**
 * Extract tag identifier from a Tag type string
 */
const extractTagIdentifier = (tagType: string): string => {
  // Try to extract from Tag<"identifier", ...>
  const match = /Tag<["']([^"']+)["']/.exec(tagType)
  if (match) {
    return match[1]!
  }

  // Fallback: the type's name without its type arguments. A string key or an inline shape
  // (`Context.Service<{ query: () => string }>("Db")`) has no name, and is its own identifier.
  const name = tagType.split("<")[0]!.trim()
  return /^[\w$.]+$/.test(name) ? name : tagType
}

// =============================================================================
// Type Transformation Tracking
// =============================================================================

/**
 * Track how an Effect type transforms through a pipe operation
 */
export const trackTypeTransformation = (
  inputType: EffectTypeSignature,
  operation: string,
  outputType: EffectTypeSignature
): { operation: string; typeChange: string } => {
  const changes: Array<string> = []

  if (inputType.successType !== outputType.successType) {
    changes.push(`${inputType.successType} → ${outputType.successType}`)
  }

  if (inputType.errorType !== outputType.errorType) {
    changes.push(`${inputType.errorType} → ${outputType.errorType}`)
  }

  if (inputType.requirementsType !== outputType.requirementsType) {
    changes.push(`${inputType.requirementsType} → ${outputType.requirementsType}`)
  }

  return {
    operation,
    typeChange: changes.length > 0 ? changes.join(", ") : "no change"
  }
}

// =============================================================================
// Utility Functions
// =============================================================================

/**
 * Split a type string on top-level `|` only, respecting angle brackets and string literals.
 * e.g. `Envelope<"A" | "B"> | FooError` → `["Envelope<\"A\" | \"B\">", "FooError"]`
 */
export function splitTopLevelUnion(typeText: string): Array<string> {
  const parts: Array<string> = []
  let current = ""
  let depth = 0 // angle bracket depth
  let inString: string | null = null

  for (let i = 0; i < typeText.length; i++) {
    const ch = typeText[i]!

    if (inString) {
      current += ch
      if (ch === inString && typeText[i - 1] !== "\\") {
        inString = null
      }
      continue
    }

    if (ch === "\"" || ch === "'" || ch === "`") {
      inString = ch
      current += ch
      continue
    }

    if (ch === "<" || ch === "(") {
      depth++
      current += ch
      continue
    }

    if (ch === ">" || ch === ")") {
      depth = Math.max(0, depth - 1)
      current += ch
      continue
    }

    if (ch === "|" && depth === 0) {
      parts.push(current.trim())
      current = ""
      continue
    }

    current += ch
  }

  const last = current.trim()
  if (last) parts.push(last)

  return parts.filter(Boolean)
}

/**
 * Format type signature for display
 */
export const formatTypeSignature = (sig: EffectTypeSignature): string => {
  return `Effect<${sig.successType}, ${sig.errorType}, ${sig.requirementsType}>`
}

// =============================================================================
// Stream / Layer / Schedule / Cause type extraction (21.3)
// =============================================================================

const cleanTypeArg = (s: string): string =>
  limitTypeText(
    s
      .replace(/import\([^)]+\)\./g, "")
      .replace(/typeof\s+/g, "")
      .trim()
  )

/** Regexes for type args when Type API has no type arguments */
const STREAM_TYPE_REGEX = /Stream<([^,]+),\s*([^,]+),\s*([^>]+)>/
const LAYER_TYPE_REGEX = /Layer<([^,]+),\s*([^,]+),\s*([^>]+)>/
const SCHEDULE_TYPE_REGEX = /Schedule<([^,]+),\s*([^,]+),\s*([^>]+)>/
const CAUSE_TYPE_REGEX = /Cause<([^>]+)>/

/**
 * Extract Stream<A, E, R> type args from a node's type (regex fallback).
 */
export function extractStreamTypeSignature(node: Node): StreamTypeSignature | undefined {
  const typeText = node.getType().getText()
  const match = STREAM_TYPE_REGEX.exec(typeText)
  if (!match) return undefined
  return {
    successType: cleanTypeArg(match[1]!),
    errorType: cleanTypeArg(match[2]!),
    requirementsType: cleanTypeArg(match[3]!),
    rawTypeString: typeText
  }
}

/**
 * Extract Layer<ROut, E, RIn> type args from a node's type (regex fallback).
 */
export function extractLayerTypeSignature(node: Node): LayerTypeSignature | undefined {
  const typeText = node.getType().getText()
  const match = LAYER_TYPE_REGEX.exec(typeText)
  if (!match) return undefined
  return {
    providedType: cleanTypeArg(match[1]!),
    errorType: cleanTypeArg(match[2]!),
    requiredType: cleanTypeArg(match[3]!),
    rawTypeString: typeText
  }
}

/**
 * Extract Schedule<Out, In, R> type args from a node's type (regex fallback).
 */
export function extractScheduleTypeSignature(node: Node): ScheduleTypeSignature | undefined {
  const typeText = node.getType().getText()
  const match = SCHEDULE_TYPE_REGEX.exec(typeText)
  if (!match) return undefined
  return {
    outputType: cleanTypeArg(match[1]!),
    inputType: cleanTypeArg(match[2]!),
    requirementsType: cleanTypeArg(match[3]!),
    rawTypeString: typeText
  }
}

/**
 * Extract Cause<E> type arg from a node's type (regex fallback).
 */
export function extractCauseTypeSignature(node: Node): CauseTypeSignature | undefined {
  const typeText = node.getType().getText()
  const match = CAUSE_TYPE_REGEX.exec(typeText)
  if (!match) return undefined
  return {
    errorType: cleanTypeArg(match[1]!),
    rawTypeString: typeText
  }
}

// =============================================================================
// Schema
// =============================================================================

/**
 * Check if a type is a Schema type
 */
export const isSchemaType = (type: Type): boolean => {
  const symbol = type.getSymbol()
  if (symbol) {
    const name = symbol.getName()
    return name === "Schema" || name.includes("Schema")
  }

  const typeText = type.getText()
  return typeText.includes("Schema<") || typeText.startsWith("Schema.")
}

/**
 * Extract Schema validation information
 */
export const extractSchemaInfo = (type: Type): { encoded: string; decoded: string } | undefined => {
  if (!isSchemaType(type)) return undefined

  const typeArgs = type.getTypeArguments()
  if (typeArgs.length >= 2) {
    return {
      encoded: typeToString(typeArgs[1]!),
      decoded: typeToString(typeArgs[0]!)
    }
  }

  return undefined
}
