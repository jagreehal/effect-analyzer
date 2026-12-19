/**
 * Heuristics for inferring service / runtime-primitive types from raw AST text.
 *
 * These are best-effort guesses used to label nodes in the IR (e.g. mark a
 * call as `serviceCall` when the receiver looks like a service). They never
 * fall back to the rest of the analyzer pipeline, which is why they live in
 * their own module.
 *
 * Extracted from effect-analysis.ts as part of the strangler-fig cleanup.
 * Behaviour is preserved exactly.
 */

import type { ArrowFunction, FunctionExpression, Node, PropertyAccessExpression } from "ts-morph"
import { BUILT_IN_TYPE_NAMES, KNOWN_EFFECT_NAMESPACES } from "./analysis-patterns"
import type { StaticEffectNode } from "./types"

export const isPromiseLikeText = (text: string): boolean =>
  /\bPromise(?:<.*>)?\b/.test(text) || /\bthen\s*\(/.test(text)

const EFFECT_RUNTIME_PRIMITIVE_PREFIXES = [
  "Ref.",
  "SynchronizedRef.",
  "FiberRef.",
  "TxRef.",
  "TRef.",
  "Queue.",
  "TQueue.",
  "TxQueue.",
  "PubSub.",
  "TPubSub.",
  "Deferred.",
  "TDeferred.",
  "Semaphore.",
  "TSemaphore.",
  "SubscriptionRef.",
  "Mailbox."
]

export const isEffectRuntimePrimitive = (text: string): boolean =>
  EFFECT_RUNTIME_PRIMITIVE_PREFIXES.some((prefix) => text.startsWith(prefix))

export const isLikelyServiceStreamProperty = (propertyName: string): boolean =>
  propertyName === "stream" || propertyName.startsWith("stream")

const normalizeInferredServiceType = (typeName: string): string =>
  typeName.endsWith("Shape") ? typeName.slice(0, -"Shape".length) : typeName

const inferServiceTypeFromObjectName = (objectName: string): string | undefined => {
  if (!/^[a-zA-Z_$][\w$]*$/.test(objectName)) return undefined
  if (objectName.length === 0) return undefined
  const inferred = objectName[0]!.toUpperCase() + objectName.slice(1)
  if (BUILT_IN_TYPE_NAMES.has(inferred) || KNOWN_EFFECT_NAMESPACES.has(inferred)) {
    return undefined
  }
  return inferred
}

/**
 * Is this expression a module namespace, as `HttpClient` is in `HttpClient.HttpClient` under
 * `import { HttpClient } from "effect/http"` or `import * as HttpClient`? TypeScript names a
 * module's symbol by its quoted file path, so reading that name as a service name gives a path.
 */
export const isModuleNamespace = (expr: Node): boolean => {
  try {
    return expr.getType().getSymbol()?.getName().startsWith("\"") === true
  } catch {
    return false
  }
}

/**
 * Whether an expression is a service tag, where its type says. A tag carries its `key`. A class
 * without one may be a tag whose base did not resolve, so only a value that is neither is known
 * not to be one. Undefined leaves the caller to guess from the name.
 */
export const isServiceTagType = (expr: Node): boolean | undefined => {
  try {
    const type = expr.getType()
    if (type.getProperty("key") !== undefined) return true
    return type.isAny() || type.isUnknown() || type.getConstructSignatures().length > 0 ? undefined : false
  } catch {
    return undefined
  }
}

export const tryResolveServicePropertyAccess = (
  node: PropertyAccessExpression
): StaticEffectNode["serviceCall"] => {
  const objectName = node.getExpression().getText()
  const methodName = node.getName()
  const firstSegment = objectName.split(".")[0] ?? objectName
  const fallback = inferServiceTypeFromObjectName(objectName)
  if (KNOWN_EFFECT_NAMESPACES.has(firstSegment)) return undefined
  // `this.ready` reads the class's own member, not a service's.
  if (objectName === "this") return undefined

  try {
    const type = node.getExpression().getType()
    const symbol = type.getSymbol() ?? type.getAliasSymbol()
    if (!symbol) return fallback ? { serviceType: fallback, methodName, objectName } : undefined
    // `Ns.Tag`: the service is the member the namespace exports. Tags are PascalCase; a
    // lower-case member (`Repo.findAll`) is a plain export, not a service.
    if (isModuleNamespace(node.getExpression())) {
      return (isServiceTagType(node) ?? /^[A-Z]/.test(methodName))
        ? { serviceType: methodName, methodName, objectName }
        : undefined
    }
    const typeName = normalizeInferredServiceType(symbol.getName())
    if (
      !typeName ||
      typeName === "__type" ||
      typeName === "unknown" ||
      typeName === "any" ||
      BUILT_IN_TYPE_NAMES.has(typeName)
    ) {
      return fallback ? { serviceType: fallback, methodName, objectName } : undefined
    }
    return { serviceType: typeName, methodName, objectName }
  } catch {
    return fallback ? { serviceType: fallback, methodName, objectName } : undefined
  }
}

export const classifyUseCallbackKind = (
  fnNode: ArrowFunction | FunctionExpression
): "promise" | "effect" | "unknown" => {
  const body = fnNode.getBody()
  const bodyText = body.getText()
  if (
    bodyText.includes("Effect.") ||
    bodyText.includes("yield*") ||
    bodyText.includes(".pipe(")
  ) {
    return "effect"
  }

  if (isPromiseLikeText(bodyText)) {
    return "promise"
  }

  try {
    const fnTypeText = fnNode.getType().getText()
    if (fnTypeText.includes("Effect<") || fnTypeText.includes("Effect.Effect<")) {
      return "effect"
    }
    if (isPromiseLikeText(fnTypeText)) {
      return "promise"
    }
  } catch {
    // best-effort classification only
  }

  return "unknown"
}
