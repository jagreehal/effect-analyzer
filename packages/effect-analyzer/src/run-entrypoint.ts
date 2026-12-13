/**
 * A run* call returns a Promise, Exit or Fiber, so a program's error and
 * service types come from the effect it runs.
 */
import type { CallExpression, Node, Type } from "ts-morph"
import { invokedName, isRunFunction } from "./program-discovery"
import { loadTsMorph } from "./ts-morph-loader"
import { isEffectType } from "./type-extractor"

const effectType = (type: Type | undefined): Type | undefined => type && isEffectType(type) ? type : undefined

// Effect.runPromise(effect) or Runtime.runPromise(runtime)(effect)
const runArgumentType = (call: CallExpression): Type | undefined =>
  isRunFunction(call.getExpression()) ? effectType(call.getArguments()[0]?.getType()) : undefined

// effect.pipe(..., Effect.runPromise) or effect.pipe(..., Effect.runPromiseWith(context))
const runTerminatorInputType = (call: CallExpression): Type | undefined => {
  if (invokedName(call.getExpression()) !== "pipe") return undefined
  const args = call.getArguments()
  const last = args[args.length - 1]
  if (!last || !isRunFunction(last)) return undefined
  const signature = call.getProject().getTypeChecker().getResolvedSignature(call)
  const terminatorType = signature?.getParameters()[args.length - 1]?.getTypeAtLocation(call)
  return effectType(terminatorType?.getCallSignatures()[0]?.getParameters()[0]?.getTypeAtLocation(call))
}

export const getRunEffectType = (node: Node): Type | undefined => {
  const { SyntaxKind } = loadTsMorph()
  if (node.getKind() !== SyntaxKind.CallExpression) return undefined
  const call = node as CallExpression
  try {
    return runArgumentType(call) ?? runTerminatorInputType(call)
  } catch {
    return undefined
  }
}
