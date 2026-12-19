import { escapeMermaidLabel } from "../analysis-utils"
import { buildLayerDependencyGraph, mermaidIds, standaloneLayers } from "../layer-graph"
import type { StaticEffectIR } from "../types"

interface LayersOptions {
  readonly direction?: "TB" | "LR" | "BT" | "RL"
  /** `verbose` draws every `Layer.*` call. Otherwise only the layers that stand on their own. */
  readonly detail?: "compact" | "standard" | "verbose"
}

/**
 * Render a layered architecture Mermaid flowchart from an Effect IR.
 *
 * Shows which layers provide which services and their dependencies.
 * - Layer nodes are rectangles with name and lifecycle info.
 * - Service nodes are hexagons.
 * - Provides edges are solid green arrows.
 * - Requires edges are dashed blue arrows.
 * - Merge edges are gray arrows.
 *
 * Draws the layers that stand on their own; `detail: "verbose"` adds every call inside them.
 */
export function renderLayersMermaid(
  ir: StaticEffectIR,
  options: LayersOptions = {}
): string {
  const direction = options.direction ?? "TB"
  const whole = buildLayerDependencyGraph(ir)
  const graph = options.detail === "verbose" ? whole : standaloneLayers(whole)
  const sanitizeId = mermaidIds()

  if (graph.layers.length === 0) {
    return `flowchart ${direction}\n  NoLayers((No layers))`
  }

  const lines: Array<string> = [`flowchart ${direction}`]

  // Collect all unique services
  const allServices = new Set<string>()
  for (const layer of graph.layers) {
    for (const svc of layer.provides) allServices.add(svc)
    for (const req of layer.requires) allServices.add(req)
  }

  // Track merged layers for styling
  const mergedLayerIds = new Set<string>()

  // Layer nodes: rectangles with label
  for (const layer of graph.layers) {
    const label = layer.name ?? layer.id
    const lifecycle = layer.lifecycle !== "default" ? ` (${layer.lifecycle})` : ""
    const nodeId = sanitizeId(layer.id)
    lines.push(`  ${nodeId}["${label}${lifecycle}"]`)
    if (layer.isMerged) mergedLayerIds.add(nodeId)
  }

  // Service nodes: hexagons
  for (const svc of allServices) {
    lines.push(`  ${sanitizeId(svc)}{{"${escapeMermaidLabel(svc)}"}}`)
  }

  // Edges
  for (const edge of graph.edges) {
    const from = sanitizeId(edge.from)
    const to = sanitizeId(edge.to)
    if (edge.kind === "provides") {
      lines.push(`  ${from} -->|provides| ${to}`)
    } else if (edge.kind === "requires") {
      lines.push(`  ${from} -.->|requires| ${to}`)
    } else {
      lines.push(`  ${from} -->|${edge.kind}| ${to}`)
    }
  }

  // Styling
  lines.push("")
  lines.push("  classDef layerStyle fill:#E8EAF6,stroke:#3F51B5")
  lines.push("  classDef serviceStyle fill:#E3F2FD,stroke:#1E88E5")
  lines.push("  classDef mergedStyle fill:#F3E5F5,stroke:#8E24AA")

  // Apply layer styles
  for (const layer of graph.layers) {
    const nodeId = sanitizeId(layer.id)
    if (mergedLayerIds.has(nodeId)) {
      lines.push(`  class ${nodeId} mergedStyle`)
    } else {
      lines.push(`  class ${nodeId} layerStyle`)
    }
  }

  // Apply service styles
  for (const svc of allServices) {
    lines.push(`  class ${sanitizeId(svc)} serviceStyle`)
  }

  return lines.join("\n")
}

/**
 * One layers diagram for a set of programs, such as every program in a file.
 * A program that is nothing but a layer (`const XLive = Layer.succeed(...)`, or
 * a factory `(deps) => Layer.succeed(...)`) names that layer.
 */
export function renderProgramsLayersMermaid(
  irs: ReadonlyArray<StaticEffectIR>,
  options: LayersOptions = {}
): string {
  const first = irs[0]
  if (!first) return `flowchart ${options.direction ?? "TB"}\n  NoLayers((No layers))`
  const children = irs.flatMap(({ root }) =>
    root.children.map((child) =>
      child.type === "layer" && child.name === undefined && root.children.length === 1
        ? { ...child, name: root.programName }
        : child
    )
  )
  return renderLayersMermaid({ ...first, root: { ...first.root, children } }, options)
}
