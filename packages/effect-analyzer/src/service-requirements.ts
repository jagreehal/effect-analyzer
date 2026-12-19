/**
 * What programs and layers require and provide, worked out from the IR.
 */

import { Option } from "effect"
import type { StaticEffectProgram, StaticFlowNode, StaticLayerNode } from "./types"
import { getStaticChildren } from "./types"

/** `FileSystem.FileSystem` and `FileSystem` are one service; this is the name both are counted under. */
export const serviceKey = (name: string): string => name.replace(/^([\w$]+)\.\1$/, "$1")

/**
 * What a program requires. `resolved` means its type resolved and the ids are that type's
 * requirements. Otherwise they are guesses from what the body touches, where `rows.map(...)`
 * reads as a service named for the receiver's type.
 */
export const programRequirements = (
  root: StaticEffectProgram
): { readonly ids: ReadonlyArray<string>; readonly resolved: boolean } => {
  const fromType = (root.requiredServices ?? []).map((req) => serviceKey(req.serviceId))
  if (root.requirementsFromType === true) return { ids: [...new Set(fromType)], resolved: true }
  const guessed = root.dependencies.filter((dep) => !dep.isLayer).map((dep) => serviceKey(dep.name))
  return { ids: [...new Set([...fromType, ...guessed])], resolved: false }
}

/** `Layer.provide` and `Layer.provideMerge`: the calls that feed one layer to another. */
export const isProvideOperation = (operation: string | undefined): boolean =>
  operation === "provide" || operation === "provideMerge"

/**
 * `Layer.succeed`, `sync`, `effect`, `scoped` and their variants make a service from a tag.
 * Every other Layer call combines layers that already exist.
 */
export const makesService = (callee: string): boolean =>
  ["succeed", "sync", "effect", "scoped"].some((constructor) => callee.includes(constructor))

export const layerNodes = (nodes: ReadonlyArray<StaticFlowNode>): Array<StaticLayerNode> =>
  nodes.filter((node): node is StaticLayerNode => node.type === "layer")

const requiresOf = (nodes: ReadonlyArray<StaticFlowNode>, into = new Set<string>()): Set<string> => {
  for (const node of nodes) {
    if (node.type === "layer") {
      // A layer's requires already account for everything inside it.
      for (const service of node.requires ?? []) into.add(service)
      continue
    }
    if (node.type === "effect") {
      for (const req of node.requiredServices ?? []) into.add(req.serviceId)
      const callee = node.callee ?? ""
      if (/^[A-Z][A-Za-z0-9_]*(Service|Tag)$/.test(callee) || callee.endsWith(".Tag")) into.add(callee)
    }
    requiresOf(Option.getOrElse(getStaticChildren(node), () => []), into)
  }
  return into
}

/**
 * What a Layer call requires, read from its operations. Feeding layers to a base satisfies the
 * base's requirements with what they provide and passes on what they require themselves:
 * (base.requires - fed.provides) + fed.requires. `fed` is empty when nothing is fed, and then
 * the call requires whatever its operations do.
 */
export const layerRequires = (
  operations: ReadonlyArray<StaticFlowNode>,
  fed: ReadonlyArray<StaticLayerNode>,
  hasBase: boolean
): Set<string> => {
  const base = hasBase ? operations.slice(0, 1) : []
  const satisfied = new Set(fed.flatMap((layer) => layer.provides ?? []))
  const required = new Set([...requiresOf(base)].filter((service) => !satisfied.has(service)))
  return requiresOf(operations.slice(base.length), required)
}
