/**
 * Layer Dependency Graph (GAP 2)
 *
 * Collects StaticLayerNode from IR and builds a dependency graph
 * (provides, requires, merge/provide edges) for visualization.
 */

import { createGraph, genCycles, getPathNodes, getStronglyConnectedComponents } from "@statelyai/graph"
import type { Graph } from "@statelyai/graph"
import { Option } from "effect"
import { escapeMermaidLabel } from "./analysis-utils"
import { makesService } from "./service-requirements"
import type { StaticEffectIR, StaticFlowNode } from "./types"
import { getStaticChildren } from "./types"

// =============================================================================
// Types
// =============================================================================

export interface LayerNodeInfo {
  id: string
  name?: string
  provides: Array<string>
  requires: Array<string>
  /** The nearest layer this one is built into, as `base.pipe(...)` holds its base and a merge its members. */
  enclosedBy: string | undefined
  lifecycle: string
  isMerged: boolean
  /** Built by a constructor (`Layer.effect`, `Layer.succeed`): it makes what it provides, where a combinator passes it on. */
  makes: boolean
  /** Where the call is written. Two nodes from one place are the same layer, reached twice. */
  source: string
  operationLayerIds: Array<string>
}

export interface LayerGraphEdge {
  from: string
  to: string
  /** `merge` joins the layers of a `Layer.merge`/`mergeAll`; `uses` is any other layer built from this one's operations. */
  kind: "provides" | "requires" | "merge" | "uses"
}

export interface LayerDependencyGraph {
  layers: Array<LayerNodeInfo>
  edges: Array<LayerGraphEdge>
  serviceToLayers: Map<string, Array<string>>
}

// =============================================================================
// Collection
// =============================================================================

function collectLayerNodes(
  nodes: ReadonlyArray<StaticFlowNode>,
  result: Array<LayerNodeInfo>,
  enclosedBy?: string
): void {
  for (const node of nodes) {
    if (node.type === "layer") {
      const layer = node
      const info: LayerNodeInfo = {
        id: layer.id,
        provides: [...(layer.provides ?? [])],
        requires: [...(layer.requires ?? [])],
        enclosedBy,
        lifecycle: layer.lifecycle ?? "default",
        isMerged: layer.isMerged,
        makes: makesService(layer.operation ?? ""),
        source: layer.location ? `${layer.location.filePath}:${layer.location.offset}` : layer.id,
        operationLayerIds: layer.operations
          .filter((op) => op.type === "layer")
          .map((op) => op.id)
      }
      // Unnamed layers are labelled by the call that made them, not by an internal id.
      const label = layer.name ?? (layer.operation ? `Layer.${layer.operation}` : undefined)
      if (label !== undefined) info.name = label
      result.push(info)
    }
    const children = Option.getOrElse(getStaticChildren(node), () => [])
    if (children.length > 0) {
      collectLayerNodes(children, result, node.type === "layer" ? node.id : enclosedBy)
    }
  }
}

// =============================================================================
// Analysis
// =============================================================================

export function buildLayerDependencyGraph(ir: StaticEffectIR): LayerDependencyGraph {
  const layers: Array<LayerNodeInfo> = []
  collectLayerNodes(ir.root.children, layers)

  const edges: Array<LayerGraphEdge> = []
  const serviceToLayers = new Map<string, Array<string>>()

  for (const layer of layers) {
    for (const depLayerId of layer.operationLayerIds) {
      edges.push({ from: layer.id, to: depLayerId, kind: layer.isMerged ? "merge" : "uses" })
    }
    for (const svc of layer.provides) {
      const list = serviceToLayers.get(svc) ?? []
      list.push(layer.id)
      serviceToLayers.set(svc, list)
      edges.push({ from: layer.id, to: svc, kind: "provides" })
    }
    for (const req of layer.requires) {
      edges.push({ from: layer.id, to: req, kind: "requires" })
    }
  }

  return { layers, edges, serviceToLayers }
}

// =============================================================================
// Cycle Detection
// =============================================================================

export interface LayerCycle {
  /** Layer IDs forming the cycle (first == last to close the loop) */
  path: Array<string>
}

/** For a layer id, the layers it is built into, nearest first. */
const enclosingLayers = (graph: LayerDependencyGraph): (id: string) => Array<LayerNodeInfo> => {
  const byId = new Map(graph.layers.map((layer) => [layer.id, layer]))
  const enclosing = (id: string): Array<LayerNodeInfo> => {
    const parent = byId.get(byId.get(id)?.enclosedBy ?? "")
    return parent ? [parent, ...enclosing(parent.id)] : []
  }
  return enclosing
}

/**
 * The layers that stand on their own, with the calls inside each folded into it. One of them
 * uses another when a call written directly inside it is that other layer.
 */
export const standaloneLayers = (graph: LayerDependencyGraph): Pick<LayerDependencyGraph, "layers" | "edges"> => {
  const enclosing = enclosingLayers(graph)
  const encloses = new Set(graph.layers.flatMap((layer) => layer.enclosedBy ?? []))
  // `Layer.build(layer)` and the like say nothing themselves: the layer inside stands in their place
  const passesThrough = (layer: LayerNodeInfo) =>
    layer.provides.length === 0 && layer.requires.length === 0 && encloses.has(layer.id)
  const candidates = graph.layers.filter((layer) => !passesThrough(layer) && enclosing(layer.id).every(passesThrough))
  // A place alone does not name a layer: a factory called twice makes two there. What it provides
  // and requires tells them apart.
  const identity = (layer: LayerNodeInfo) => JSON.stringify([layer.source, layer.provides, layer.requires])
  // Every layer that is nobody's inner call gets its box. One that stands in for the call around
  // it is drawn only where no box is that layer yet.
  const boxOf = new Map<string, string>()
  const layers: Array<LayerNodeInfo> = []
  const outerFirst = [
    ...candidates.filter((layer) => layer.enclosedBy === undefined),
    ...candidates.filter((layer) => layer.enclosedBy !== undefined)
  ]
  for (const layer of outerFirst) {
    if (layer.enclosedBy !== undefined && boxOf.has(identity(layer))) continue
    layers.push(layer)
    if (!boxOf.has(identity(layer))) boxOf.set(identity(layer), layer.id)
  }
  const shown = new Set(layers.map((layer) => layer.id))

  const uses = new Map<string, LayerGraphEdge>()
  for (const inner of graph.layers) {
    const to = boxOf.get(identity(inner))
    const ancestors = enclosing(inner.id)
    const depth = ancestors.findIndex((layer) => shown.has(layer.id))
    const outer = ancestors[depth]
    // a call written where the layer around it is written is that layer seen again
    if (shown.has(inner.id) || to === undefined || outer === undefined || inner.source === outer.source) continue
    const between = ancestors.slice(0, depth).filter((layer) => layer.source !== outer.source)
    // reached through another layer that has its own box: that layer draws the edge
    if (between.some((layer) => boxOf.has(identity(layer)))) continue
    // `Layer.merge(a, b).pipe(...)` is still the merge: the pipe is written at the same place
    const merged = ancestors[0]?.isMerged === true && between.length === 0
    const key = `${outer.id}>${to}`
    // a layer merged directly stays a merge, however many calls further in also reach it
    if (merged || !uses.has(key)) uses.set(key, { from: outer.id, to, kind: merged ? "merge" : "uses" })
  }
  const services = graph.edges.filter((edge) =>
    shown.has(edge.from) && (edge.kind === "provides" || edge.kind === "requires")
  )
  // a merge with a pipe after it is drawn as the merge it holds
  const merges = new Set(
    graph.layers.filter((layer) => layer.isMerged).flatMap((layer) =>
      enclosing(layer.id).filter((outer) => shown.has(outer.id) && outer.source === layer.source).map((outer) =>
        outer.id
      )
    )
  )
  return {
    layers: layers.map((layer) => merges.has(layer.id) ? { ...layer, isMerged: true } : layer),
    edges: [...uses.values(), ...services]
  }
}

/**
 * Which layer a node is. A layer variable used twice is built once, so both uses are one layer,
 * unless `Layer.fresh` asks for another.
 */
const layerInstances = (graph: LayerDependencyGraph): (id: string) => string => {
  const enclosing = enclosingLayers(graph)
  const instances = new Map(graph.layers.map((layer) => {
    const fresh = [layer, ...enclosing(layer.id)].find((candidate) => candidate.lifecycle === "fresh")
    return [layer.id, fresh ? `${layer.source}@${fresh.id}` : layer.source]
  }))
  return (id) => instances.get(id) ?? id
}

/**
 * The layer graph as layer → provider-layer edges, one per pair (a layer
 * depends on every layer that provides a service it requires and was not fed).
 */
export function toLayerDependencyEdges(graph: LayerDependencyGraph): Graph {
  const providerByService = new Map<string, Array<string>>()
  for (const layer of graph.layers) {
    for (const svc of layer.provides) {
      const providers = providerByService.get(svc) ?? []
      providers.push(layer.id)
      providerByService.set(svc, providers)
    }
  }

  // `base.pipe(...)` and its base are one layer seen twice: neither depends on the other.
  const enclosing = enclosingLayers(graph)
  const within = (a: string, b: string) => enclosing(a).some((layer) => layer.id === b)
  const instanceOf = layerInstances(graph)
  const separate = (a: string, b: string) => instanceOf(a) !== instanceOf(b) && !within(a, b) && !within(b, a)

  const pairs = new Set<string>()
  const edges: Array<{ id: string; sourceId: string; targetId: string }> = []
  for (const layer of graph.layers) {
    const [parent] = enclosing(layer.id)
    for (const req of layer.requires) {
      // A requirement the enclosing layer does not share was fed in there, by a layer inside it.
      const fedWithin = parent !== undefined && !parent.requires.includes(req)
      for (const provider of providerByService.get(req) ?? []) {
        const pair = JSON.stringify([layer.id, provider])
        if (separate(layer.id, provider) && (!fedWithin || within(provider, parent.id)) && !pairs.has(pair)) {
          pairs.add(pair)
          edges.push({ id: `${edges.length}`, sourceId: layer.id, targetId: provider })
        }
      }
    }
  }

  return createGraph({ nodes: graph.layers.map((layer) => ({ id: layer.id })), edges })
}

/**
 * Detect cycles in the layer provides→requires graph.
 * Returns up to `limit` elementary cycles, each path closed by repeating its first layer.
 */
export function detectLayerCycles(
  graph: LayerDependencyGraph,
  limit = 100
): Array<LayerCycle> {
  const cycles: Array<LayerCycle> = []
  if (limit <= 0) return cycles
  for (const cycle of genCycles(toLayerDependencyEdges(graph))) {
    cycles.push({ path: getPathNodes(cycle).map((node) => node.id) })
    if (cycles.length >= limit) break
  }
  return cycles
}

/** Layers on at least one cycle: members of a strongly connected component larger than one. */
function getLayerCycleComponents(graph: LayerDependencyGraph): Map<string, number> {
  const componentOf = new Map<string, number>()
  getStronglyConnectedComponents(toLayerDependencyEdges(graph))
    .filter((scc) => scc.length > 1)
    .forEach((scc, i) => {
      for (const node of scc) componentOf.set(node.id, i)
    })
  return componentOf
}

// =============================================================================
// Diamond Dependency Detection
// =============================================================================

export interface DiamondDependency {
  serviceId: string
  providers: Array<string>
}

/**
 * Detect diamond dependencies: services reachable through multiple provide paths.
 */
export function detectDiamondDependencies(graph: LayerDependencyGraph): Array<DiamondDependency> {
  const diamonds: Array<DiamondDependency> = []
  // Only the layers that make the service count. `base.pipe(...)`, a merge and a provide step
  // pass on what a layer inside them made.
  const instanceOf = layerInstances(graph)
  const makers = new Set(graph.layers.filter((layer) => layer.makes).map((layer) => layer.id))
  for (const [serviceId, all] of graph.serviceToLayers) {
    const instances = new Set<string>()
    const providers = all.filter((id) => {
      const instance = instanceOf(id)
      if (!makers.has(id) || instances.has(instance)) return false
      instances.add(instance)
      return true
    })
    if (providers.length > 1) {
      diamonds.push({ serviceId, providers })
    }
  }
  return diamonds
}

// =============================================================================
// Composition Completeness
// =============================================================================

export interface UnsatisfiedService {
  serviceId: string
  requiredBy: Array<string>
}

/**
 * Find services required by layers but not provided by any layer.
 */
export function findUnsatisfiedServices(graph: LayerDependencyGraph): Array<UnsatisfiedService> {
  const allProvided = new Set<string>()
  for (const layer of graph.layers) {
    for (const svc of layer.provides) {
      allProvided.add(svc)
    }
  }

  const unsatisfied = new Map<string, Array<string>>()
  for (const layer of graph.layers) {
    for (const req of layer.requires) {
      if (!allProvided.has(req)) {
        const requiredBy = unsatisfied.get(req) ?? []
        requiredBy.push(layer.id)
        unsatisfied.set(req, requiredBy)
      }
    }
  }

  return Array.from(unsatisfied.entries()).map(([serviceId, requiredBy]) => ({
    serviceId,
    requiredBy
  }))
}

// =============================================================================
// Layer Depth Calculation
// =============================================================================

function computeLayerDepths(graph: LayerDependencyGraph): Map<string, number> {
  const providerByService = new Map<string, Array<string>>()
  for (const layer of graph.layers) {
    for (const svc of layer.provides) {
      const providers = providerByService.get(svc) ?? []
      providers.push(layer.id)
      providerByService.set(svc, providers)
    }
  }

  const depths = new Map<string, number>()
  const visited = new Set<string>()

  function computeDepth(layerId: string): number {
    const cached = depths.get(layerId)
    if (cached !== undefined) return cached
    if (visited.has(layerId)) return 0 // cycle guard
    visited.add(layerId)

    const layer = graph.layers.find((l) => l.id === layerId)
    if (!layer) return 0

    let maxDep = 0
    for (const req of layer.requires) {
      for (const provider of providerByService.get(req) ?? []) {
        if (provider !== layerId) {
          maxDep = Math.max(maxDep, computeDepth(provider) + 1)
        }
      }
    }
    depths.set(layerId, maxDep)
    return maxDep
  }

  for (const layer of graph.layers) {
    computeDepth(layer.id)
  }
  return depths
}

// =============================================================================
// Mermaid output (GAP 2)
// =============================================================================

/**
 * Mermaid node ids for layer ids and service names. Two names that differ only in punctuation
 * (`app/db`, `app-db`) would sanitize alike, so the later one is numbered.
 */
export const mermaidIds = (): (name: string) => string => {
  const idOf = new Map<string, string>()
  const taken = new Set<string>()
  return (name) => {
    const known = idOf.get(name)
    if (known !== undefined) return known
    const base = name.replace(/[^a-zA-Z0-9_]/g, "_")
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}_${n}`
    taken.add(id)
    idOf.set(name, id)
    return id
  }
}

const DEPTH_COLORS = [
  "#C8E6C9",
  "#A5D6A7",
  "#81C784",
  "#66BB6A",
  "#4CAF50",
  "#43A047",
  "#388E3C",
  "#2E7D32",
  "#1B5E20"
]

export function renderLayerGraphMermaid(graph: LayerDependencyGraph): string {
  const sanitizeId = mermaidIds()
  const lines: Array<string> = []
  lines.push("graph TD")
  lines.push("")

  // A requires edge is on a cycle when some provider of the service sits in
  // the same component as the requiring layer.
  const componentOf = getLayerCycleComponents(graph)
  const isCycleEdge = (e: LayerGraphEdge): boolean => {
    const component = componentOf.get(e.from)
    return component !== undefined
      && (graph.serviceToLayers.get(e.to) ?? []).some((p) => p !== e.from && componentOf.get(p) === component)
  }

  const depths = computeLayerDepths(graph)

  for (const layer of graph.layers) {
    const label = layer.name ?? layer.id
    lines.push(`  ${sanitizeId(layer.id)}["${label}"]`)
  }
  lines.push("")

  const provided = new Set<string>()
  for (const e of graph.edges) {
    if (e.kind === "provides") provided.add(e.to)
  }
  for (const svc of provided) {
    lines.push(`  ${sanitizeId(svc)}["${escapeMermaidLabel(svc)}"]`)
  }
  lines.push("")

  for (const e of graph.edges) {
    if (e.kind === "provides") {
      lines.push(`  ${sanitizeId(e.from)} -.->|provides| ${sanitizeId(e.to)}`)
    } else if (e.kind === "requires") {
      if (isCycleEdge(e)) {
        lines.push(`  ${sanitizeId(e.from)} -->|⚠ CYCLE| ${sanitizeId(e.to)}`)
      } else {
        lines.push(`  ${sanitizeId(e.from)} --> ${sanitizeId(e.to)}`)
      }
    } else {
      lines.push(`  ${sanitizeId(e.from)} -->|${e.kind}| ${sanitizeId(e.to)}`)
    }
  }

  // Color-code layers by depth
  lines.push("")
  lines.push("  %% Depth-based styling")
  const maxDepth = Math.max(...Array.from(depths.values()), 0)
  for (let d = 0; d <= maxDepth && d < DEPTH_COLORS.length; d++) {
    lines.push(`  classDef depth${d} fill:${DEPTH_COLORS[d]},stroke:#333`)
  }
  for (const layer of graph.layers) {
    const depth = Math.min(depths.get(layer.id) ?? 0, DEPTH_COLORS.length - 1)
    lines.push(`  class ${sanitizeId(layer.id)} depth${depth}`)
  }

  // Cycle warning styling
  if (componentOf.size > 0) {
    lines.push("  classDef cycleNode fill:#FFCDD2,stroke:#C62828,stroke-width:3px")
    for (const id of componentOf.keys()) {
      lines.push(`  class ${sanitizeId(id)} cycleNode`)
    }
  }

  return lines.join("\n")
}
